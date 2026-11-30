# 0019 — Group catch-up readiness never clears when a group is reverted

Status: resolved (2026-11-30)
Opened: 2026-09-11 · Area: `packages/client/src/index.ts` (`onGroupReady`, the shared `desync` /
`discardEphemeral` revert path), `packages/client/src/circuits/group-sync.ts` (`stopGroup`),
`packages/client/src/worker/define-sync-worker.ts` (`seenReadyGroups`),
`packages/client/src/worker/attach-sync-client.ts` (`readyGroups`)
Reopen trigger: the first consumer that reverts a lazy group and then awaits `groupReady` (or reads
`status.groups`) for the re-activation — a hydration gate that flashes "ready" over an empty
re-catching-up relation is the symptom.

## Finding

Stopping a group reset its runtime catch-up promise while leaving its reported readiness in place.

- `onGroupReady` sets `status.groups[groupKey] = true` and never writes `false`. The revert path
  (`desync` / `discardEphemeral` → `stopGroup`) stops the stream, clears the persisted lazy
  activation, resets the subscription and truncates the members — it does not touch `status.groups`.
- `stopGroup` itself does the right thing on the runtime: `group.ready = false`, a FRESH
  `readyPromise`, `promoted.delete(groupKey)`. So the in-process `client.groupReady(table)`, which
  awaits that promise, is correct — it goes pending again. Only the STATUS snapshot is stale.
- In the worker, `seenReadyGroups` is the dedup set for deriving `groupReady` broadcasts from the
  status snapshot, and it is never cleared either. After a revert the group is still in it, so when
  the re-activated group's catch-up lands, no new `groupReady` edge is broadcast.
- On the tab, `readyGroups` is likewise append-only, so `client.groupReady(table)` resolves
  immediately for the whole window in which the re-activated group is catching up — the exact window
  the method exists to cover. A tab attaching after the revert folds the same stale `true` out of
  `status.groups`.

So: in-process `groupReady` is right, `status.groups` is stale everywhere, and the worker-attached
`groupReady` inherits the staleness as a wrong answer rather than a stale field.

## Resolution

`desync` and `discardEphemeral` publish `false` for a previously ready group as soon as its runtime
stops. The worker reconciles its broadcast deduplication against each status snapshot, and tabs
fold the full snapshot before calling `onStatusChange`. The next catch-up marks the group ready
again and emits a fresh `groupReady` event.

The in-process lazy facade and the worker bridge hold reactivation catch-up open to verify the
readiness transition. The bridge cases cover `desync` and `discardEphemeral` in both an existing
tab and one attaching during the held catch-up.

## Not to be confused with

The started-state snapshot ADR-0059 added does NOT inherit this: it is recomputed from `isSynced` on
the worker's own client for every registry key, and `stopGroup` does reset what `isSynced` reads. A
reverted group reads `false` on the tab immediately (covered in `tests/unit/worker-one-shot-reads.test.ts`).
That is also why the fix above must not be attempted by reusing the snapshot — the two answer
different questions.
