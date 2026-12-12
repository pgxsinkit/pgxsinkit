# Durable receipts for mutation delivery

An offline client can lose the response after a successful commit. Reading the current entity cannot establish the outcome once another writer has edited or deleted it. A second delivery must be able to recover the acknowledgement the first delivery would have received. [Backlog 0022](../backlog/0022-durable-mutation-receipts.md) records the incident and reproduction.

## Protocol

Receipt v1 is opt-in. It has separate batch and atomic-unit endpoints. The contract is chosen when the mutation is authored and survives a browser restart, a backup, and a change of client configuration. The client generates a reserved subset of UUIDv8 for covered intents. Only the receipt endpoints accept IDs in that namespace. Already-authored legacy edits retain their original delivery contract. A client must receive a receipt-aware acknowledgement before it settles a covered write. A missing or unavailable endpoint never authorizes a fallback to the original write route.

A retry presents the original intent to its endpoint. If the earlier attempt committed, PostgreSQL returns the stored per-mutation acknowledgement, including the server version observed inside that transaction. If the attempt never committed, the retry can apply the write. The response can therefore be lost any number of times. This applies to the effects covered by the database transaction.

The retry carries the original mutation ID, sequence, entity key, kind, table, payload and base server version. The transport may regenerate its client timestamp. An observation time authored in the payload is part of the intent. An ordinary batch can contain both committed and unseen IDs. An atomic unit binds the ordered membership and unit tag. Changing a member, moving it to another unit or submitting it separately cannot apply a partial unit. Reusing an ID for different content is an error.

## Which outcomes survive a retry

A successful write and its original server version are retained. An optimistic stale-write acknowledgement is also retained. For an atomic unit, a stale member or a definitive database constraint refusal rolls the whole unit back to a savepoint. The surrounding transaction can then retain its per-member refusal. A corrected edit is a new intent.

A malformed request, missing authorization or a transient database failure leaves no new receipt. A transaction that rolls back has committed neither the write nor its receipt. A later request still has to pass current authorization before it can learn any outcome.

## Authority and side effects

Every submission requires a verified identity and current authorization for the submitted mutations. The application must supply a stable receipt scope and check permission to receive the outcome, including after deletion of the entity. Use an enduring resource such as the parent workspace when that matches the application's authorization model. The receipt table is private to trusted server code. Application users have no direct read or write access to it.

The transaction that records the receipt also owns the write and its database effects. The default server wraps its existing registry-checked applier. A custom applier must use the same transaction for its domain changes and any outbox entry. A payment, notification or other external call has its own delivery contract and should be dispatched from that outbox with a stable identity.

## Retention and operations

V1 retains receipts for the lifetime of the write store. It has no time-based expiry. An offline browser or an old backup can retry indefinitely, so removing a receipt while keeping its mutation's effects would make a committed request look new. Budget space per distinct covered mutation. A retry looks up the actor-scoped mutation IDs through their unique index. It does not scan the operations log or require the target row to exist.

Back up and restore the ledger at the same recovery point as domain data and the transactional outbox. Treat loss of the ledger while domain effects survive as a recovery incident: suspend receipt writes until the ledger is restored or old intents are fenced. A future bounded-retention protocol would need a durable means to refuse expired intents before treating a missing receipt as permission to execute.

Roll out the receipt table and the receipt-aware server before opting in clients. Keep the server's refusal of receipt IDs on legacy routes in place for as long as a client or backup might contain those IDs. Rolling both client and server back to builds predating receipts removes that protection. Legacy writes remain subject to their original recovery rules, including ambiguous writes that predate the rollout.
