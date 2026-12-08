import { sql } from "drizzle-orm";

import {
  type ApplyStrategy,
  classifyTableApplyStrategy,
  type PredicateValue,
  type SyncTableRegistry,
} from "@pgxsinkit/contracts";
// Started life as a copy of @electric-sql/pglite-sync (Apache-2.0, © ElectricSQL — see NOTICE).
// Fully internalized (ADR-0009); upstream compatibility is an explicit anti-goal (ADR-0028) — evolve freely.
import type { Pgwasm, Transaction } from "@pgxsinkit/pgwasm";

import { type GroupBootStamp, nowMs } from "../boot-report";
import { type ApplyTarget, resolveApplyTarget } from "../local-tables";
import {
  applyBulkDeletesToTable,
  applyInsertsToTable,
  applyMessagesToTableWithCopy,
  applyMessagesToTableWithJson,
  applyUpsertsToTable,
  applyUpsertsToTableWithJson,
} from "../sync/apply";
import { drizzleOverPg } from "../sync/drizzle-executor";
import { foldChangeBatch } from "../sync/fold";
import { getSubscriptionState, updateSubscriptionState } from "../sync/subscription-state";
import type { InitialInsertMethod } from "../sync/types";
import { type ChangeLike, envelopeToChange } from "./envelope-to-change";
import { createShapeGroup, type ShapeGroup } from "./shape-group";
import { StreamInbox } from "./stream-inbox";
import type { StreamSourceOptions } from "./stream-source";

/**
 * The engine's convergence barrier, read through the control plane (ADR-0056 decision 4).
 *
 * Never a bare position: `pendingFlips` counts computed-but-undelivered subquery flips — membership
 * move-out and move-in — so a barrier without it reports convergence while a revocation is still in
 * the engine. That is silent staleness on exactly the security-relevant path.
 *
 * `flipFailures` is the term the others cannot express. A flip batch abandoned after its retries
 * carried membership effects that are **gone**, not late: the engine keeps that batch's
 * `pendingFlips` count held forever and latches itself degraded — 503 on `/ready` and on every
 * membership-bearing route, subquery streams reaped, recovery only by operator restart. The waiting
 * terms are therefore honest but permanently unsatisfied, which is indistinguishable from a slow
 * engine; this term is how a client tells the two apart.
 *
 * These are the fields of `GET /replication/lsn` this client aligns on. Nothing here is derived, and
 * nothing here is optional — a term the engine does not report is a term this client must not claim
 * to check. The engine's `sync` field is deliberately absent: it is the `__el_sync` sentinel
 * watermark, not a convergence term (see `replicationState` in the server's engine client).
 */
export interface ConvergenceBarrier {
  /** Deferred subquery flip batches not yet propagated. Read engine-global — conservative. */
  pendingFlips: number;
  /**
   * Flip batches the engine abandoned. Non-zero means membership effects were **lost**, not delayed
   * — unrecoverable in-process, and terminal for any group that reads it.
   */
  flipFailures: number;
}

export interface CircuitsShapeSpec {
  /** Absolute URL of this shape's stream through the edge. */
  streamUrl: string;
  /** The registry table key this shape applies into. Several shapes may share one (ADR-0055 d4). */
  tableKey: string;
  /**
   * What this reader IS, as the registry and the control plane name it — persisted alongside the
   * offset so a later subscribe can resolve a stored entry back to its spec.
   *
   * Required, not derived, and the map key is why it cannot be either. That key is a name the caller
   * mints to keep two readers apart; the engine treats it as opaque and has no way to take it apart
   * again. Without this, a persisted entry the next subscribe does NOT find in its grants is
   * unattributable — which is exactly the entry that has to be cleared (ADR-0055 decision 6).
   */
  identity: {
    /** The registry shape key this stream carries. */
    shapeKey: string;
    /** Shared tier only: the scope values the grant named, in the shape's declared column order. */
    scope?: readonly PredicateValue[];
  };
  /**
   * Scoped cache clear for a must-refetch, replacing the default `TRUNCATE`.
   *
   * **Required when several shapes share a `tableKey`**, and the engine refuses the group otherwise:
   * the default truncate would wipe a co-tenant scope's rows. A shared-tier shape derives it from
   * its scope key, so supplying one is mechanical rather than a burden.
   */
  onMustRefetch?: (db: ReturnType<typeof drizzleOverPg>) => Promise<void>;
  /** Per-shape backfill strategy override; otherwise the registry's classification. */
  initialInsertMethod?: InitialInsertMethod;
}

export interface CircuitsSyncOptions {
  pg: Pgwasm;
  /** Cancels streams while their first response is pending, before a handle can be returned. */
  signal?: AbortSignal;
  registry: SyncTableRegistry;
  /** Subscription key for persisted resume state; `null` disables persistence. */
  key: string | null;
  metadataSchema: string;
  shapes: Record<string, CircuitsShapeSpec>;
  token: StreamSourceOptions["token"];
  onTokenRejected?: StreamSourceOptions["onTokenRejected"];
  /** Reads the engine barrier through the control plane. Consulted once per alignment generation. */
  readBarrier: () => Promise<ConvergenceBarrier>;
  sessionScoped?: boolean;
  /**
   * Boot observability (ADR-0034). Present only for a BOOT group — an on-demand lazy activation gets
   * none, so post-boot traffic never enters a finalized report.
   */
  bootStamp?: GroupBootStamp;
  onInitialSync?: () => void;
  onSyncError?: (error: Error, failureKind?: "local-database") => void;
  onSyncActivity?: () => void;
  /**
   * One shape's read ended — `null` for a normal end, an error for a stream that died mid-session.
   *
   * Passed through from the shape group and deliberately NOT acted on here. Recovery is a
   * re-subscribe, and this engine has no subscription: it is handed URLs and a token by the layer
   * above (ADR-0055 decision 10), which is the only layer that can ask the control plane for a fresh
   * grant. Ignored once `unsubscribe()` has been called — a teardown's own stream closes are not
   * conditions.
   */
  onStreamEnd?: (shapeName: string, error: Error | null) => void;
  /**
   * Long-poll the tail after catching up (default). `false` reads each stream to its tail and stops
   * — a one-shot hydration rather than a live subscription.
   */
  live?: boolean;
  maxCommitRetries?: number;
  commitRetryDelayMs?: (attempt: number) => number;
  debug?: boolean;
  fetch?: typeof fetch;
}

export interface CircuitsSyncHandle {
  unsubscribe(): void;
  /** Await the last apply after unsubscribe has cancelled further deliveries. */
  settled(): Promise<void>;
  readonly isUpToDate: boolean;
}

/**
 * Map the statically-resolved apply strategy (ADR-0009 decision 3) onto the backfill path. No
 * strategy defaults to `copy`: the COPY TEXT serializer round-trips every built-in type, so it is
 * the safe bootstrap rather than the fast one.
 */
function applyStrategyToInsertMethod(strategy: ApplyStrategy | undefined): InitialInsertMethod {
  switch (strategy) {
    case "json":
      return "json";
    case "insert":
      return "insert";
    default:
      return "copy";
  }
}

const DEFAULT_MAX_COMMIT_RETRIES = 5;
const defaultRetryDelayMs = (attempt: number) => Math.min(1000 * 2 ** (attempt - 1), 8000);

/**
 * Sync K Circuits shape streams into one consistency group (ADR-0055 + ADR-0056).
 *
 * The commit gate is the whole of ADR-0056's steady state: **commit when every shape's most recent
 * response asserted up-to-date**. That is a happens-before, not a position comparison. Offsets are
 * per-stream and the protocol only sanctions comparing them within a stream, so no `min` over
 * positions exists to take, and none is taken.
 *
 * The happens-before is airtight at ALIGNMENT — every stream has drained what the server held, and
 * everything held commits together — and weaker in the live steady state, where every stream's report
 * is latched true between parked long polls and each delivery commits on arrival. Two streams
 * carrying halves of one server transaction are answered separately, so the window in which one half
 * is applied and the other is not is their response inter-arrival, normally milliseconds. Closing it
 * needs a fence the engine does not emit — see `docs/backlog/0014-cross-stream-commit-fence.md`.
 *
 * The barrier is consulted **once per alignment generation**, at boot and after any must-refetch.
 * Its job there is narrow and specific: every stream can report drained while the engine still holds
 * a computed revocation, and a boot that claimed consistency in that window would present a store
 * missing an eviction. Mid-session the same condition is just a change arriving late.
 */
export async function syncCircuitsShapes(options: CircuitsSyncOptions): Promise<CircuitsSyncHandle> {
  const {
    pg,
    registry,
    key,
    metadataSchema,
    shapes,
    sessionScoped = false,
    debug = false,
    maxCommitRetries = DEFAULT_MAX_COMMIT_RETRIES,
    commitRetryDelayMs = defaultRetryDelayMs,
    bootStamp,
  } = options;

  const shapeNames = Object.keys(shapes);
  const { soleOccupants } = resolveTableSharing(shapes);

  const targets = new Map<string, ApplyTarget>(
    shapeNames.map((shapeName) => [shapeName, resolveApplyTarget(registry, shapes[shapeName]!.tableKey)]),
  );

  const subState =
    key === null ? null : await getSubscriptionState({ pg, metadataSchema, subscriptionKey: key, sessionScoped });

  /**
   * Which shapes may resume, and which must re-snapshot (ADR-0056 decision 6).
   *
   * The native must-refetch trigger is **the handle**, and it is discovered here rather than
   * received. The persisted handle is the stream this shape was reading; the granted one is the
   * stream the control plane has just named for it. When they differ the stored offset addresses a
   * *different stream*, and ds offsets carry no meaning across streams (PROTOCOL.md §10.2) — so
   * resuming from it is not stale, it is undefined.
   *
   * Every native reset funnels through this one check. A shape the engine evicted, a stream deleted
   * (404) or soft-deleted (410) underneath a live read, a stream that closed — each one ends with
   * the client re-subscribing, and re-subscribing is what produces a new path. That is the whole
   * mechanism: Electric needed an out-of-band `must-refetch` control message because its handles
   * were opaque server state the client could not compare, and here the client simply notices.
   */
  const resumable = new Set(
    shapeNames.filter((shapeName) => {
      const persisted = subState?.shape_metadata[shapeName];
      return persisted?.offset != null && persisted.handle === shapes[shapeName]!.streamUrl;
    }),
  );
  const rehydrating = shapeNames.filter((shapeName) => !resumable.has(shapeName) && subState !== null);

  // Per shape, the backfill strategy: an explicit override, else the registry's build-time
  // classification. Resolved per shape rather than per group so one shape's column profile never
  // forces its siblings onto a slower path.
  const insertMethod = new Map<string, InitialInsertMethod>(
    shapeNames.map((shapeName) => [
      shapeName,
      shapes[shapeName]!.initialInsertMethod ??
        applyStrategyToInsertMethod(classifyTableApplyStrategy(registry[shapes[shapeName]!.tableKey]!)),
    ]),
  );
  // A resume starts in plain-insert mode: the bulk backfill path is only ever correct onto an empty
  // table, which is a fresh subscription or a post-must-refetch re-snapshot. A shape whose handle
  // changed is the second of those — its rows are about to be cleared — so it takes the bulk path
  // too, rather than being penalised for a reset it did not cause.
  const useBulkBackfill = new Map<string, boolean>(
    shapeNames.map((shapeName) => [shapeName, !resumable.has(shapeName) && insertMethod.get(shapeName) !== "insert"]),
  );

  const inbox = new StreamInbox(shapeNames);
  // Seeded, not merely declared: a shape re-hydrating onto a store that still holds the previous
  // stream's rows must clear them in the same transaction the new snapshot lands in, or the two
  // memberships merge and every row the shape lost stays visible forever.
  const truncateNeeded = new Set<string>(rehydrating);
  let unsubscribed = false;
  let degraded = false;
  let commitInFlight: Promise<void> | null = null;
  let commitRerun = false;
  let initialSyncSignalled = false;

  const bulkAppliers = {
    json: applyMessagesToTableWithJson,
    copy: applyMessagesToTableWithCopy,
    insert: applyInsertsToTable,
  } as const;

  /**
   * Apply everything currently held, in one transaction, and persist each shape's offset with it.
   *
   * Peek rather than drain: the batch stays in the inbox until the transaction actually succeeds, so
   * a commit that exhausts its retries HOLDS its work instead of losing it, and the persisted offset
   * does not advance — a later resume re-streams exactly that batch.
   */
  const commitHeld = async (): Promise<boolean> => {
    const appliedAt = nowMs();
    const held = inbox.peekAll();
    const epochsAtPeek = inbox.snapshotEpochs();
    const offsets = inbox.pendingOffsets();
    const shapesToTruncate = new Set(truncateNeeded);

    const runCommit = () =>
      pg.transaction(async (tx) => {
        // Tier ③ (ADR-0028 allow-list): a `SET LOCAL` GUC — the sync-origin flag the apply trigger
        // reads to tell streamed server truth from local writes. GUCs have no tier-①/② builder form.
        await tx.exec(`SET LOCAL ${metadataSchema}.syncing = true;`);

        for (const shapeName of shapeNames) {
          const target = targets.get(shapeName)!;
          const spec = shapes[shapeName]!;
          let changes = held.get(shapeName) ?? [];

          if (shapesToTruncate.has(shapeName)) {
            if (spec.onMustRefetch) {
              await spec.onMustRefetch(drizzleOverPg(tx));
              await assertClearLeftNoResidue({ pg: tx, target, shapeName, soleOccupant: soleOccupants.has(shapeName) });
            } else {
              // A must-refetch wipe is engine cache maintenance, not server truth (ADR-0029 D4), so it
              // TRUNCATEs rather than reacting per row. Tier ②: TRUNCATE has no Drizzle builder, so the
              // table object is interpolated rather than its name spliced.
              await drizzleOverPg(tx).execute(sql`TRUNCATE ${target.table}`);
            }
          }

          // The bulk backfill fast path: the leading run of upserts, bulk-loaded onto an empty table
          // (a fresh subscription or a post-truncate re-snapshot) through a tier that cannot express
          // ON CONFLICT. What that tier requires is DISTINCT primary keys — and on the two-verb wire
          // (ADR-0058) the run does not supply them: `upsert` asserts a row's value and says nothing
          // about whether it existed, so a stream read from `-1` carries one envelope per revision
          // and any key ever updated repeats. That is the ordinary shape of a fresh replay, not an
          // anomaly. So the run is folded to its net rows first — ADR-0014's fold, the same one the
          // remainder takes; for an all-upsert run it yields no deletes and exactly one row per key,
          // last wins in stream order. A plain INSERT of DISTINCT keys onto an empty table is what
          // the fast path buys.
          if (useBulkBackfill.get(shapeName) && changes.length > 0) {
            const leadingUpserts: ChangeLike[] = [];
            const remainder: ChangeLike[] = [];
            let sawDelete = false;
            for (const change of changes) {
              if (!sawDelete && change.headers.operation === "upsert") leadingUpserts.push(change);
              else {
                sawDelete = true;
                remainder.push(change);
              }
            }
            const backfill = foldChangeBatch(leadingUpserts as never).upserts;
            const method = insertMethod.get(shapeName)!;
            // COPY has no ON CONFLICT clause and cannot be mixed with a following per-row apply of the
            // same key, so the last net row is handed back to the fold rather than bulk-loaded.
            if (backfill.length > 0 && method === "copy") remainder.unshift(backfill.pop()!);
            changes = remainder;

            if (backfill.length > 0) {
              // ADR-0045: a table that legitimately receives locally-derived provisional rows must not
              // collide with them here — a trigger firing during another table's apply in the same
              // catch-up can create rows before this snapshot lands.
              const applyBackfill =
                target.applyMode === "upsert"
                  ? method === "insert"
                    ? applyUpsertsToTable
                    : applyUpsertsToTableWithJson
                  : bulkAppliers[method];
              await applyBackfill({ pg: tx, target, messages: backfill, debug });
              useBulkBackfill.set(shapeName, false);
            }
          }

          if (changes.length === 0) continue;

          // ADR-0014: fold to one net op per primary key, then DELETE → UPSERT. A re-created key's
          // delete must precede its upsert; every other key lands in exactly one statement.
          //
          // Always the upsert applier, never a plain INSERT: the engine emits `upsert`, which asserts
          // the row's value and says nothing about whether it existed. ADR-0014's plain-INSERT rule
          // rested on `insert` meaning "this row is new", and that verb is gone from the wire — see
          // {@link StreamOperation}. `applyMode` no longer selects between insert and upsert here; it
          // survives only to keep the BULK BACKFILL path conflict-tolerant (below).
          const folded = foldChangeBatch(changes as never);
          if (folded.deletes.length > 0) {
            await applyBulkDeletesToTable({ pg: tx, target, messages: folded.deletes, debug });
          }
          if (folded.upserts.length > 0) {
            await applyUpsertsToTable({ pg: tx, target, messages: folded.upserts, debug });
          }
        }

        if (key !== null) {
          // The offsets ride the SAME transaction as the rows they acknowledge. `last_lsn` has no
          // native meaning — ADR-0056 makes the per-shape offset the only frontier — so it is written
          // as a constant until the vestigial column itself is dropped.
          await updateSubscriptionState({
            pg: tx,
            metadataSchema,
            subscriptionKey: key,
            sessionScoped,
            shapeMetadata: Object.fromEntries(
              shapeNames.map((shapeName) => {
                const spec = shapes[shapeName]!;
                return [
                  shapeName,
                  {
                    handle: spec.streamUrl,
                    offset: (offsets.get(shapeName) ?? "-1") as never,
                    // The identity rides with the cursor rather than being reconstructed later: the
                    // next subscribe reads this row BEFORE it has any shape map to look anything up
                    // in, and a scope it is no longer granted has nothing else left naming it.
                    shapeKey: spec.identity.shapeKey,
                    ...(spec.identity.scope ? { scope: spec.identity.scope } : {}),
                  },
                ];
              }),
            ),
            lastLsn: BigInt(0),
            debug,
          });
        }

        // Discard rather than persist work during teardown: pgwasm skips the COMMIT once the tx is
        // rolled back, so both the rows and the offset advance are undone and a resume re-streams.
        if (unsubscribed) await tx.rollback();
      });

    for (let attempt = 1; ; attempt++) {
      if (unsubscribed) return false;
      try {
        await runCommit();
        if (unsubscribed) return false;
        // ADR-0034: the apply wall for this group, recorded BEFORE `signalInitialSyncIfReady` — the
        // ready edge freezes the accumulator, and the commit that caused it must still be counted.
        bootStamp?.onApply(nowMs() - appliedAt);
        inbox.ackAll(epochsAtPeek);
        for (const shapeName of shapesToTruncate) truncateNeeded.delete(shapeName);
        signalInitialSyncIfReady();
        return true;
      } catch (error) {
        if (unsubscribed) return false;
        if (attempt >= maxCommitRetries) {
          degraded = true;
          options.onSyncError?.(error instanceof Error ? error : new Error(String(error)), "local-database");
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, commitRetryDelayMs(attempt)));
      }
    }
  };

  function signalInitialSyncIfReady(): void {
    if (initialSyncSignalled || !inbox.isGroupUpToDate()) return;
    initialSyncSignalled = true;
    options.onInitialSync?.();
  }

  /**
   * Single-flight commit queue: at most one commit runs at a time, and anything buffered while one
   * is in flight coalesces into the next run rather than queueing a second transaction.
   *
   * Refuses to run while degraded — a later batch must never apply over a held, unapplied one.
   */
  const enqueueCommit = (): Promise<void> => {
    if (degraded || unsubscribed) return Promise.resolve();
    if (commitInFlight) {
      commitRerun = true;
      return commitInFlight;
    }
    commitInFlight = (async () => {
      try {
        do {
          commitRerun = false;
          if (!(await gateOpen())) break;
          if (unsubscribed) break;
          await commitHeld();
        } while (commitRerun && !degraded && !unsubscribed);
      } finally {
        commitInFlight = null;
      }
    })();
    return commitInFlight;
  };

  /**
   * Whether the group may commit right now.
   *
   * Every shape drained, plus — for the first commit of each alignment generation — the engine
   * barrier. An unsatisfied barrier does not fail: the group simply does not align yet and retries
   * on the next delivery, which is correct if slower.
   *
   * A **degraded** engine is the one reading that is not a delay, and is handled the opposite way.
   */
  const gateOpen = async (): Promise<boolean> => {
    if (!inbox.isGroupUpToDate()) return false;
    if (!inbox.needsAlignment()) return true;
    if (!inbox.everyShapeReported()) return false;

    try {
      const barrier = await options.readBarrier();
      // Lost membership effects are terminal, and waiting them out is the one wrong response: the
      // engine holds the abandoned batch's `pendingFlips` count forever, so a group that merely held
      // would be indistinguishable from a slow engine while quietly never aligning. The engine has
      // latched itself degraded and refuses its membership-bearing routes until it is restarted; the
      // client says so and stops.
      if (barrier.flipFailures > 0) {
        degraded = true;
        options.onSyncError?.(
          new Error(
            `[pgxsinkit] the sync engine abandoned ${barrier.flipFailures} membership flip batch(es) after exhausting ` +
              `its retries and is degraded: those effects are lost, so this store cannot be proven consistent. The ` +
              `engine must be restarted and the client re-subscribed.`,
          ),
        );
        return false;
      }
      // The alignment term is `pendingFlips` (ADR-0056 d3) — no computed revocation still undelivered.
      // Per-table offsets at tail are what each stream's own up-to-date report already asserts.
      if (barrier.pendingFlips > 0) {
        if (debug) console.log("alignment barrier unsatisfied", barrier);
        return false;
      }
      inbox.markAligned();
      if (debug) console.log("aligned on barrier", barrier);
      return true;
    } catch (error) {
      // A barrier the client cannot read is a DELAY, not a failure (ADR-0056): the group stays on the
      // pre-alignment gate and tries again on the next delivery.
      if (debug) console.log("alignment barrier unreachable", error);
      return false;
    }
  };

  const group: ShapeGroup = createShapeGroup({
    ...(options.signal ? { signal: options.signal } : {}),
    shapes: Object.fromEntries(
      shapeNames.map((shapeName) => [
        shapeName,
        {
          url: shapes[shapeName]!.streamUrl,
          ...(resumable.has(shapeName) ? { offset: String(subState!.shape_metadata[shapeName]!.offset) } : {}),
        },
      ]),
    ),
    token: options.token,
    live: options.live ?? true,
    ...(options.onTokenRejected ? { onTokenRejected: options.onTokenRejected } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.onStreamEnd
      ? {
          onStreamEnd: (shapeName: string, error: Error | null) => {
            if (unsubscribed) return;
            options.onStreamEnd?.(shapeName, error);
          },
        }
      : {}),
  });

  group.subscribe(async (batch) => {
    if (unsubscribed) return;
    // A delivered batch means a fetch just succeeded — the read path is alive, so a runtime can clear
    // an auth-needed status once a fresh token starts working again (ADR-0013).
    options.onSyncActivity?.();

    // ADR-0034: one delivered response, carrying its change rows — the fetch/rows half of the group's
    // boot stamp. Recorded before the apply so a report attributes network wait and apply wall apart.
    bootStamp?.onBatchDelivered(batch.envelopes.length);

    const target = targets.get(batch.shape)!;
    inbox.ingestBatch(
      batch.shape,
      batch.envelopes.map((envelope) => envelopeToChange(target, envelope)),
      batch.offset,
      batch.upToDate,
    );
    await enqueueCommit();
  });

  await group.start();

  return {
    unsubscribe(): void {
      unsubscribed = true;
      group.unsubscribeAll();
    },
    settled: async () => {
      await commitInFlight;
    },
    get isUpToDate(): boolean {
      // Never claim up-to-date on an unapplied commit or after going degraded: the read cache must
      // not assert it matches the server while work is held (ADR-0009 decision 5).
      return !degraded && commitInFlight === null && !inbox.hasBufferedBatches() && inbox.isGroupUpToDate();
    },
  };
}

/**
 * K shapes may share one table (ADR-0055 decision 4), but only when each brings a scoped clear.
 *
 * The default must-refetch is a TRUNCATE of the whole table, which would wipe a co-tenant scope's
 * rows — so this is the same condition the removed ingest engine's one-shape-per-table guard enforced
 * (ADR-0055 decision 4), stated as the requirement it always was rather than as a prohibition on
 * sharing.
 *
 * Returns the shapes that are the **sole occupant** of their table, which is the set
 * {@link assertClearLeftNoResidue} can check: for those, and only those, "this shape's rows are
 * gone" and "the table is empty" are the same statement.
 */
function resolveTableSharing(shapes: Record<string, CircuitsShapeSpec>): { soleOccupants: Set<string> } {
  const byTable = new Map<string, string[]>();
  for (const [shapeName, spec] of Object.entries(shapes)) {
    const sharing = byTable.get(spec.tableKey) ?? [];
    sharing.push(shapeName);
    byTable.set(spec.tableKey, sharing);
  }

  const soleOccupants = new Set<string>();
  for (const [tableKey, sharing] of byTable) {
    if (sharing.length < 2) {
      soleOccupants.add(sharing[0]!);
      continue;
    }
    const bare = sharing.filter((shapeName) => !shapes[shapeName]!.onMustRefetch);
    if (bare.length > 0) {
      throw new Error(
        `[pgxsinkit] shapes ${bare.join(", ")} share table "${tableKey}" without an onMustRefetch — the ` +
          `default must-refetch truncates the whole table and would wipe the other shapes' rows. A ` +
          `shared-tier shape derives a scoped clear from its scope key.`,
      );
    }
  }
  return { soleOccupants };
}

/**
 * After a custom {@link CircuitsShapeSpec.onMustRefetch}, assert the clear actually cleared.
 *
 * This is one of the two checks that replace ADR-0014's primary-key collision tripwire. That
 * tripwire was never an application-data guard — Postgres enforces PK uniqueness upstream, so the
 * server cannot send two distinct rows sharing a key. It was an invariant alarm on the replication
 * machinery, and the state it could actually catch was *stale rows the client should no longer
 * hold*. It fired only indirectly, when the server later re-sent one of those keys as an `insert`.
 * With `upsert` on the wire the alarm is unreachable, so the invariant is asserted where it lives
 * instead: at the clear, on the shape whose own callback is responsible for it.
 *
 * **Only sound for a sole occupant.** When K shapes share a table, each brings a scoped clear that
 * deliberately leaves its co-tenants' rows in place, and the client holds no scope predicate to
 * subtract them with (`CircuitsShapeSpec` carries an opaque callback, not a scope key). Demanding
 * emptiness there would fail every correct shared-table clear. What carries the shared case is the
 * contract in {@link resolveTableSharing}, not a check here — stated plainly rather than papered
 * over with a check that only looks like one.
 *
 * The default TRUNCATE path is not routed here: it cannot leave residue, so the query would be pure
 * cost. Must-refetch is rare, so the surviving cost is a single existence probe per reset.
 */
async function assertClearLeftNoResidue({
  pg,
  target,
  shapeName,
  soleOccupant,
}: {
  pg: Pgwasm | Transaction;
  target: ApplyTarget;
  shapeName: string;
  soleOccupant: boolean;
}): Promise<void> {
  if (!soleOccupant) return;

  const residue = await drizzleOverPg(pg)
    .select({ one: sql<number>`1` })
    .from(target.table)
    .limit(1);
  if (residue.length === 0) return;

  throw new Error(
    `[pgxsinkit] shape "${shapeName}" ran its onMustRefetch but rows remain in its table, and it is ` +
      `the only shape on that table — so the clear was incomplete. The re-snapshot that follows would ` +
      `merge onto rows the shape no longer holds, leaving them visible forever. Fix the onMustRefetch ` +
      `to clear everything this shape syncs, or drop it and take the default TRUNCATE.`,
  );
}
