# Require durable receipts on the mutation routes

Status: accepted. Amends the optional transport in [ADR 0066](0066-durable-mutation-receipts.md).

Toposophia is the sole consumer at the time of this change. It can adopt a single write contract. Automatically retrying a lost acknowledgement requires knowing the original result, regardless of the kind of mutation.

Every batch goes to `/api/mutations`. Every atomic unit goes to `/api/mutations/unit`. Both record the authorized intent and its acknowledgement in the database transaction that owns the write. A fresh intent gets an ordinary UUID. Every retry carries that same UUID. The acknowledgement identifies the original mutation, entity and sequence. There is one receipt policy for the write server and one retry mechanism in the client.

The transactional, authorization and retention guarantees in ADR 0066 still apply. The ledger and current authorization are prerequisites for serving writes. The read path can operate independently.
