# 0008 — Lazy ephemeral schema at activation (split the all-mutations view first)

Status: open
Opened: 2026-07-27 · Area: client boot (schema exec), ephemeral consistency groups (ADR-0021)

## The residue this targets

The ADR-0053-era engine-boot measurement campaign (2026-07-26/27) decomposed the warm
boot's `schemaExec` phase after the fingerprint fast path already skips the durable replay. What
remains on every warm boot is the `pgwasm.exec` crossings, not JS work:

- the `pgxsinkit_local_meta` bootstrap exec,
- the stored-fingerprint read, and
- the **ephemeral schema exec** — every ephemeral TEMP cluster plus the `pgxsinkit_all_mutations`
  TEMP view, applied unconditionally because TEMP relations die with the old engine.

Measured on the board warm-boot bench: `schemaExecMs` ~130–200ms per boot with the durable replay
skipped — the ephemeral exec dominates. (The candidate "structural-first fingerprint" optimisation
was killed on evidence in the same campaign: generating the durable DDL text costs ~2ms; the
crossings are the cost. Bench artifacts: `tmp/warm-boot-bench/results-1785077571703.json` and
successors.)

## PostgreSQL 19 browser measurements (2026-12-01)

Measured the pinned pgwasm C build (`SHOW server_version` = 19.0) at `377ef42` in headless
Chromium 159 on an Intel i7-1165G7. The probe built static assets, served them on localhost, and
ran the real `createSyncClient` in a fresh dedicated Worker per sample. Each registry opened a
relaxed-durability OPFS store seeded and closed beforehand. Eight rounds rotated the four
variants after one warm-up per registry. Every sample checked that the durable schema
fingerprint matched, journal recovery skipped, and a cached row survived the reopen. Sync stayed
disabled. The Board member registry has one durable journal (`issue`) and one ephemeral group
(`message`). The synthetic registry has 16 writable tables with four extra columns each and
eight ephemeral singleton groups.

The current variant executes the generated TEMP DDL as one `exec`. The decomposition executes
the same cluster DDL and current mutation view in separate calls, so each time includes its own
crossing and storage effects. The split variant uses a pre-seeded durable union and creates a TEMP
overlay over it and all ephemeral journals in the existing boot call. The lazy variant creates
the initial overlay at boot, then executes one cluster and replaces the overlay before each first
SQL read. The reads run after the client has completed its boot tail. This measures the local SQL
work with empty ephemeral tables and journals. Worker routing, subscription invalidation,
first-write overhead, remote hydration, and UI paint are outside this probe.

The table reports median milliseconds over eight warm boots per registry and variant.

| Registry     | Variant | Boot TEMP DDL | `schemaExecMs` | `localReadReadyMs` | First ephemeral read | All ephemeral reads |
| ------------ | ------- | ------------: | -------------: | -----------------: | -------------------: | ------------------: |
| Board member | Current |           332 |            402 |              1,252 |                   18 |                  18 |
| Board member | Split   |           256 |            348 |              1,337 |                   23 |                  23 |
| Board member | Lazy    |           101 |            173 |              1,069 |                  259 |                 259 |
| Mixed 16     | Current |         1,456 |          1,508 |              2,333 |                    9 |                  33 |
| Mixed 16     | Split   |         1,330 |          1,396 |              2,261 |                    8 |                  45 |
| Mixed 16     | Lazy    |            75 |            133 |                969 |                  221 |               1,187 |

With separate calls, the cluster and current mutation view took **296 ms and 16 ms** on Board
and **1,246 ms and 30 ms** on Mixed 16. The current warm path's metadata bootstrap and
fingerprint read took 43 ms and 12 ms on Board and 22 ms and 9 ms on Mixed 16. Splitting the
view alone cut boot DDL by 51 ms on Board and 27 ms on Mixed 16 when taking the median of the
differences within each round. Median paired `localReadReadyMs` rose by 30 ms and 25 ms,
respectively.

With deferred clusters, Board spent about 240 ms more on its first message read, comparable to
the schema time saved at boot. Mixed 16 reached local readiness about
1.36 s earlier, then spent about 210 ms extra on its first ephemeral read. Reading all eight
groups immediately gives back most of that readiness gain. A screen that uses only persistent
data can take advantage of the earlier readiness without paying any of the deferred cluster
costs during its first render.

Local probe and raw results are under `tmp/agents/bench-0008/`. Reproduce with
`bun run vite build --configLoader native --config tmp/agents/bench-0008/vite.config.ts` and
`bun tmp/agents/bench-0008/run.ts 8`.

## The proposed shape (3D → 3A from the campaign's proposal doc)

Two steps, strictly ordered because the TEMP view unions the ephemeral journals:

1. **3D — split `pgxsinkit_all_mutations`** into a durable view over the durable journals plus a
   TEMP overlay that unions in the ephemeral journals. The durable half then persists with the
   store (applied once, covered by the existing fingerprint), and only the small overlay remains
   an every-boot TEMP exec.
2. **3A — apply a lazy ephemeral group's TEMP clusters at FIRST ACTIVATION** instead of at boot,
   aligning with ADR-0021's lazy-activation model. Boot then execs only the overlay view (or
   nothing when no writable table exists), and a lazy ephemeral group's cluster cost moves to
   the first read or write that touches it. A first render that reads persistent data alone can
   proceed before that work starts.

Design questions to settle before building (this item is parked at the design-pass stage):

- Await local cluster provisioning before journal access. ADR-0039's ordinary-write activation
  callback is best-effort and synchronous, and blind updates bypass it while still writing to the
  journal. Registry-wide recovery, flush, diagnostics, and reconciliation also need to account
  for unprovisioned journals.
- Replacing the TEMP overlay adds new journal dependencies. The live mutation API registers
  table listeners when a subscription starts, so existing subscriptions need to discover and
  listen to each newly added journal.
- Surface first-activation DDL failures to the waiting reads or writes with the same typed
  treatment that boot-time schema failures get today.

## Trigger to pick it up

Revisit when a consumer's warm screen is held up by TEMP cluster creation and the first screen
uses few of those groups. Measure that screen and its first ephemeral interaction together.
Treat the view split as part of the activation design given the warm readiness measurements.
