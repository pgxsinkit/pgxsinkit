# 0018 — The subscribe route answers 503 and drops the engine's reason

Status: resolved (2026-11-30)
Opened: 2026-09-11 · Area: `packages/server/src/circuits/subscribe.ts` (`createSubscribeHandler`,
the `catch` around `subscribeToShapes`), `packages/server/src/circuits/engine-client.ts`
(`CircuitsEngineError`)
Reopen trigger: the next time an operator has to explain a wall of `/sync/v1/subscribe → 503` from
request logs alone — or the first time a host asks for a server-side logging seam.

## Original report

- When the engine refuses a shape registration, `createCircuitsEngineClient` throws a
  `CircuitsEngineError` that carries the engine's **status and response body** (for example
  `400 {"error":"unknown table 'public.competency_association'"}`).
- The subscribe route catches it and answers `503 {"error":"sync engine unavailable"}` — the right
  status for the client (a 503 is retried; a denial would truncate the client's scope and drop rows,
  see the comment at the `catch`), but the status and body are discarded on the way. Nothing is
  logged, and the server exposes no logging/`onError` seam a host could plug into.
- So a permanent misconfiguration reads exactly like a transient outage. On a development cluster
  (2026-09-11) the engine's replicated-table list had drifted from the sync registry; one untracked
  table (`competency_association`, behind `langListMembershipZh`) made every language subscribe
  batch 503 once a second for over an hour. The host's request log showed only
  `POST /sync/v1/subscribe -> 503`; the client showed "0 of 8 ready"; the engine logged nothing
  (see backlog 0001 of pgxsinkit/circuits). Finding the cause meant deriving the registry's table list
  by hand and diffing it against the engine's `/tables`.

## Resolution

The subscribe handler reports the engine's HTTP status, a reason such as `unknown_table`, the
failed shape key and configured source table, and a bounded sample of registered batch keys.
Hosts can set `createSyncServer({ readPath: { onSubscribeEngineError, ... } })` to receive the
structured report. The default writes it to `console.error`.

The engine's response can quote predicate literals, so the reporter derives fixed reasons from
small JSON responses and falls back to a category based on the status. The subscribe response
continues to be `503 {"error":"sync engine unavailable"}` even if the reporter fails, preserving
the client's retry behavior.

## Reopen trigger

Reopen if the host diagnostic cannot identify the affected shape or distinguish a recurring
registration refusal from an unavailable engine.
