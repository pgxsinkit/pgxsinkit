# Showing sync health

`onStatusChange` delivers `SyncRuntimeStatus` in process and in worker mode. `lastReadAt` is the last
successful read response in Unix epoch milliseconds, including idle live long-poll replies. Null means
the current read-cache generation has never received a response. An older client release omits the field.
`readStartedAt` timestamps the beginning of the generation, so a consumer can age a first-contact wait.
`dropReadCache()` clears the confirmation, starts a new generation, and guards against late callbacks
from the replaced runtime. Contact-only callbacks publish at most once per second, including a trailing
update for the last response in a burst. Phase/failure transitions publish immediately. No additional
polling or queries are needed. The in-process `client.status` holds the exact latest response time.

Pair this with `client.mutations.subscribeSummary`. `oldestPendingAt` is the earliest enqueue time among
pending, sending and retryable failed writes in epoch milliseconds, null when none remain. Existing
journal timestamps supply it, including on warm stores. Conflict, quarantine and rejection counts retain
their separate action-required meaning. A global indicator in an app using Events must also include its
Outbox's `oldestPendingAt` and `empty` state.

The Outbox's timestamp is the first pending event in sequence order, read through the existing indexed
`LIMIT 1` probe. Appends preserve that timestamp without an extra query. A partial drain can advance it
while the Outbox stays nonempty. It is absent when empty.
If both initial age probes fail, valid appends continue and the status reports nonempty with an unknown
age until a later probe succeeds. Subsequent appends do not add a query.

`failureKind` is `transport` or `local-database` only when proven. Retry-exhausted local commits carry the
local database classification and remain degraded while the transport still answers. Read traffic clears
recoverable transport/authentication status. Generic initialization and remote engine consistency failures
can remain unclassified. Worker snapshot recovery clears fields absent from the replacement snapshot.
Confirmed corrupt, poisoned, exhausted or inaccessible OPFS stores and unreadable store metadata also
carry the local database classification. Ordinary closed stores and broker transport errors do not.

Source docs <https://pgxsinkit.github.io/start/operating-in-production/#showing-sync-health>.
