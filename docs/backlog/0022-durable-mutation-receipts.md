# 0022 — Durable receipts for mutation retries

Status: implemented under [ADR 0066](../adr/0066-durable-mutation-receipts.md) and [ADR 0067](../adr/0067-require-mutation-receipts.md)

Priority: high

Opened: 2026-12-10

A write can commit and its HTTP acknowledgement can be lost. In the reported incident the client retained the mutation ID, but the server could not determine whether it had applied the write. After exhausting its retry budget the client can quarantine a valid edit. Reapplying an earlier update can overwrite a subsequent edit or repeat a domain side effect. This affects routine offline use and limits what a generic **Retry** button can safely offer.

## Production incident

A teacher used a portal offline during a Meeting and briefly reconnected to show material from the web. The portal had queued an automatic Meeting start with a client-generated Checkpoint ID and an observation timestamp. After reconnecting, About displayed “Changes need review” and directed the teacher to an unspecified page. The production build (Toposophia 0.0.36, pgxsinkit 0.6.7) had no review or retry control for that edit.

| Evidence                                                   | Observed result                                                                                                                                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read-only inspection of the affected browser's journal     | Exactly one `checkpoint` create in `quarantined`, `attempt_count = 10`, `last_http_status IS NULL`. The stored error was a network/fetch error.                                                                              |
| Comparison of optimistic and synced rows on that device    | The overlay retained the original ID and `meeting_start_auto` observation. The synced base had no matching ID or other start/end checkpoint for the Meeting.                                                                 |
| Independent production read with teacher-scoped Operations | `podium.inspect` reported the Meeting as planned. `podium.getReview` had no confirmed teaching window. Audience display records had arrived independently. The deployed catalogue had no receipt lookup for the mutation ID. |

These observations establish an unresolved delivery. They do not establish the outcome of every attempt. The network interruption could have happened before the server received a request or after it committed but before the client received its acknowledgement. The browser can show the same terminal state in either case. Connectivity to another website cannot establish reachability of the write API. No production write was replayed to investigate the incident.

## Reproduce with synthetic data

1. Enqueue a create on an offline client. Retain the mutation ID, entity key, sequence, authored payload and observation timestamp. Reconnect and accept the request on a test server.
2. Exercise both outcomes: drop the request before application, then in a separate run commit the mutation and its domain side effect and drop the response. Repeat the failed deliveries until the 0.6.7 journal reaches its default cap of ten. The Chromium fixture reproduced `quarantined`, ten attempts, a null HTTP status and `Failed to fetch`.
3. Open the store in two tabs and try to recover the same change. With receipts, the first case must be able to apply once. In the committed case both tabs must be able to learn the original outcome without applying the change again. Include a later edit or deletion of the entity so the test cannot pass merely by inspecting its current value.

The immediate downstream recovery relies on the automatic-start handler recognising a replay of the same Checkpoint ID and returning the retained server version. The client asks for explicit confirmation and preserves the observation's automatic origin and original timestamp. Entering a fresh manual start would change the meaning of the record. A duplicate ordinary create can raise a uniqueness conflict, a last-write-wins update can overwrite a later correction, and replaying a delete can affect a replacement record. Pausing sends while the browser knows it is offline preserves its retry budget. It cannot settle a request already dispatched.

## Existing mechanisms and boundaries

- A mutation ID identifies local intent. A row version detects some stale writes. Neither stores the verdict of a previous request. The optional operations log is written after application and is not consulted to settle a duplicate. A consumer can also run domain effects around the generated apply function. [Generated apply function](../../packages/server/src/mutations/plpgsql-apply.ts)
- [ADR 0035](../adr/0035-local-store-export.md) records server deduplication as separate work. [ADR 0046](../adr/0046-restore-boots-online-when-journal-clean.md) explains why a restored journal with unconfirmed mutations stays quarantined. The Event lane has its own `eventId` delivery contract. [ADR 0053](../adr/0053-queue-shaped-event-ingestion.md)

## Acceptance

- Record the mutation's identity and outcome atomically with its database effects. Concurrent deliveries, API restarts and two clients presenting the same authorized intent must apply it once and return the original acknowledgement, including its server version. A database rollback must leave the intent retryable.
- Bind a receipt to the authorized identity and the semantic request. Refuse reuse of an ID for different content. Work out which fields identify the intent across legitimate retries, including client timestamps that existing clients regenerate. Verify authorization on replay without disclosing another actor's outcome.
- Cover partially acknowledged batches, atomic write units and consumer-defined appliers. Define where a consumer with additional side effects participates in the transaction or needs an outbox of its own.
- Define the retention window, lookup cost and client behavior after expiry. Specify how a client knows the original dispatch was covered by the receipt contract. An absent receipt for a write made before rollout, or after pruning, can still be ambiguous. Decide which definitive refusals are retained and how current authorization is checked before an outcome is disclosed.
- Prove response loss after commit, concurrent duplicate delivery, same ID with altered payload, rollback before commit, and retry after a later edit. Include an operation with an observable side effect.

**Reopen trigger.** A covered intent repeats a database effect, returns a different acknowledgement on replay, discloses a receipt after access is withdrawn, or requires pruning before all clients and backups have retired the intent.
