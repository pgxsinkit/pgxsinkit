# 0017 — `shapeKey` uniqueness is checked before schema qualification

Status: resolved (2026-11-30)
Opened: 2026-08-22 · Area: `packages/contracts/src/registry.ts` (`validateRegistryShapeKeyUniqueness`,
`attachSyncRegistrySchema`), `packages/server/src/circuits/compile.ts` (entry lookup by `shapeKey`)

## Original report

- `defineSyncRegistry` refuses duplicate `shapeKey`s (`validateRegistryShapeKeyUniqueness`, in both
  overloads) — but it runs on the **input**, before `attachSyncRegistrySchema` qualifies keys.
  Qualification rewrites a defaulted key (`shapeKey === tableName`) to `<schema>.<table>` and leaves
  an explicit key alone.
- So `{ tableName: "x" }` (key `x`, qualified to `app.x`) beside `{ tableName: "y", shapeKey: "app.x" }`
  passes the check and collides after qualification. Nothing downstream refuses the collision: the
  server resolves an entry by `Object.values(registry).find((entry) => entry.shape.shapeKey === key)`
  — first match — and the client keys readers and cursors by the same string, so the second entry's
  subscribe, cursor and rows all land on the first entry's definition, silently.
- It takes a contrived registry (an explicit qualified key that happens to equal another entry's
  qualified default) — but it is silent when it happens, and the refusal it slips past was added
  precisely so this class fails at definition.

## The fix

Registry construction checks the effective keys before applying qualification or attaching storage
metadata. The server lookup also rejects ambiguous keys in manually assembled registries.
`tests/unit/circuits-public-api-regressions.test.ts` covers both paths.

Reopen if a registry with colliding effective keys reaches subscription creation.
