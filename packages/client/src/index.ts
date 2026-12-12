import { defineRelations } from "drizzle-orm/relations";

import type {
  MutationAck,
  MutationDiagnostics,
  MutationSummary,
  RegistryRelations,
  RegistryTables,
  RegistryViews,
  StorageBuild,
  StorageDurability,
  StoreBuildCheckSite,
  SyncRuntimeStatus,
  SyncStorageDeclaration,
  SyncTableCreateInput,
  SyncTableEntry,
  SyncTableName,
  SyncTableRegistry,
  SyncTableUpdateInput,
  WriteMode,
} from "@pgxsinkit/contracts";
import {
  fingerprintRegistry,
  getSyncRegistryStorage,
  isClaimsDependentRowFilter,
  resolveStorageDeclaration,
} from "@pgxsinkit/contracts";
import {
  createPgwasm,
  type PgwasmOptions,
  type PostgresBuild,
  type QueryOptions,
  type Results,
  type Transaction,
} from "@pgxsinkit/pgwasm";
import { cBuild } from "@pgxsinkit/pgwasm-c";
import type { PgwasmDatabase } from "@pgxsinkit/pgwasm/drizzle";
import { drizzle } from "@pgxsinkit/pgwasm/drizzle";
import { live, type PgwasmWithLive } from "@pgxsinkit/pgwasm/live";
// Type-only import (erased at runtime): the OPFS store factory's option/return types for the `opfs://`
// branch. The `/opfs` VALUES (`createOpfsPgwasm`, `strictSync`) are loaded lazily via dynamic `import()`, so the
// store's code stays off every bundle and boot that never opens an OPFS store.
import type { CreateOpfsPgwasmOptions, OpfsPgwasm } from "@pgxsinkit/pgwasm/opfs";

import { type BootReport, type BootReportBuilder, createBootReportBuilder } from "./boot-report";
import { type CircuitsGroupSyncResult, startCircuitsSync } from "./circuits/group-sync";
import {
  type ConvergenceDriver,
  type ConvergenceTrigger,
  createConvergenceDriver,
  isBrowserOffline,
} from "./convergence";
import { syncDebug, timeAsync } from "./debug";
import { describeErrorChain, isLocalDatabaseError } from "./error-chain";
import {
  createEventFlushDriver,
  createEventLaneRuntime,
  deriveBatchEventUrl,
  type EventAppendResult,
  type EventFlushDriver,
  type EventLaneOptions,
  type EventLaneReport,
  type EventLaneRuntime,
  type OutboxStatus,
} from "./event-lane";
import { type DataExportOptions, type DataExportResult, performDataExport } from "./export-data";
import { type DiagnosticExportOptions, type DiagnosticExportResult, performDiagnosticExport } from "./export-dump";
import { performStoreExport, type StoreExportOptions, type StoreExportResult } from "./export-store";
import {
  assertLazyRefsActivated,
  buildLazyGuardIndex,
  findReferencedLazyKeysInSql,
  findReferencedSyncedKeysInSql,
} from "./lazy-guard";
import { createLifecycleSlot } from "./lifecycle-slot";
import { wrapLiveQueryForMaterialization } from "./live-rows-sql";
import {
  clearLazyGroupActivation,
  type LocalStoreVersionEvent,
  readActivatedLazyGroups,
  readCacheHydrating,
  readStoredLocalSchemaFingerprint,
  reconcileLocalStoreVersion,
  upgradeDurableLocalStore,
  writeCacheHydrating,
  writeLazyGroupActivation,
  writeStoredLocalSchemaFingerprint,
} from "./local-store";
import {
  createMutationRuntime,
  type MutationBatchItem,
  type MutationDetail,
  type MutationKind,
  type QuarantinedMutationRetryCandidate,
  type QuarantinedMutationRetryInspection,
  type QuarantinedMutationRetryPolicy,
  type QuarantinedMutationRetryRequest,
  type QuarantinedMutationRetryResult,
  type WriteUnit,
} from "./mutation";
import { createMutationsApi, type MutationsApi } from "./mutations-api";
import { createOpfsEffects, type OpfsEffectsDeps } from "./opfs-effects";
import { ReadCacheResetRefusedError } from "./read-cache-reset";
import {
  buildDataExportCloneCleanupSql,
  buildDataExportEnumHeaderSql,
  buildDesyncTableSql,
  buildDropReadCacheSql,
  buildLocalMetaBootstrapSql,
  buildWipeLocalStoreSql,
  collectDataExportSyncedTableNames,
  computeLocalSchemaFingerprint,
  generateDurableLocalSchemaSql,
  generateEphemeralLocalSchemaSql,
  generateLocalSchemaSql,
} from "./schema";
import {
  resolveDeniedBootAuthority,
  type ResolvedStorageBackend,
  resolveStoreBoot,
  type ResolveStoreBootOptions,
  type StoreBootResolution,
} from "./store-boot";
import { assertStoreBuild, isStoreBuildRefusal } from "./store-build";
import { runCommitmentBarrier } from "./store-lifecycle";
import {
  META_STORE_UNAVAILABLE,
  readStoreMetaRecord,
  type StoreBootVerdict,
  type StoreMetaDeps,
  writeStoreMetaRecord,
} from "./store-meta";
import { acquireStoreOwnership } from "./store-ownership-lock";
import {
  classifyNonPersistentStorage,
  NonPersistentStoreError,
  normaliseStorePathInput,
  readTestStoreMarker,
  resolveStoreDataDir,
  RestoreTargetExistsError,
  type StorePathInput,
  storeTargetExists,
} from "./store-path";
import { DEFAULT_METADATA_SCHEMA } from "./sync/metadata-tables";
import {
  clearSubscriptionMetadata,
  deleteSubscriptionState,
  migrateSubscriptionMetadataTables,
} from "./sync/subscription-state";
import { LiveRowsMaterializer } from "./worker/live-diff";
import {
  createLiveQueryManager,
  type LiveQueryDiagnostics,
  type LiveQueryManager,
  validateLiveQueryPolicy,
} from "./worker/live-query-manager";

export { generateLocalSchemaSql };
export { LocalStoreUpgradeRequiredError, type LocalStoreUpgradeRequiredDetail } from "./local-store";
export { wrapLiveQueryForMaterialization } from "./live-rows-sql";
export type { BootReport } from "./boot-report";
export {
  type CloneDumpPhases,
  type CloneDumpResult,
  type DiagnosticExportDeps,
  type DiagnosticExportOptions,
  type DiagnosticExportResult,
  performDiagnosticExport,
  runThrowawayCloneDump,
} from "./export-dump";
export {
  type DataExportDeps,
  DataExportDrainError,
  type DataExportOptions,
  type DataExportResult,
  DEFAULT_DRAIN_TIMEOUT_MS,
  type DrainJournalOption,
  type DrainJournalOptions,
  performDataExport,
} from "./export-data";
export {
  type DataExportReport,
  deriveStoreId,
  type DiagnosticDumpReport,
  type ExportReport,
  type ExportReportCommon,
  performDatadirDump,
  performStoreExport,
  type StoreBackupReport,
  type StoreExportDeps,
  type StoreExportOptions,
  type StoreExportResult,
} from "./export-store";
export { createLifecycleSlot, LifecycleBusyError, type LifecycleSlot } from "./lifecycle-slot";
export { ReadCacheResetRefusedError } from "./read-cache-reset";
// The Event lane's client half (ADR-0053). The runtime/driver factories are exported alongside the types
// because the lane is composable the same way the mutation runtime is (the harness and tests drive them
// directly); app code reaches it through `client.appendEvent` / `onOutboxStatus` / `onEventLaneReport`.
export {
  classifyEventBatchFailure,
  computeEventBackoffMs,
  createEventFlushDriver,
  createEventLaneRuntime,
  DEFAULT_EVENT_BACKOFF_BASE_MS,
  DEFAULT_EVENT_BACKOFF_CEILING_MS,
  DEFAULT_EVENT_BATCH_SIZE,
  DEFAULT_EVENT_FLUSH_INTERVAL_MS,
  deriveBatchEventUrl,
  type EventAppendResult,
  type EventBackoffOptions,
  type EventFlushDriver,
  type EventFlushDriverOptions,
  type EventFlushGate,
  type EventLaneBackoffTransition,
  type EventLaneDb,
  type EventLaneOptions,
  type EventLaneReport,
  type EventLaneRuntime,
  type EventLaneVerdict,
  EventPayloadInvalidError,
  EventPayloadTooLargeError,
  type EventStreamFlushOptions,
  EventStreamsNotRegisteredError,
  type OutboxStatus,
  parseRetryAfterMs,
  resolveBatchEventUrl,
  UnknownEventStreamError,
} from "./event-lane";
export {
  destroyStoreArtifacts,
  type ElectedEngineWorker,
  ElectedEngineUnconstructibleError,
  ProvisionExpiredError,
  quiesceStoreWorker,
  StoreDestroyRefusedError,
  type StoreDestructionRetryOptions,
  type StoreWorkerQuiesceOptions,
  type StoreWorkerQuiesceOutcome,
  wrapEngineWorker,
} from "./worker/attach-sync-client";
export {
  ENGINE_RELOCATED_CODE,
  EngineRelocatedError,
  type EngineRelocatedOutcome,
  type ExecutionLimitConfig,
  ExecutionLimitMismatchError,
  PROVISION_STALLED_CODE,
  // The typed refusal a stalled spare-store adoption raises — the companion to `ProvisionExpiredError`
  // above: that one bounds the PROVISION call, this one bounds an ATTACH waiting on the spare.
  ProvisionStalledError,
  provisionStalledFromWire,
  type ProvisionStalledWire,
} from "./worker/engine-control";
export { createOpfsEffects, type OpfsEffects, type OpfsEffectsDeps } from "./opfs-effects";
export { STORE_OWNERSHIP_WAIT_MS, StoreOwnershipWaitError } from "./store-ownership-lock";
export {
  COMMITTED_STORE_UNREACHABLE_CODE,
  CommittedStoreUnreachableError,
  committedStoreUnreachableFromWire,
  type CommittedStoreUnreachableWire,
  resolveStoreBoot,
  type ResolvedStorageBackend,
  type ResolveStoreBootOptions,
  type StoreBootResolution,
} from "./store-boot";
export {
  // The DECLARED store engine (ADR-0050 addendum): loading a `storage.engine.module` and taking its
  // `createStore`. The worker uses it for every declared mint; an app whose in-process fallback must
  // honour the same declaration uses it there.
  createStoreEngineResolver,
  loadStoreEngineFactory,
  type StoreEngineFactory,
  type StoreEngineModuleLoader,
} from "./store-engine";
export {
  InvalidStorePathError,
  NonPersistentStoreError,
  resolveStoreDataDir,
  RestoreTargetExistsError,
  storeIndexedDbDatabaseName,
  storeTargetExists,
} from "./store-path";
export {
  type ConvergenceClient,
  type ConvergenceDriver,
  type ConvergenceDriverOptions,
  type ConvergenceTrigger,
  createBrowserConvergenceTrigger,
  createConvergenceDriver,
  createIntervalConvergenceTrigger,
} from "./convergence";
export { setSyncDebugSink, syncDebug, timeAsync } from "./debug";
export {
  type AttachedSyncClient,
  attachSyncClient,
  type AttachSyncClientOptions,
  provisionSyncWorker,
  WorkerConnectionTimeoutError,
} from "./worker/attach-sync-client";
export { defineSyncWorker, type DefineSyncWorkerOptions, type SyncWorkerHost } from "./worker/define-sync-worker";
export {
  computeLiveDiff,
  type LiveDiffState,
  LiveRowsMaterializer,
  rowKey,
  seedLiveDiffState,
} from "./worker/live-diff";
export type { LiveQueryDiagnostics };
export { createWorkerTokenCache, type WorkerTokenCache } from "./worker/token-cache";
export {
  type AttachAckPayload,
  type AttachPayload,
  type AuthTokenSnapshot,
  BRIDGE_CHANNEL,
  BRIDGE_PROTOCOL_VERSION,
  type BridgeCodec,
  type BridgeEnvelope,
  type BridgeEvent,
  type BridgeMessageType,
  type BridgePort,
  type BridgeTransferable,
  encodeEnvelope,
  type ExportArtefactWire,
  identityCodec,
  isBridgeEnvelope,
  type LiveDiffPayload,
  type LiveInitialPayload,
  postBridgeMessage,
  type ProvisionAckPayload,
  type ProvisionPayload,
  type RpcOp,
  type RpcPayload,
  type RpcResultPayload,
  type SetOnlinePayload,
  type SubscribePayload,
  type TokenRequestPayload,
  type TokenResponsePayload,
  type WakePayload,
} from "./worker/protocol";
export {
  assertLazyRefsActivated,
  buildLazyGuardIndex,
  findReferencedLazyKeysInSql,
  findReferencedSyncedKeysInSql,
  type LazyGuardIndex,
  LazyRelationNotActivatedError,
} from "./lazy-guard";
// The Outbox's object NAMES are public contract like its shape (ADR-0053 decision 2) — inspection
// surfaces (the board's schema map, debug tooling) need them without re-deriving DDL internals.
export { OUTBOX_SEQUENCE, OUTBOX_TABLE } from "./schema";

// The COPY TEXT bulk-load seam (ADR-0061). PUBLIC because a consumer's LOCAL-ONLY table — one pgxsinkit
// does not manage, so `mutate`/`tables.*` do not apply to it — has no other way to load 10k rows without
// paying an INSERT per row: `buildCopyFromBlobStatement` renders the tier-③ `COPY … FROM '/dev/blob'`
// statement from the REAL Drizzle table object and serializes the rows with the SAME serializer the sync
// applier uses, and the resulting {@link RawStatement} goes straight to `rawTransaction`/`rawQuery`.
// `generateCopyData`/`serializeCopyValue` are exported under it for a caller that renders its own COPY.
export {
  buildCopyFromBlobStatement,
  type CopyFromBlobStatementOptions,
  generateCopyData,
  serializeCopyValue,
} from "./sync/copy";

// The Circuits-native read transport (ADR-0055 decision 10): pgxsinkit's own long-poll reader of
// durable-streams, through the edge (ADR-0065 decision 6). Everything above the transport stays ours.
export { createTokenRecovery, readShapeStream, STREAM_START } from "./circuits/stream-source";
export type {
  ShapeStreamSubscription,
  StreamBatch,
  StreamErrorHandler,
  StreamSourceOptions,
} from "./circuits/stream-source";
export { createShapeGroup } from "./circuits/shape-group";
export type { GroupShapeSpec, ShapeGroup, ShapeGroupBatch, ShapeGroupOptions } from "./circuits/shape-group";
export { envelopeToChange, primaryKeyFromStreamKey } from "./circuits/envelope-to-change";
export type { ChangeLike } from "./circuits/envelope-to-change";
export { StreamInbox } from "./circuits/stream-inbox";
export type { BufferedBatch } from "./circuits/stream-inbox";
export { createBarrierReader, openSubscriptionSession } from "./circuits/subscription-client";
export type {
  GrantedStream,
  RefusedStream,
  ShapeSubscriptionRequest,
  SubscriptionClientOptions,
  SubscriptionSession,
} from "./circuits/subscription-client";
export { startCircuitsSync } from "./circuits/group-sync";
export type { CircuitsGroupSyncOptions, CircuitsGroupSyncResult, CircuitsTableSyncResult } from "./circuits/group-sync";
export { syncCircuitsShapes } from "./circuits/sync-engine";
export type {
  CircuitsShapeSpec,
  CircuitsSyncHandle,
  CircuitsSyncOptions,
  ConvergenceBarrier,
} from "./circuits/sync-engine";
export {
  type AllMutationsView,
  getAllMutationsView,
  getJournalTable,
  getLocalMetaTable,
  getOutboxTable,
  getOverlayTable,
  getReadModelView,
  getSyncedLocalTable,
  getSyncStateView,
  type JournalTable,
  type LocalMetaTable,
  type OutboxTable,
  type OverlayTable,
  type ReadModelView,
  type SyncStateView,
} from "./local-tables";
export {
  createMutationsApi,
  type MutationListOptions,
  type MutationListSubscription,
  type MutationsApi,
  type MutationsApiDeps,
  type MutationSummaryDetail,
  type MutationSummarySubscription,
} from "./mutations-api";
export type { LocalStoreVersionEvent };

/**
 * A write-path method was invoked against a client whose `writeReady` stage has not resolved and the caller
 * opted out of awaiting it (ADR-0041). pgxsinkit's own write methods always `await writeReady` internally, so
 * this is NEVER thrown on the stage-1 default path. It is **reserved for the stage-2 opt-out surface** — the
 * ADR's typed pre-`writeReady` rejection for a consumer who chooses not to await — so a pre-`writeReady` write
 * fails loudly rather than silently no-oping. Exported now so that surface is a non-breaking addition later.
 */
export class WriteNotReadyError extends Error {
  constructor() {
    super(
      "pgxsinkit: write attempted before `writeReady` resolved. Await `client.writeReady` (the default write " +
        "methods do this for you) before enqueuing, or gate the write on it.",
    );
    this.name = "WriteNotReadyError";
  }
}

/**
 * The client was stopped/destroyed (or its worker attachment detached) before a boot stage it exposed could
 * resolve (ADR-0041 FIX 2). `stop()`/`destroy()` reject the still-pending `writeReady` and `ready` with this so
 * a parked mutation or an `await client.ready` / `client.start()` fails FAST rather than hanging forever after
 * teardown. `bootSettled` still RESOLVES (it means "teardown completion", not "boot succeeded").
 */
export class ClientDisposedError extends Error {
  constructor() {
    super("pgxsinkit: the client was stopped/destroyed before this readiness stage resolved.");
    this.name = "ClientDisposedError";
  }
}

// The store carries pgwasm's own `live` extension and nothing else. The pgxsinkit sync runtime is not an
// extension at all (ADR-0032 S1): `createSyncClient` starts it BESIDE the store (`startCircuitsSync`)
// rather than attaching a namespace to the instance, so a store's type is exactly pgwasm + `live`
// whether or not sync ever runs on it.
export type PgwasmClient = PgwasmWithLive;

/** Options for {@link createPgwasmClient}. */
export interface CreatePgwasmClientOptions {
  /**
   * The Postgres build the store runs on (see {@link CreateSyncClientOptions.build}); defaults to `cBuild`.
   * Pass `createCBuild({ assets })` to hand in pre-warmed WASM modules and filesystem bundle: a rejected warm
   * falls back to the build's own asset load, so it never fails the create.
   */
  build?: PostgresBuild;
  /**
   * @internal Toolkit-internal declared-build carrier (ADR-0063), NOT a public per-open knob: the registry's
   * resolved `storage.build`, threaded by the sites that resolve a declaration (`createSyncClient`'s mints,
   * the worker's provision and spare mints). When present, the supplied {@link build} must be that build
   * ({@link StorageBuildMismatchError}, thrown before the store is touched); absent, no declaration is checked.
   */
  declaredBuild?: StorageBuild;
  /**
   * @internal The site the {@link declaredBuild} check reports; defaults to `"createPgwasmClient"`.
   */
  buildCheckSite?: StoreBuildCheckSite;
  /**
   * @internal Toolkit-internal durability carrier (ADR-0047), NOT a public per-open knob. Durability is
   * registry-declared: {@link createSyncClient} resolves `storage.durability ?? "relaxed"` off its registry
   * and threads the resolved mode in here — the ONE resolution point — for every mint it funnels through this
   * factory (its own boot, the worker provision/spare mint, the pre-expose idb drain read). Defaults to
   * `"relaxed"` when absent and is stamped onto the `boot pgwasm.create` rail (ADR-0047 D3). On idb, relaxed
   * returns before the whole-datadir snapshot flush and schedules it asynchronously; strict keeps that
   * synchronous snapshot (~100–200ms per statement). On OPFS-repacked the package factory keeps pgwasm on its
   * awaited host path: relaxed routine sync asserts health without an ordinary physical flush, while strict
   * flushes arena data before metadata. Initialization, activation, and open-state close retain strict
   * ordering in both OPFS modes.
   */
  durability?: StorageDurability;
  /**
   * @internal Test-only storage-backend override (ADR-0036). `"memory"` resolves the store to a
   * scheme-selected in-memory store — the sanctioned unit-test/ephemeral lane. Never a product
   * configuration: reached only through `@pgxsinkit/client/testing`, never consumer-facing.
   */
  backendOverride?: "memory";
  /**
   * A store-backup tarball to seed the new store from (ADR-0035 decision 6, restore) — a `File`/`Blob` as
   * produced by {@link SyncClient.exportStore}. Passed straight to pgwasm's `loadDataDir`, so the created
   * store boots ON the backup's datadir. Restore is a CREATION-path feature: the caller (`createSyncClient`)
   * has already proven the target does not yet exist ({@link storeTargetExists}); this option carries no
   * freshness check of its own. A corrupt/foreign tarball surfaces as a pgwasm boot failure here.
   */
  restoreFrom?: File | Blob;
  /**
   * @internal ADR-0049 (capability-driven engine placement) step 10a: the placement probe's result, threaded
   * from the caller (the boot path resolves it via {@link resolveStoreBoot}). Default `false` keeps today's
   * behavior BYTE-IDENTICAL — the store resolves to `idb://` / `file://` / `memory://` exactly as before.
   * `true` resolves the browser store to `opfs://`, which routes to the opfs-repacked factory below.
   */
  hasOpfsSyncAccess?: boolean;
  /**
   * @internal ADR-0049 step 10a: the opfs-repacked factory + store-directory seam, injectable so Bun unit
   * tests exercise the `opfs://` branch WITHOUT loading real WASM/OPFS. In production both default to the real
   * implementations (`createOpfsPgwasm` via a lazy `import()`, and the OPFS effects' store directory
   * handle). Never consumer-facing.
   */
  opfsFactories?: {
    /** The OPFS store factory; defaults to a lazily-imported `createOpfsPgwasm` from `@pgxsinkit/pgwasm/opfs`. */
    createOpfsPgwasm?: (
      options: CreateOpfsPgwasmOptions<{ live: typeof live }>,
    ) => Promise<OpfsPgwasm<{ live: typeof live }>>;
    /** The create-if-absent store directory handle for the factory; defaults to the real OPFS effects. */
    getStoreDirectoryHandle?: () => Promise<unknown>;
    /** Backoff between bounded open retries (ms); defaults to a small real delay. Tests pass `0`. */
    retryDelayMs?: number;
  };
}

/**
 * Bounded open-retry budget for the opfs-repacked factory. Covers BOTH transient UnknownError-class failures AND
 * the ADR-0049 fault-matrix "VFS ownership-lock release lag → successor open retries on contention until clear,
 * bounded, then boot failure": when a leader engine is DELIBERATELY terminated (execution-limit verdict) while
 * BUSY, `worker.terminate()` cannot interrupt synchronous WASM, so the dying worker holds its EXCLUSIVE OPFS
 * sync-access handle until its in-flight op finishes and the agent tears down — the successor (respawned in the
 * same tab, immediately, since `awaitOwnershipRelease` is the documented no-op) must retry its open across that
 * lag. The budget below (linear backoff: 100·(1+…+9) ≈ 4.5 s) spans a realistic release lag; a hang longer than
 * the budget still fails closed (bounded), never a stranded half-open store.
 */
const OPFS_OPEN_ATTEMPTS = 10;
/** Default backoff between opfs open retries (ms); grows linearly per attempt (ADR-0049 ownership-release lag). */
const OPFS_OPEN_BACKOFF_MS = 100;
/** The opfs-repacked store extent size (ADR-0049 step 10a). */
const OPFS_STORE_EXTENT_SIZE = 65536;
/**
 * Default {@link CreateSyncClientOptions.readSilenceMs}. A healthy read path is never silent — the live
 * long-poll returns on every hold, `204` with `stream-up-to-date` when nothing arrived, and every
 * response fires `onSyncActivity` — so two full cycles of nothing while claiming `ready` is evidence,
 * not caution.
 */
const READ_SILENCE_MS = 45_000;
/** `status.lastError` for the read-silence watchdog: nothing failed — that is exactly the problem. */
const READ_STREAM_SILENT = "read stream silent: no server response inside the silence window while reporting ready";
/** `status.lastError` while subscribe keeps failing for a reason the subject cannot act on. */
const CONTROL_PLANE_UNREACHABLE = "control plane unreachable: subscribe is failing and retrying";
/**
 * `status.lastError` while a live read has died and its group is re-subscribing (ADR-0056 decision 7,
 * backlog 0010). Distinct from {@link READ_STREAM_SILENT}, which is the opposite evidence: nothing
 * failed, and that is the problem.
 */
const STREAM_LOST = "read stream lost; re-subscribing";
/**
 * Is this instance on an OPFS-repacked store? The store reports itself through `pg.storage` (the filesystem's
 * own description, `{ kind: "vfs", name: "opfs-repacked", persistent: true }`), so an ADOPTED instance is
 * recognised without any brand: it is the one provenance that carries the OPFS commitment machinery, which a
 * BYO idb/file/memory instance does not.
 */
function isOpfsRepackedStore(instance: PgwasmClient): boolean {
  const storage = instance.storage;
  return storage.kind === "vfs" && storage.name === OPFS_REPACKED_STORAGE_NAME;
}

/** The name the OPFS-repacked filesystem reports in `pg.storage` (`OpfsRepackedFS`'s `description`). */
const OPFS_REPACKED_STORAGE_NAME = "opfs-repacked";

/**
 * Keep the store's ownership lock until the database has closed (its build releases the OPFS handles in
 * `closeFs` on every close, a failed one included), then release it. `Symbol.asyncDispose` routes through
 * `close`, so both exits are covered; a second close is idempotent here as in pgwasm.
 */
function holdOwnershipUntilClosed(instance: PgwasmClient, release: () => void): PgwasmClient {
  // An injected test factory may return a close-less stand-in: nothing can ever close it, so the lock stays
  // held for the context's life (its owner never lets go), exactly the semantics of a live store.
  if (typeof instance.close !== "function") return instance;
  const close = instance.close.bind(instance);
  instance.close = async () => {
    try {
      await close();
    } finally {
      release();
    }
  };
  return instance;
}

/**
 * Open the opfs-repacked factory with bounded retries and a small linear backoff for transient failures,
 * then propagate the last error — a committed store's final failure is HARD, and an uncommitted candidate's
 * likewise propagates (the caller never exposes an unopened store). A typed build refusal (ADR-0063: the
 * directory or backup is another build or data format, or its marker is unreadable) is not transient, so it
 * propagates at once, never retried.
 */
async function openWithBoundedRetries<T>(open: () => Promise<T>, backoffMs: number): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= OPFS_OPEN_ATTEMPTS; attempt += 1) {
    try {
      return await open();
    } catch (error) {
      if (isStoreBuildRefusal(error)) throw error;
      lastError = error;
      if (attempt < OPFS_OPEN_ATTEMPTS && backoffMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, backoffMs * attempt));
      }
    }
  }
  throw lastError;
}

/**
 * Create the raw local pgwasm store the sync client runs on — the SAME `pgwasm.create` call
 * {@link createSyncClient} makes internally (the `live` extension, pre-warmed boot-asset
 * consumption, and the `boot pgwasm.create` rail stamp), extracted so exactly one implementation exists
 * and a host can create the store EAGERLY on an earlier screen. Hand the returned (still-pending)
 * instance to {@link CreateSyncClientOptions.precreatedPgwasm}: the client then owns schema exec, prepare
 * hooks, journal recovery, and registry reconciliation, exactly as its own `storePath` path does.
 *
 * Takes a plain store path (ADR-0036), never a storage URL — the backend is DERIVED from the engine home
 * (capability-selected opfs-repacked with IndexedDB fallback in a browser, or the filesystem on Bun/Node);
 * a scheme-bearing path throws {@link InvalidStorePathError}.
 * Also accepts the testing helper's output (`createPgwasmClient(memoryStoreForTests("x"))`) so a test can
 * mint a memory store without naming a backend.
 *
 * The instance is deliberately **schemaless** — the registry-derived local schema is role/registry
 * dependent, so it is applied post-create by `createSyncClient`. The eager create buys only the expensive
 * initdb (+ persistent-store open), which is the dominant cold-boot cost once the WASM is pre-warmed.
 *
 * `build` is the Postgres build (see {@link CreateSyncClientOptions.build}); a `createCBuild({ assets })` whose
 * warm rejects loads its own assets — never a failure.
 */
export async function createPgwasmClient(
  store: StorePathInput,
  options?: CreatePgwasmClientOptions,
): Promise<PgwasmClient> {
  // Normalise the store argument to a plain path (+ any internal memory override the testing helper carried),
  // then derive the concrete pgwasm dataDir URL (ADR-0036) — the single resolution point. A scheme-bearing/
  // empty storePath throws here, so the old dataDir-URL contract fails loudly, never silently re-interpreted.
  const normalised = normaliseStorePathInput(store);
  const storePath = normalised.storePath;
  const backendOverride = options?.backendOverride ?? normalised.backendOverride;
  // ADR-0063: with a declaration threaded in, the supplied build must be the declared one — checked before
  // anything below touches a store (the denied-home meta gate included). Absent `build` means `cBuild`.
  if (options?.declaredBuild !== undefined) {
    const suppliedBuild = (options.build ?? cBuild).identity;
    assertStoreBuild(options.declaredBuild, suppliedBuild, options.buildCheckSite ?? "createPgwasmClient");
  }
  // An eager precreate is itself a store mint, so it passes the SAME pre-mint meta gate the ordinary
  // createSyncClient path does before a denied browser home opens an IDB store: settle any durable `deleting`
  // authority, retire an unexposed `opfs-candidate`, and REFUSE an `opfs-committed` store outright ({@link
  // CommittedStoreUnreachableError}) — an eager tab-side precreate must never be the thing that mints an empty
  // sibling over the committed store, nor one exposed beneath a record still claiming a candidate.
  // Keeping this at the documented precreate factory protects callers outside defineSyncWorker; the worker
  // provision handler carries the same guard separately because it permits a caller-supplied createStore factory.
  if (options?.hasOpfsSyncAccess !== true && backendOverride !== "memory") {
    await resolveDeniedBootAuthority(storePath);
  }
  // Derive the concrete pgwasm dataDir URL (ADR-0036) — the single resolution point. Browser/worker → `idb://`,
  // Bun/Node → `file://`, the sanctioned test lane → `memory://`. A scheme-bearing/empty storePath throws here.
  // ADR-0049 step 10a: when the caller threads the placement probe's grant (`hasOpfsSyncAccess`), the browser
  // store resolves to `opfs://` and routes to the opfs-repacked factory below. Default (undefined/false) leaves
  // this call BYTE-IDENTICAL to today (`resolveStoreDataDir(storePath, backendOverride)`), so no baseline shifts.
  const dataDir = options?.hasOpfsSyncAccess
    ? resolveStoreDataDir(storePath, backendOverride, { hasIndexedDb: true, hasOpfsSyncAccess: true })
    : resolveStoreDataDir(storePath, backendOverride);
  // Stamp the store's scheme on the boot rail (never the full path — it can carry an identity-specific store
  // name): "idb:" / "file:" / "memory:".
  const dataDirScheme = dataDir.slice(0, dataDir.indexOf(":") + 1);
  // The build a client-owned store runs on: the caller's (e.g. `createCBuild({ assets })` over a warm started
  // on an earlier screen, where a rejected warm falls back to the build's own lazy asset load and never fails
  // the boot), else the shared `cBuild`.
  const build = options?.build ?? cBuild;
  // Durability (ADR-0047) is registry-declared and resolved by createSyncClient; the resolved mode is threaded
  // in via the internal `durability` carrier. Every store minting path (createSyncClient's own create, the
  // worker's default createStore factory, spare/prewarm mints) funnels through this function, so the
  // `?? "relaxed"` here is the terminal fallback when no mode was threaded (e.g. an eager caller-owned
  // precreate). Maps to pgwasm's `relaxedDurability` boolean (`"strict"` → false). On idb the per-query
  // synchronous flush dominates write latency; relaxing it schedules the flush asynchronously instead.
  const relaxedDurability = (options?.durability ?? "relaxed") !== "strict";
  // Wait for everything the build's boot would wait on (a `createCBuild({ assets })` warm still in flight)
  // BEFORE the `boot pgwasm.create` stamp starts, so the stamp measures the create alone, never an unfinished
  // warm. `prepare` never rejects: a failed warm falls back to the build's own lazy asset load.
  await build.prepare?.();

  // ADR-0049 step 10a — the `opfs://` branch. pgwasm does NOT accept `opfs://` as a dataDir; instead the
  // OPFS store factory owns the store on a dedicated OPFS directory. The factory is loaded LAZILY (a
  // dynamic `import()`) and both it and the store-directory handle are injectable (`opfsFactories`) so a Bun
  // unit test drives this branch with no real WASM/OPFS. Durability maps from the same `relaxedDurability`
  // resolution above (ADR-0047's default logic is untouched): `relaxed` → the factory's `"relaxed"`, else
  // `"strict"`. The open is retried a bounded number of times for transient failures, then propagates.
  if (dataDir.startsWith("opfs://")) {
    const opfsPgwasm = (await timeAsync(
      "boot pgwasm.create",
      async () => {
        const createOpfsStore =
          options?.opfsFactories?.createOpfsPgwasm ?? (await import("@pgxsinkit/pgwasm/opfs")).createOpfsPgwasm;
        // A create that never returns used to leave the rail at `boot pgwasm.create start` with nothing after
        // it — indistinguishable from a lost worker. These four phase lines split the create into its long
        // steps (module load, directory handle, handle acquisition, pgwasm boot), so a stall is attributable.
        syncDebug("boot pgwasm.create phase", { phase: "module-loaded" });
        const getStoreDirectoryHandle =
          options?.opfsFactories?.getStoreDirectoryHandle ??
          (() => createOpfsEffects(storePath).getStoreDirectoryHandle());
        const directory = await getStoreDirectoryHandle();
        syncDebug("boot pgwasm.create phase", { phase: "directory-ready" });
        // The store's OWNERSHIP LOCK (store-ownership-lock.ts), taken before the handles are opened and held
        // until the database has closed them: a deleter (destroy, wipe, candidate retirement) orders on it, so
        // it can never `removeEntry` under handles this context still holds. Waiting for it also orders this
        // open after a dying predecessor's release, ahead of the contention retries below.
        const releaseOwnership = await acquireStoreOwnership(storePath);
        let opened: PgwasmClient;
        try {
          opened = await openWithBoundedRetries(
            () =>
              createOpfsStore({
                build,
                directory: directory as CreateOpfsPgwasmOptions["directory"],
                durability: relaxedDurability ? "relaxed" : "strict",
                extentSize: OPFS_STORE_EXTENT_SIZE,
                // The factory's own two phases: handles acquired (`store-opened`) and pgwasm booted
                // (`pgwasm-ready`). Same rail line, so one grep shows the whole create.
                onPhase: (phase) => syncDebug("boot pgwasm.create phase", { phase }),
                // The store is engine-less by construction (only `live` is a create-time extension); the sync
                // engine attaches post-create (ADR-0032 S1). Restore rides the same `pgwasm` sub-options the
                // idb path uses; the pre-warmed boot assets ride the `build`.
                pgwasm: {
                  ...(options?.restoreFrom ? { loadDataDir: options.restoreFrom } : {}),
                  extensions: { live },
                },
              }),
            options?.opfsFactories?.retryDelayMs ?? OPFS_OPEN_BACKOFF_MS,
          );
        } catch (error) {
          releaseOwnership();
          throw error;
        }
        return holdOwnershipUntilClosed(opened, releaseOwnership);
      },
      { ...(dataDirScheme ? { dataDir: dataDirScheme } : {}), relaxedDurability },
    )) as PgwasmClient;
    // No brand is needed: the store reports itself as persistent through `pg.storage`, so the BYO
    // non-persistent guard accepts it when it is adopted as a `precreatedPgwasm` (provision-then-attach).
    return opfsPgwasm;
  }

  const pgwasm = (await timeAsync(
    "boot pgwasm.create",
    () => {
      const createOptions: PgwasmOptions<{ live: typeof live }> = {
        build,
        dataDir,
        relaxedDurability,
        // Restore (ADR-0035 decision 6): seed the brand-new store from the backup tarball. pgwasm's
        // `loadDataDir` unpacks it into the datadir being created, so the store boots ON the backup's bytes —
        // the whole synced cache, Overlay, and Mutation journal that travelled inside it. Absent on a normal
        // create (the store initdbs empty).
        ...(options?.restoreFrom ? { loadDataDir: options.restoreFrom } : {}),
        // Only pgwasm's own `live` extension is a create-time extension; the pgxsinkit sync runtime is NOT
        // (ADR-0032 S1) — `createSyncClient` starts it beside the store, never on it. So a store minted here
        // is deliberately SYNC-LESS by construction: a spare/pre-warmed store (e.g. the board's login-screen
        // mint) carries no subscription session, no shape streams, and no open stream connections until it
        // is claimed and handed to `createSyncClient`.
        extensions: {
          live,
        },
      };
      // idb/file/memory take the dataDir-string form; pgwasm's own scheme parser selects the backend.
      return createPgwasm(createOptions);
    },
    // Stamp the resolved durability mode + store scheme so every boot-rail capture shows the mode and lane the
    // store was created under (ADR-0047 diagnosability).
    { ...(dataDirScheme ? { dataDir: dataDirScheme } : {}), relaxedDurability },
    // The raw store is deliberately sync-less here (only `live` is a create-time extension); the sync runtime
    // never lands on the instance at all (ADR-0032 S1).
  )) as PgwasmClient;
  return pgwasm;
}

// ─── ADR-0049 step 11c: FRESH/RESTORE commitment boot wiring ───────────────────────────────────────────
// A virgin (or restored) opfs boot must never mint `opfs://` straight through `resolveStoreDataDir` WITHOUT
// the phase machine — no candidate record, no commitment barrier, no sentinel. That would violate invariant 3
// (an uncommitted candidate is never exposed to writes; commitment precedes exposure — D7) and invariant 12
// (record written at creation, completed before exposure). So EVERY browser opfs boot the client owns routes
// through the boot phase machine, and a fresh/restore candidate is committed by the shared barrier BEFORE
// exposure (an already-committed store resolves `open-committed` with no re-commit; a `false` grant
// short-circuits to idb).

/**
 * @internal Injectable seams for the FRESH/RESTORE commitment boot wiring (step 11c). Real defaults in
 * production (`globalThis.indexedDB` / `navigator.storage`); unit tests inject fakes so the phase machine and
 * the commitment barrier are exercised without real IndexedDB / OPFS / WASM: the IO surfaces are faked, while
 * the barrier runs over the REAL `resolveStoreBoot` / `createOpfsEffects` / `writeStoreMetaRecord` so the
 * record-before-directory ordering and the sentinel/phase writes are real.
 */
export interface FreshCommitmentSeams {
  /** The boot classifier + executor (`store-boot.ts`); its verdict decides whether a candidate needs the barrier. */
  resolveStoreBoot?: (storePath: string) => Promise<StoreBootResolution>;
  /** Diagnostics sink; defaults to the boot debug rail. */
  log?: (message: string, data?: Record<string, unknown>) => void;
  /** The store-meta IndexedDB seam (defaults to `globalThis.indexedDB`). */
  meta?: StoreMetaDeps;
  /** The OPFS root seam (defaults to `navigator.storage.getDirectory`). */
  opfs?: OpfsEffectsDeps;
  /** The recordless non-creating idb existence check (defaults to store-meta's `idbStoreExists`). */
  idbExists?: (storePath: string) => Promise<boolean>;
}

/** The PRE-MINT outcome of {@link resolveFreshBoot}: the resolved backend and whether the milestone owes a barrier. */
export interface FreshBootResolution {
  /** Whether the client-owned mint should open the OPFS backend (a classification landing on idb flips this false). */
  bootHasOpfs: boolean;
  /** The resolved backend, for diagnostics (ADR-0049). */
  storageBackend: ResolvedStorageBackend;
  /** The executed boot verdict (absent on the short-circuited non-opfs path). */
  verdict?: StoreBootVerdict;
  /**
   * Whether an UNCOMMITTED opfs candidate was stood up that the shared commitment barrier must promote at the
   * local-init milestone ({@link runFreshCommitmentBarrier}) BEFORE exposure. True only for the two fresh
   * candidate verdicts (`virgin-create` / `delete-candidate-and-rebuild`) landing on `opfs-repacked`; a
   * committed store (`open-committed` / `repair-record-then-open-committed`) is already committed (no re-run).
   */
  needsCommitmentBarrier: boolean;
}

/**
 * Map a resolved pgwasm dataDir URL to the ADR-0049 decision 12 `storageBackend` diagnostic — the inverse of
 * {@link resolveStoreDataDir}'s scheme selection (`opfs://` → opfs-repacked, `idb://` → idbfs, `file://` →
 * filesystem, `memory://` → memory). Used to stamp the BootReport at the single client-owned mint seam. Returns
 * `undefined` for an unrecognised scheme (a BYO instance whose dataDir the toolkit never minted — e.g. an
 * opfs-repacked wrapper that does not self-report an `opfs://` dataDir), so the field is then honestly omitted.
 */
function storageBackendFromDataDir(dataDir: string | undefined): NonNullable<BootReport["storageBackend"]> | undefined {
  if (dataDir == null) return undefined;
  if (dataDir.startsWith("opfs://")) return "opfs-repacked";
  if (dataDir.startsWith("idb://")) return "idbfs";
  if (dataDir.startsWith("file://")) return "filesystem";
  if (dataDir.startsWith("memory://")) return "memory";
  return undefined;
}

/**
 * Map an instance's own `pg.storage` to the ADR-0049 decision 12 `storageBackend` diagnostic, for a BYO or adopted
 * store the toolkit did not mint here. Returns `undefined` for a filesystem it does not recognise, so the field is
 * then honestly omitted.
 */
function storageBackendFromStorage(
  storage: PgwasmClient["storage"],
): NonNullable<BootReport["storageBackend"]> | undefined {
  switch (storage.kind) {
    case "memory":
      return "memory";
    case "idb":
      return "idbfs";
    case "file":
      return "filesystem";
    case "vfs":
      return storage.name === OPFS_REPACKED_STORAGE_NAME ? "opfs-repacked" : undefined;
  }
}

/** Does a boot verdict stand up an UNCOMMITTED opfs candidate the commitment barrier must promote (invariant 3)? */
function verdictNeedsCommitmentBarrier(
  verdict: StoreBootVerdict | undefined,
  storageBackend: ResolvedStorageBackend,
): boolean {
  if (storageBackend !== "opfs-repacked") return false;
  return verdict?.action === "virgin-create" || verdict?.action === "delete-candidate-and-rebuild";
}

/**
 * @internal ADR-0049 step 11c — Phase 1 (PRE-MINT). Route a client-owned OPFS-home boot through the boot phase
 * machine ({@link resolveStoreBoot}) so: a virgin/restore boot stands up an UNCOMMITTED opfs candidate (record
 * BEFORE directory, invariant 12); a committed store resolves `open-committed` (no barrier re-run); an EXISTING
 * recordless idb store downgrades to idb (invariant 14 — never a fresh opfs mint over an existing idb store's
 * data; the backend is fixed at first mint); and an interrupted destruction/candidate is recovered by the
 * classifier itself. Returns whether the mint opens opfs and whether the local-init milestone must run the
 * commitment barrier. A `false` `hasOpfsSyncAccess` SHORT-CIRCUITS — an idbfs/file home opens directly, without
 * the opfs commitment phase machine.
 */
export async function resolveFreshBoot(
  storePath: string,
  hasOpfsSyncAccess: boolean,
  backendOverride: "memory" | undefined,
  seams?: FreshCommitmentSeams,
): Promise<FreshBootResolution> {
  // The injected IO seams, in the shape both arms below take them (unit tests fake the whole browser surface;
  // production passes none and every default reads the real globals).
  const bootDeps: NonNullable<ResolveStoreBootOptions["deps"]> = {
    ...(seams?.meta ? { meta: seams.meta } : {}),
    ...(seams?.opfs ? { opfs: seams.opfs } : {}),
    ...(seams?.idbExists ? { idbExists: seams.idbExists } : {}),
  };
  // Guard: only the browser opfs engine home routes through the phase machine. No grant (or the memory test
  // lane, which has no meta machinery) → the idb/file/memory path is untouched except for the denied boot's
  // PRE-MINT meta gate: it must finish an already-authorized `deleting` handoff, RETIRE an unexposed
  // `opfs-candidate` (nothing is exposed beneath a record still claiming one), and it REFUSES an
  // `opfs-committed` store ({@link CommittedStoreUnreachableError} — this home cannot open the committed
  // store, and the idb store at the same path would be an empty sibling). The memory test lane short-circuits
  // BEFORE the gate: it has no meta record to honour at all.
  if (!hasOpfsSyncAccess || backendOverride === "memory") {
    if (!hasOpfsSyncAccess && backendOverride !== "memory") await resolveDeniedBootAuthority(storePath, bootDeps);
    return {
      bootHasOpfs: false,
      storageBackend: backendOverride === "memory" ? "memory" : "idbfs",
      needsCommitmentBarrier: false,
    };
  }
  const runResolve =
    seams?.resolveStoreBoot ??
    ((sp: string) =>
      resolveStoreBoot(sp, {
        hasOpfsSyncAccess: true,
        ...(seams?.meta || seams?.opfs || seams?.idbExists ? { deps: bootDeps } : {}),
      }));
  const resolution = await runResolve(storePath);
  const bootHasOpfs = resolution.storageBackend === "opfs-repacked";
  const needsCommitmentBarrier = verdictNeedsCommitmentBarrier(resolution.verdict, resolution.storageBackend);
  (seams?.log ?? ((message, data) => syncDebug(message, data)))("boot fresh commitment resolved the boot backend", {
    action: resolution.verdict?.action,
    storageBackend: resolution.storageBackend,
    needsCommitmentBarrier,
  });
  return {
    bootHasOpfs,
    storageBackend: resolution.storageBackend,
    ...(resolution.verdict ? { verdict: resolution.verdict } : {}),
    needsCommitmentBarrier,
  };
}

/**
 * @internal ADR-0049 step 11c — Phase 2 (LOCAL-INIT MILESTONE, PRE-EXPOSE). Run the shared commitment barrier
 * ({@link runCommitmentBarrier}: `strictSync()` returns with VFS health good → publish the sentinel →
 * `opfs-committed` phase) over the live engine's `strictSync()`. The caller invokes this ONLY after the
 * FRESH/RESTORE provenance gate has passed (successful local initialization/recovery — the local-read core is
 * proven; D7 requires NO server for fresh/restore) and BEFORE exposure. A throw PROPAGATES out of the boot: the
 * barrier is all-or-nothing, so nothing is published, the `opfs-candidate` record survives, and the next boot's
 * classifier tears the candidate down and rebuilds (`delete-candidate-and-rebuild`) — nothing was ever exposed,
 * nothing strands (invariant 3). Real effects run over `createOpfsEffects` + `writeStoreMetaRecord`, injectable
 * for unit tests via {@link FreshCommitmentSeams}.
 */
/**
 * Resolve the live engine's strict sync (`strictSync(pg)` from `@pgxsinkit/pgwasm/opfs`) for the commitment
 * barrier. The barrier requires it (data-before-authority, invariant 3); a store that is not on the OPFS-repacked
 * filesystem has none, which is a boot invariant violation. `/opfs` is imported lazily, as the factory is.
 */
function resolveEngineStrictSync(pgwasm: PgwasmClient): () => Promise<void> {
  if (!isOpfsRepackedStore(pgwasm)) {
    throw new Error(
      "[pgxsinkit] fresh commitment: the store is not on the OPFS-repacked filesystem, so it has no strict " +
        "sync — the commitment barrier requires an OPFS-repacked engine (data-before-authority, invariant 3).",
    );
  }
  return async () => (await import("@pgxsinkit/pgwasm/opfs")).strictSync(pgwasm);
}

export async function runFreshCommitmentBarrier(
  storePath: string,
  strictSyncReturns: () => Promise<void>,
  seams?: FreshCommitmentSeams,
): Promise<void> {
  const opfs = createOpfsEffects(storePath, seams?.opfs);
  await runCommitmentBarrier({
    strictSyncReturns,
    publishSentinel: () => opfs.publishSentinel(),
    setPhase: (phase) => writeStoreMetaRecord(storePath, { phase, updatedAt: Date.now() }, seams?.meta),
  });
  (seams?.log ?? ((message, data) => syncDebug(message, data)))(
    "boot fresh commitment barrier committed the opfs store",
    {
      storePath,
    },
  );
}

/**
 * @internal The ADOPTED-boot commitment gate. A boot that ADOPTS an instance (`pgwasmInstance` /
 * `precreatedPgwasm` — the provision→adopt accelerator, ADR-0032 decision 5) never enters `openOwnedStore`, so
 * {@link resolveFreshBoot} never runs and nothing flags the barrier. Left alone, an adopted OPFS store therefore
 * stays UNCOMMITTED for its whole life: no sentinel, and a record still at `opfs-candidate` (or absent, when the
 * adopted instance was built outside the mint seam — a BYO `pgwasmInstance`). That state is INDISTINGUISHABLE
 * from a torn candidate, so the next client-owned boot classifies `delete-candidate-and-rebuild` and DESTROYS a
 * populated store — offline, with nothing to rebuild from. An adopted opfs boot therefore owes the SAME barrier
 * ({@link runFreshCommitmentBarrier}) a fresh one does, pre-expose (invariant 3).
 *
 * Exactly two states are this gate's to own: RECORDLESS and `opfs-candidate`. `opfs-committed` needs nothing
 * (the warm-reopen accelerator), and every other phase belongs to another authority — `deleting` to the
 * deletion authority, `idb-authoritative` to the idb lane — which an adopted-boot barrier must not fight. A
 * scope with no meta store has nowhere to record commitment, so it declines. An UNREADABLE record PROPAGATES:
 * a failed meta read is an error, never "no record" (invariant 12).
 */
export async function resolveAdoptedCommitmentBarrier(
  storePath: string,
  seams?: FreshCommitmentSeams,
): Promise<boolean> {
  const metaResult = await readStoreMetaRecord(storePath, seams?.meta);
  const metaUnavailable = metaResult === META_STORE_UNAVAILABLE;
  const record = metaUnavailable ? undefined : metaResult;
  const needsCommitmentBarrier = !metaUnavailable && (record === undefined || record.phase === "opfs-candidate");
  (seams?.log ?? ((message, data) => syncDebug(message, data)))("boot adopted store commitment resolved", {
    storePath,
    phase: record?.phase ?? null,
    ...(metaUnavailable ? { metaStoreUnavailable: true } : {}),
    needsCommitmentBarrier,
  });
  return needsCommitmentBarrier;
}

/**
 * Format an opfs open failure into the VERBATIM `Name: message` the `storageFallbackReason` diagnostic carries
 * (ADR-0049 decision 12). A non-Error throw is stringified.
 */
function formatOpenFailureReason(error: unknown): string {
  if (error instanceof Error) return `${error.name || "Error"}: ${error.message}`;
  return String(error);
}

/**
 * @internal ADR-0049 D6 — the VIRGIN-UNCREATABLE session idbfs fallback (plan step 13 gap; plan fault row "opfs
 * uncreatable, virgin → Session idbfs fallback after bounded retries, record written"). The COUNTERPART to
 * {@link runFreshCommitmentBarrier}: instead of committing a candidate that opened, this handles a candidate
 * that could NOT open. When the client-owned opfs mint exhausts {@link openWithBoundedRetries} on a
 * VIRGIN/candidate boot, tear the never-committed candidate down and re-mint on idbfs FOR THIS SESSION. Returns
 * the verbatim open-failure reason (`Name: message`) the caller stamps via the step-13 `storageFallbackReason`
 * seam.
 *
 * APPLIES ONLY to the positive-absence virgin/candidate path. {@link createSyncClient} gates this on
 * `commitmentBarrierPending` (= {@link FreshBootResolution.needsCommitmentBarrier}), which is true ONLY for
 * `virgin-create` / `delete-candidate-and-rebuild` landing on opfs — a boot that published NO sentinel and holds
 * an unexposed candidate. A COMMITTED store (record `opfs-committed`, or a present sentinel reading committed →
 * `open-committed` / `repair-record-then-open-committed`) owes NO barrier, so the gate is false and its open
 * failure PROPAGATES HARD (CONTEXT § "Commitment marker": "once committed, any opfs boot failure is a hard
 * failure"; accepted-risk register). This function is therefore never reached for a committed store.
 *
 * Teardown: delete-if-present the sentinel (a stale sentinel is impossible before the barrier, but symmetric
 * with `delete-candidate-and-rebuild`) AND the candidate directory, then set the meta record to
 * `idb-authoritative` — NOT delete it.
 *
 * STICKINESS (reconciling the plan's D6 "non-sticky, opfs retried next boot" verdict with the LATER phase
 * machine): the record is the first-use authority, and an idb fallback store IS a recorded idb store (boot
 * classification 6's caution / invariant 14 — the same as the no-handle virgin path, which already records
 * `idb-authoritative`). So the next boot classifies `boot-idb-authoritative` (classification 4) and boots idb;
 * it does NOT loop through virgin re-creation each boot, and it never re-probes destructively — a store's
 * storage backend is fixed at first mint, and the only route to a different one is a deliberate
 * `destroyStoreArtifacts()` / `client.destroy()` followed by a fresh boot on a fresh path. This keeps the fault
 * row true ("record written") and the fault-row semantics honest for the composition actually shipped.
 */
export async function fallbackVirginCandidateToIdb(
  storePath: string,
  openError: unknown,
  seams?: FreshCommitmentSeams,
): Promise<string> {
  const opfs = createOpfsEffects(storePath, seams?.opfs);
  await opfs.deleteSentinel();
  await opfs.deleteStoreDirectory();
  await writeStoreMetaRecord(storePath, { phase: "idb-authoritative", updatedAt: Date.now() }, seams?.meta);
  const reason = formatOpenFailureReason(openError);
  (seams?.log ?? ((message, data) => syncDebug(message, data)))(
    "boot fresh commitment: opfs candidate uncreatable after bounded retries — session idbfs fallback",
    { storePath, reason },
  );
  return reason;
}

export interface CreateSyncClientOptions<TRegistry extends SyncTableRegistry> {
  registry: TRegistry;
  /**
   * The pgxsinkit control plane: where a client subscribes, re-mints its stream token, and reads the
   * engine convergence barrier (ADR-0055). Required, with {@link streamBaseUrl}.
   *
   * The client does not CONSTRUCT stream URLs, it **asks** and is told. Which shapes a subject may
   * read — and, on the shared tier, which scopes each expands to — is not something the client can
   * express at all, which is what removes shape selection from the wire.
   */
  controlPlaneUrl: string;
  /**
   * The edge that serves durable-streams reads. Granted stream paths are appended to it.
   *
   * Separate from {@link controlPlaneUrl} because they are different deployments: the control plane
   * is a small authenticated origin, and this is the CDN-frontable read surface the shared tier
   * exists to make cacheable.
   */
  streamBaseUrl: string;
  batchWriteUrl: string;
  /** Cover newly authored mutations with durable server receipts v1. Requires receipt-enabled write routes. */
  mutationReceipts?: "v1";
  getAuthToken?: () => Promise<string | undefined>;
  /**
   * Static headers added to **every** read-shape and write request, alongside the per-request
   * `Authorization` (which always wins). The toolkit is agnostic about deployment-gateway
   * credentials, so this is the seam for them — e.g. a Supabase Cloud `apikey` header the platform
   * function gateway expects. Sent even when no `getAuthToken` is supplied.
   */
  requestHeaders?: Record<string, string>;
  /**
   * Extra static headers sent on the **write** path only (the mutation-flush POST), merged over
   * {@link requestHeaders} (`{...requestHeaders, ...writeRequestHeaders}`). Control-plane and stream
   * requests never see these. The seam exists because the two ingress points have opposite geometry:
   * the write function is DB-bound, so pinning it to the database's region (e.g. an `x-region` header)
   * keeps its chatty function→DB protocol on a ~1ms loop; the read path terminates on the stream edge
   * in front of durable-streams, so pinning reads to the database's region rather than the caller's
   * pays an intercontinental round trip on every catch-up hop and every long-poll cycle. Put
   * region/DB-affinity headers here; keep gateway credentials the reads also need (e.g. `apikey`) in
   * the shared {@link requestHeaders}.
   */
  writeRequestHeaders?: Record<string, string>;
  syncEnabled?: boolean;
  /**
   * The read-silence window (ms) after which a runtime claiming `ready` drops to `degraded` (reason
   * "stream"). A pulled cable HANGS the live long-poll — nothing fails, nothing delivers — so without this
   * a session that once reached `ready` would report "up to date" for as long as the outage lasts. A
   * healthy stream is never silent: durable-streams answers every long-poll hold that times out with a
   * bare up-to-date response, so the default of 45s spans several cycles. Self-recovering: the next delivered batch
   * returns `ready`. Status honesty only — nothing is retired or torn down.
   */
  readSilenceMs?: number;
  /**
   * The local store's name (ADR-0036) — a PLAIN path/name, never a pgwasm storage URL. The storage backend
   * is DERIVED from the engine home (capability-selected opfs-repacked with IndexedDB fallback in a browser,
   * or the filesystem on Bun/Node); a
   * scheme-bearing string (anything containing `://`) is rejected with {@link InvalidStorePathError}
   * at boot. Defaults to a built-in overlay store name when omitted. A memory-backed store is not a product
   * configuration — for the test/ephemeral lane, spread `memoryStoreForTests(...)` from
   * `@pgxsinkit/client/testing` instead of naming one here.
   */
  storePath?: string;
  /**
   * @internal Toolkit-internal WIRE-declaration carrier (ADR-0050), NOT a public per-boot knob. The worker
   * host threads the store's BOUND storage declaration (registry static + the first payload's wire
   * declaration + defaults) in here, and this boot's single storage resolution point folds it with the
   * registry's own static declaration — an explicit disagreement is a typed
   * `StorageDeclarationRefusedError` (the worker handlers refuse conflicts before this ever throws).
   * In-process consumers never set it: their registry IS the declaration.
   */
  storage?: SyncStorageDeclaration;
  /**
   * ADR-0049 D1: the placement probe's OPFS-sync-access grant, threaded from the SharedWorker's engine home
   * (`defineSyncWorker`'s SW-direct bootstrap) into this boot so the client-owned create opens the OPFS-repacked
   * backend. Absent/false is the honest IDBFS home — the declared `backend: "idbfs"` mode or a capability-absence
   * fallback (a main thread can never hold handles either). Forwarded verbatim to {@link createPgwasmClient}, which
   * resolves the actual dataDir from it.
   */
  hasOpfsSyncAccess?: boolean;
  /**
   * The Postgres build a client-owned store runs on; defaults to `cBuild`. To hide the ~2.5s cold
   * `boot pgwasm.create` cost — dominated by the WASM fetch+compile — behind user think-time, pass
   * `createCBuild({ assets })` from `@pgxsinkit/pgwasm-c`, where `assets` is a `Promise<CBuildAssets>` the host
   * started fetching/compiling on an earlier screen (e.g. the login/identity picker): by the time a store is
   * opened the assets are resolved and the build skips its own lazy asset load. Ignored when
   * {@link pgwasmInstance} is supplied (the caller owns that instance's boot). A rejected/failed warm never
   * fails the boot — the build falls back to loading its own assets, so the warm is a pure best-effort
   * accelerator. The boot waits for the build's `prepare()` (the warm) before its `boot pgwasm.create` stamp,
   * so `pgwasmCreateMs` measures the create alone.
   *
   * The build must be the registry's declared `storage.build` (default `"c"`, ADR-0063): a mismatch throws
   * `StorageBuildMismatchError` before any store is touched. An adopted {@link pgwasmInstance} /
   * {@link precreatedPgwasm} is checked the same way, against its own `pg.build`.
   */
  build?: PostgresBuild;
  resetSubscriptionKeys?: string[];
  prepareLocalDbBeforeSchema?: (pgwasm: PgwasmClient) => Promise<void>;
  prepareLocalDbAfterSchema?: (pgwasm: PgwasmClient) => Promise<void>;
  onStatusChange?: (status: SyncRuntimeStatus) => void;
  onTableInitialSync?: (tableKey: string) => void;
  /**
   * A fully-provisioned pgwasm instance the CALLER owns end-to-end. The client runs NONE of its
   * post-create boot steps against it — no schema exec, prepare hooks, or registry reconciliation
   * (journal recovery still runs, as it does on every path). Use it only when the caller has already
   * applied the registry schema itself. Contrast the three store-provenance seams:
   * - {@link storePath} (default) — the client creates the store AND runs every post-create step.
   * - {@link precreatedPgwasm} — the caller creates the raw store (via {@link createPgwasmClient}), but
   *   the client still runs every post-create step (schema, prepare hooks, and reconciliation), exactly as
   *   `storePath` does.
   * - `pgwasmInstance` — the caller creates AND provisions the store; the client runs none of them.
   *
   * A caller-owned instance is REFUSED with {@link NonPersistentStoreError} if it is provably
   * non-persistent (a `new pgwasm()` default, or an in-memory store) — pgxsinkit's durability semantics
   * assume a persisted store (ADR-0036). Acknowledge a deliberate test store by spreading
   * `testStoreAcknowledgment()` from `@pgxsinkit/client/testing`.
   *
   * Mutually exclusive with {@link precreatedPgwasm} (supplying both throws).
   */
  pgwasmInstance?: PgwasmClient;
  /**
   * A raw pgwasm instance the caller created EAGERLY (via {@link createPgwasmClient}) — typically on an
   * earlier screen, to hide the ~1.9s cold `initdb`/IDBFS open behind user think-time — but for which the
   * client still owns EVERYTHING else: schema exec, prepare hooks, journal recovery, and registry
   * reconciliation all run exactly as on the {@link storePath} path. This is the difference from
   * {@link pgwasmInstance} (which skips schema, prepare hooks, and reconciliation because the caller owns
   * them); see that
   * option's JSDoc for the three-way distinction.
   *
   * The promise form lets the still-pending eager create be handed straight in. Precedence/validation:
   * - Supplying both this and {@link pgwasmInstance} throws — they claim different ownership.
   * - {@link storePath} is used ONLY as the fallback store name if this promise REJECTS: a failed eager
   *   create is caught, logged on the boot rail, and the normal `storePath` create path runs instead (also
   *   consuming {@link build} if provided). The pattern is a pure accelerator, never a boot
   *   dependency.
   * - A successfully-adopted instance is subject to the same {@link NonPersistentStoreError} refusal as
   *   {@link pgwasmInstance} (checked after resolution, so the refusal propagates rather than being
   *   swallowed by the reject-fallback).
   */
  precreatedPgwasm?: Promise<PgwasmClient>;
  /**
   * Restore the store from a **store backup** (ADR-0035 decision 6) — a `File`/`Blob` tarball as produced by
   * {@link SyncClient.exportStore}. The client creates its store with the backup handed to pgwasm's
   * `loadDataDir`, so it boots ON the backup's datadir (synced cache + Overlay + Mutation journal, all the
   * bytes that travelled inside it). Three restore-only rules apply, none of them optional:
   *
   * - **Fresh target only.** Refused with {@link RestoreTargetExistsError} if a store already exists at the
   *   resolved {@link storePath} — restore never overlays a live store (that would corrupt the datadir); the
   *   remedy is a deliberate {@link SyncClient.destroy} of the existing store first.
   * - **Comes online iff the recovered journal is clean (ADR-0046).** If journal recovery found NOTHING to
   *   quarantine — an empty recovered journal, the guaranteed-clean server-built bootstrap-artifact case — the
   *   restore boots ONLINE, honouring {@link syncEnabled}/{@link autoSync} exactly as a normal boot (streams,
   *   flush, convergence). If recovered mutations were quarantined, the boot stays OFFLINE (no shape streams,
   *   no read fetch, no flush): the app inspects {@link SyncClient.diagnostics}, releases/discards the
   *   quarantined rows, then a subsequent NORMAL boot of the (now-persisted) store brings sync online.
   *   `loadDataDir` happens exactly once, on this restore boot. An explicit `syncEnabled: false` keeps it offline.
   * - **Journal quarantined.** Every non-terminal recovered row (`pending`/`sending`/`failed`) is moved to
   *   `quarantined` — every recovered intent requires review, including receipt-covered intents. Eligible
   *   covered standalone writes can use `retryQuarantinedMutation`; legacy creates require an explicit
   *   idempotent-create policy. Other rows can be discarded and re-authored after review. When this pass
   *   quarantines nothing, the restore comes online (above).
   *
   * Mutually exclusive with {@link pgwasmInstance} AND {@link precreatedPgwasm} — restore owns the store's
   * creation (`loadDataDir` is a create-time seed), so a caller-supplied instance conflicts (supplying either
   * with `restoreFrom` throws).
   */
  restoreFrom?: File | Blob;
  /**
   * PROVABLY-fresh store hint (ADR-0032 S4 / backlog-0003): the caller guarantees this store is brand-new
   * and schemaless — no prior schema, no synced rows, no persisted subscription state. When set (and sync
   * is enabled, and the client owns schema exec — i.e. not the {@link pgwasmInstance} path), the shape
   * catch-up is started BEFORE the local boot phases (schema exec, journal recovery, and registry
   * reconciliation) and buffered in memory, with commits gated until those phases finish — so the network
   * catch-up overlaps them instead of running strictly after. On a far-from-database caller this collapses
   * boot from `local-phases + catch-up` toward `max(local-phases, catch-up)`.
   *
   * MUST be set only when freshness is proven, never derived by probing — a claimed schemaless spare (the
   * board's claim path knows: a claimed spare is always fresh; a mapped/returning store never is). A wrong
   * `true` on a warm store would start the streams from offset 0 and skip the subscription-state read,
   * re-snapshotting instead of resuming. Absent/false → the exact sequential path (the default, correct for
   * every warm store).
   */
  freshStore?: boolean;
  /**
   * Hard cap on send attempts before a still-failing mutation is quarantined
   * (ADR-0005 congestion policy). Defaults to the library's built-in cap.
   */
  maxMutationAttempts?: number;
  /** Explicitly authorize retry for standalone creates whose server operation is idempotent by entity and payload. */
  allowQuarantinedMutationRetry?: QuarantinedMutationRetryPolicy<SyncTableName<TRegistry>>;
  /**
   * Invoked when mutations are quarantined (permanently rejected by the server, terminal). The library
   * surfaces them here rather than silently dropping or retry-looping (ADR-0006). Surface, then either
   * re-author + resubmit or roll back via {@link SyncClient.discardQuarantined} — which clears the kept
   * overlay + quarantined journal rows so the entity accepts new mutations again.
   */
  onQuarantine?: (quarantined: MutationDetail[]) => void | Promise<void>;
  /**
   * Invoked when mutations are `conflicted` — a stale write the server declined under the
   * `reject-if-stale` Conflict policy (ADR-0015). The optimistic Overlay is kept, so the app shows a
   * resolution/diff UI and resolves each as a new write (`mutate.update`) or `discardConflict`s it.
   */
  onConflict?: (conflicted: MutationDetail[]) => void | Promise<void>;
  /**
   * Invoked when a pessimistic write-unit is `rejected` (ADR-0022) — a business decline from the
   * authoritative endpoint (capacity/quota/uniqueness). The inverse of `onConflict`: the optimistic Overlay
   * was auto-discarded for the whole unit, so the app surfaces the typed reason rather than a resolve UI.
   */
  onReject?: (rejected: MutationDetail[]) => void | Promise<void>;
  /**
   * Invoked when a supported store's registry fingerprint changes. `rebuilt` means the clean read cache was
   * rebuilt at the new shape; `deferred` means local mutations are still owed and must drain first.
   */
  onSchemaChange?: (event: LocalStoreVersionEvent) => void | Promise<void>;
  /**
   * Ask a blocked upgrade to return a full local store backup in
   * {@link LocalStoreUpgradeRequiredError.detail}. Intended for an explicit recovery action on the
   * same store. This retry does not attempt to deliver blocked mutations.
   */
  backupOnSchemaUpgradeRequired?: boolean;
  /**
   * Opt-in convergence driver (ADR-0005). Supply a {@link ConvergenceTrigger} (e.g.
   * `createBrowserConvergenceTrigger()`) and the client drives `flush`/`reconcile`/`retryFailed`
   * on the trigger's schedule, started once sync is ready and stopped on `stop()`/`destroy()`.
   * Omit it for fully-manual convergence (the mechanism primitives stay public either way).
   */
  autoSync?: ConvergenceTrigger;
  /** Invoked after each automatic convergence pass with its error, or `null` on success (only when `autoSync` is set). */
  onConvergencePass?: (error: unknown) => void;
  /**
   * The **Event lane**'s ingestion endpoint (ADR-0053 decision 3) — `"/api/events"`, or an absolute
   * deployment URL ending in it, under the same hard-required-path rule as {@link batchWriteUrl}. Omit it and
   * the client DERIVES it from `batchWriteUrl` (`…/api/mutations` → `…/api/events`), which is correct for the
   * ordinary deployment where one `createSyncServer` mounts both; set it explicitly when the two endpoints
   * are not siblings.
   */
  batchEventUrl?: string;
  /**
   * The Event lane's client-level flush policy (ADR-0053): batch caps, the fallback interval, backoff
   * tuning, the acked ledger's retention (ADR-0060), and per-Event-stream overrides. NEVER on the registry —
   * the registry is the contract, cadence is deployment tuning, and a batch-size tweak must not surface as a
   * registry diff. Client batching is additionally clamped by the contracts-level request-shape limits the
   * server enforces independently.
   */
  events?: EventLaneOptions;
  /**
   * Invoked when a read-path sync commit fails after exhausting its retries (ADR-0009 decision 5).
   * The runtime enters the `degraded` phase and holds the read cache at the last applied commit
   * instead of silently diverging from the server; recovery is a later commit or a restart/refetch.
   */
  onSyncError?: (error: Error) => void;
  /**
   * Boot observability (ADR-0034): invoked exactly once, at boot completion, with the finalized
   * {@link BootReport}. The push counterpart of {@link SyncClient.bootReport} (the pull) for consumers that
   * want the numbers without polling — dashboards, CI budget gates. Never fired before initial sync; a
   * `stop()`/`destroy()` before then means it never fires.
   */
  onBootReport?: (report: BootReport) => void;
  /**
   * @internal Boot mode stamped into the {@link BootReport} (ADR-0034). `defineSyncWorker` sets `"worker"`;
   * absent → `"in-process"`. Not a behavior knob — it only labels the report.
   */
  bootMode?: BootReport["mode"];
  /**
   * @internal Engine home stamped into the {@link BootReport} (ADR-0049 decision 12). Threaded by
   * `defineSyncWorker` from the SharedWorker placement decision — `"shared-worker"` (SW-direct) or
   * `"elected-worker"`. Absent only for a plain non-worker scope that cannot derive a browser engine home; the
   * in-process client stamps `"in-process"` itself. Report-label only.
   */
  engineHome?: BootReport["engineHome"];
  /**
   * @internal Capability-absence fallback reason stamped into the {@link BootReport} (ADR-0049 D1/D12). Threaded
   * by `defineSyncWorker` when the placement bootstrap opened the in-SharedWorker IDBFS engine because OPFS was
   * CAPABLE but no home could hold sync-access handles (every probe denied / the OPFS API absent). Unlike the
   * client's own internal fallback reasons (recordless-idb, opfs-uncreatable — set only under a granted probe),
   * this externally-supplied reason is stamped verbatim on an idbfs boot. Absent on a granted opfs boot and on the
   * declared `backend: "idbfs"` mode (that is the data contract, not a fallback). Report-label only.
   */
  storageFallbackReason?: string;
  /**
   * @internal Provision timing for a boot that ADOPTS a pre-provisioned store (ADR-0034). When the store was
   * minted ahead of boot (a spare's off-thread initdb), the provisioner stamps its create cost and ready
   * time here; the boot reports them as {@link BootReport.provision} and sets `phases.pgwasmCreateMs = null`.
   * A promise because the stamp settles with the spare's `create`. Only honoured on the {@link precreatedPgwasm}
   * adoption path (ignored on a fallback create). `provisionReadyAt` must share this process's monotonic clock.
   */
  provisionStamp?: Promise<{ initdbMs: number; provisionReadyAt: number }>;
  /**
   * Bounded zero-subscriber keep-alive for the live-query manager (ADR-0040 decision 4) — same block as
   * {@link DefineSyncWorkerOptions.liveQueries}. Takes effect in BOTH client forms: the in-process client
   * now owns its own manager (decision 6), so this policy governs its live-query dedup and retention just as
   * it does the worker's. Defaults: `defaultKeepAliveMs` 0 (tear a query down the instant its last consumer
   * leaves), `maxRetainedQueries` 16, `maxRetainedRows` 50_000.
   */
  liveQueries?: {
    defaultKeepAliveMs?: number;
    maxRetainedQueries?: number;
    maxRetainedRows?: number;
  };
}

export interface SyncClientTableHandle<TRegistry extends SyncTableRegistry, TKey extends SyncTableName<TRegistry>> {
  key: TKey;
  mode: TRegistry[TKey]["mode"];
  create: (input: SyncTableCreateInput<TRegistry, TKey>) => Promise<void>;
  update: (entityKey: Record<string, string>, patch: SyncTableUpdateInput<TRegistry, TKey>) => Promise<void>;
  delete: (entityKey: Record<string, string>) => Promise<void>;
}

/**
 * A table handle inside a {@link SyncClient.transaction} block (ADR-0022 §2). It *collects* mutations into
 * the open write-unit rather than enqueuing each immediately; the whole set is enqueued atomically when the
 * block's callback returns. The calls are synchronous (collection only) — no per-call await needed.
 */
export interface SyncTransactionTableHandle<
  TRegistry extends SyncTableRegistry,
  TKey extends SyncTableName<TRegistry>,
> {
  create: (input: SyncTableCreateInput<TRegistry, TKey>) => void;
  update: (entityKey: Record<string, string>, patch: SyncTableUpdateInput<TRegistry, TKey>) => void;
  delete: (entityKey: Record<string, string>) => void;
  /**
   * An **update-by-key with no local base row** (ADR-0022 addendum). Ordinary `update` requires the entity
   * to be present in the actor's local read model (it seeds the optimistic overlay and captures the base
   * server version); `updateBlind` skips that presence check and writes NO overlay — nothing appears in the
   * read model. Use it when the write target is deliberately EXCLUDED from your read shape (a write-only
   * flow, or an anonymity-scoped moderation write whose row streams only to a different projection), so there
   * is no local row to update and nothing to show optimistically.
   *
   * **Pessimistic-only.** The /unit expander is authoritative for the outcome, so a blind write is meaningful
   * only inside a `transaction({ mode: "pessimistic" })` block (or over a statically-pessimistic table). An
   * optimistic-routed blind write has nothing to converge and THROWS at enqueue.
   *
   * The acked journal row **retires without a synced echo** (no visible row ever converges for it), so it does
   * not linger — unlike the seed-a-phantom-row workaround this replaces, whose acked row + overlay lingered
   * forever behind the echo barrier. A `conflicted` blind write stays dischargeable via `discardConflict`; a
   * `rejected` one is surfaced via `onReject`, both with no overlay to clean up.
   */
  updateBlind: (entityKey: Record<string, string>, patch: SyncTableUpdateInput<TRegistry, TKey>) => void;
}

/** The handle passed to a {@link SyncClient.transaction} callback: collecting table handles for the unit. */
export interface SyncTransaction<TRegistry extends SyncTableRegistry> {
  tables: { [TKey in SyncTableName<TRegistry>]: SyncTransactionTableHandle<TRegistry, TKey> };
}

/**
 * The result of a {@link SyncClient.transaction}. A `pessimistic` block carries the authoritative server
 * `acks` (each `acked` / `conflicted` / `rejected`); an `optimistic` block enqueues atomically and flushes
 * in the background, so its `acks` are empty.
 */
export interface SyncTransactionResult {
  acks: MutationAck[];
}

/** Minimal shape of a Drizzle select builder: inspectable via `.toSQL()` and awaitable for its rows. */
export interface DrizzleQueryBuilder<TRows extends readonly unknown[]> extends PromiseLike<TRows> {
  toSQL(): { sql: string; params: unknown[] };
}

/**
 * The builder callback for a guarded read (ADR-0021): it receives the client and returns a Drizzle
 * select builder. Reach relations through `c.views` / `c.drizzle` / a directly-imported synced table.
 */
export type GuardedQueryFn<TRegistry extends SyncTableRegistry, TRows extends readonly unknown[]> = (
  client: SyncClient<TRegistry>,
) => DrizzleQueryBuilder<TRows>;

/**
 * A guarded query whose builder MAY embed a raw `sql` template fragment (ADR-0021). A raw fragment can
 * name a lazy relation as a bare/unquoted identifier the compiled-SQL scan cannot see, so declare those
 * relations in `use` — they are activated and awaited before the query runs. Pure-Drizzle reads need no
 * `use` (the scan detects every relation): pass the builder callback directly to `client.query`.
 */
export interface GuardedRawQuerySpec<TRegistry extends SyncTableRegistry, TRows extends readonly unknown[]> {
  use?: readonly SyncTableName<TRegistry>[];
  build: GuardedQueryFn<TRegistry, TRows>;
}

/**
 * Inputs to the read-path safety seam {@link SyncClient.prepareQuery}. The lazy relations a query reads
 * are detected by scanning the compiled `sql` (union with the optional explicit `use`), then activated.
 * Shared by the live React hooks and the non-live facade.
 */
export interface PrepareQueryInput<TRegistry extends SyncTableRegistry> {
  /** The compiled (parameterised) Drizzle SQL the query will run — the scan's ground-truth target. */
  sql: string;
  /** Lazy relations to also activate, beyond those scanned from `sql` — a pre-activation hint, not required. */
  use?: readonly SyncTableName<TRegistry>[];
}

/**
 * The narrow live-rows seam (ADR-0032 S2 §4) both client modes implement so the `@pgxsinkit/react` hooks
 * work against either. Input for a reactive subscription: the compiled SQL + params (from a Drizzle
 * builder's `.toSQL()` or a raw string) and the result's `pkColumns` (drives worker-side diff keying;
 * omit for a keyless query). The in-process client runs it directly over `pgwasm.live`; the worker-attached
 * client runs the live query in the worker and streams DIFFs across the bridge.
 */
export interface SubscribeLiveRowsInput {
  sql: string;
  params: readonly unknown[];
  /**
   * The unique output aliases to render the query's columns under so it is SAFE TO MATERIALISE, in the
   * compiled SQL's column order (one per output column). Drizzle emits no output aliases, so a JOIN whose
   * tables share a column name compiles to duplicate output names — which pgwasm's `live` extension
   * refuses to materialise (`column "title" specified more than once`) and which silently collapse
   * same-named columns even in a plain query. When supplied, the seam wraps the query so every output
   * column gets its alias and rows come back KEYED BY THESE ALIASES; the consumer's row-mapper must read
   * by alias (the `@pgxsinkit/react` hooks do). Omit for a raw or non-colliding query — the seam then
   * leaves the SQL untouched and rows stay keyed by the underlying column names.
   */
  fields?: readonly string[];
  /**
   * The result's PK columns — the diff-keying identity across the bridge (§4). Omit for a keyless query.
   * When {@link fields} is supplied the result columns are the aliases, so a PK column here must be named
   * by its ALIAS (the aliased result column), not the underlying source column.
   */
  pkColumns?: readonly string[];
  /**
   * Lazy relations (ADR-0021) to activate before the query runs — forwarded to the worker so it can
   * `prepareQuery` before registering the live query (the tab's own `prepareQuery` is a no-op against the
   * worker bridge). Ignored by the in-process client, whose `prepareQuery` already ran on the tab.
   */
  use?: readonly string[];
  /**
   * Per-subscription keep-alive hint (ms) for the live-query manager (ADR-0040 decision 4): retain this
   * query's shared registration for the grace period after its last consumer leaves, so a re-mount reuses it
   * verbatim (no re-materialization). Honoured in BOTH modes — the worker manager and the in-process manager
   * (decision 6). Bounded by the `liveQueries` policy budgets. Absent → no hint.
   */
  keepAliveMs?: number;
}

/** A handle to a live-rows subscription: the initial ordered snapshot plus an idempotent unsubscribe. */
export interface LiveRowsSubscription<TRow> {
  initialRows: TRow[];
  unsubscribe: () => void;
  /**
   * The `lazy` relations the query reads (the guard's scan) — the relations held out of the eager boot
   * set. Activation (stream start) completed before the subscription registered. Informational only:
   * {@link hydrated} — not this — reflects catch-up completion, and it now spans eager groups too.
   */
  lazyTables?: readonly string[];
  /**
   * Present when the query reads ANY consistency group (eager OR lazy) that was NOT YET caught up at
   * subscribe time: resolves once every such group has completed its initial catch-up AND this
   * subscription has already delivered rows reflecting it (the seam refreshes the live query after
   * catch-up, then resolves — rows-before-signal is guaranteed, so flipping a UI out of its loading state
   * on this promise can never flash a false "empty"). Absent when every referenced group is already ready
   * at subscribe time (the steady-state fast path — no extra refresh) or sync is disabled. Offline note:
   * stays pending until the catch-up truly completes — gate empty-state COPY on it, not data access (rows
   * flow regardless).
   */
  hydrated?: Promise<void>;
}

/**
 * Result of {@link SyncClient.prepareQuery}: the `lazy` relations the guard scanned out of the SQL
 * (∪ the explicit `use`) and activated. Activation means the group's STREAM IS STARTED — reads are
 * safe from the tripwire — not that its initial catch-up has completed; await
 * {@link SyncClient.groupReady} per key for that (see ADR-0021 / ADR-0032 decision 6).
 *
 * Parameterized by the TABLE-NAME UNION, not the registry: `keyof TRegistry` in an output position
 * would make the registry parameter contravariant, and `SyncClient<ConcreteRegistry>` would stop
 * being assignable to bare-`SyncTableRegistry` supertypes — the erasure pattern consumer seams rely
 * on. A name union in output position keeps the whole client covariant in its registry.
 */
export interface PreparedQueryResult<TTable extends string = string> {
  lazyTables: readonly TTable[];
}

export interface SyncClient<TRegistry extends SyncTableRegistry> {
  drizzle: PgwasmDatabase<RegistryRelations<TRegistry>>;
  pgwasm: PgwasmClient;
  views: RegistryViews<TRegistry>;
  tables: {
    [TKey in SyncTableName<TRegistry>]: SyncClientTableHandle<TRegistry, TKey>;
  };
  /**
   * Local-read readiness (ADR-0041): resolves once pgwasm is open, the durable schema is ready, registry
   * reconciliation has completed, and the drizzle read
   * facade is built — so cached rows are queryable. Resolving this stage requires NO write runtime, NO sync
   * start, and NO network I/O, so an offline boot resolves it promptly. Under the ADR-0041 Option B contract
   * `createSyncClient()` (and, in stage 2, `attachSyncClient()`) resolves at exactly this stage; the write and
   * sync tail continues in the background. Monotonic and idempotent.
   */
  localReadReady: Promise<void>;
  /**
   * Write readiness (ADR-0041): resolves once the mutation runtime is constructed and boot recovery has
   * completed (plus restore quarantine on a restore boot) — enqueue is safe. Every write-path method awaits
   * this internally, so a write issued the instant `localReadReady` resolves completes once `writeReady`
   * lands rather than failing opaquely. Resolves with NO network I/O. Monotonic and idempotent.
   */
  writeReady: Promise<void>;
  /**
   * @internal Boot-settled signal (ADR-0041): resolves at today's full in-process resolution point — the
   * write runtime, boot recovery, and sync START have all run (initial catch-up is NOT awaited; that is
   * `ready`). The worker bridge awaits this before `attach-ack` so worker-mode external timing is unchanged
   * in stage 1; stage 2 replaces it with per-stage milestone messages. Not part of the supported public
   * surface — a diagnostics/bridge hook only.
   */
  bootSettled: Promise<void>;
  ready: Promise<void>;
  status: SyncRuntimeStatus;
  start: () => Promise<void>;
  /**
   * Synchronously abort all sync/write activity (in-flight write fetches, shape-stream long-polls, convergence
   * scheduling) without awaiting. Idempotent. The first action of every teardown path — stop()/destroy() call it,
   * and the SharedWorker host calls it before draining subscribes / disposing live queries so no teardown step
   * races a still-live engine. Not a substitute for stop()/destroy(): the awaited teardown (unsubscribe, dispose,
   * pgwasm.close) still follows. Callers rarely invoke it directly.
   */
  haltActivity: () => void;
  stop: () => Promise<void>;
  /**
   * Wipe the entire local store (synced cache + overlay + journal + Outbox) and close the handle
   * (ADR-0005). Refuses if mutations are still owed to the server — OR if the Outbox still holds staged
   * events (ADR-0053 decision 8: the same "never discard without a server verdict" rule the owed-mutations
   * refusal upholds) — unless `force` is set, so it never silently drops un-flushed writes or un-delivered
   * events. The refusal names which of the two blocked it. Distinct from `stop()`, which only halts sync.
   * Runs under the single lifecycle slot (ADR-0035 decision 4): a concurrent export — or another
   * `destroy`/`discardEphemeral`/`dropReadCache` — rejects with a {@link LifecycleBusyError} rather
   * than interleaving the wipe with a running export.
   */
  destroy: (options?: { force?: boolean }) => Promise<void>;
  /**
   * Drop and rebuild the reconstructible synced read cache, preserving the overlay, the
   * mutation journal, and the Outbox (ADR-0006; ADR-0053 decision 8 — the Outbox is not read cache, so this
   * never touches it). Unsubscribe live reads before calling, then subscribe again after it resolves.
   * Attached clients refuse while peer tabs are attached. The read path restarts with new checkpoints
   * and group readiness; await `readCacheReady()` for eager/promoted catch-up. Use to recover from a corrupt or
   * stale read cache without losing un-flushed writes. Runs under the single lifecycle slot
   * (ADR-0035 decision 4) — it drops and rebuilds the synced tables, so an export must not capture a
   * half-rebuilt cache; a concurrent export (or `destroy`/`discardEphemeral`) rejects with a
   * {@link LifecycleBusyError}.
   */
  dropReadCache: () => Promise<void>;
  /** Present on clients supporting a coordinated reset. Unsubscribe live reads before resetting. */
  readonly supportsReadCacheReset?: true;
  /** Await the current read-cache generation's eager/promoted catch-up, without activating lazy groups. */
  readCacheReady: () => Promise<void>;
  /**
   * Append one client event to the **Outbox** (ADR-0053 decision 2) — the Event lane's entry point, and the
   * only way an app produces an event. Fire-and-forget by design: nothing echoes back, nothing is overlaid,
   * nothing converges. The promise resolves on DURABLE local enqueue under the store's declared durability,
   * NOT on delivery; the flush loop drains the Outbox in the background (and after reconnect/boot), and the
   * server's per-event verdicts surface on {@link onEventLaneReport}.
   *
   * Four refusals, all synchronous call-site failures rather than runtime conditions — the invariant
   * "everything in the Outbox is well-formed" is what the flush loop and any best-guess view lean on:
   *
   * - no Event stream registered at all → {@link EventStreamsNotRegisteredError};
   * - an unregistered Event-stream name → {@link UnknownEventStreamError};
   * - a payload failing the stream's registered zod schema → {@link EventPayloadInvalidError};
   * - a serialized payload over the contracts-level per-event cap → {@link EventPayloadTooLargeError}.
   *
   * The library stamps `eventId` (uuid — the server's dedupe key, which is what makes at-least-once delivery
   * idempotent end-to-end) and `occurredAtUs`, and returns both plus the local append ordinal.
   *
   * `stream`/`payload` are typed as `string`/`unknown`: a registry's Event streams ride a symbol and are
   * type-erased by `defineSyncRegistry`'s return type, so the REGISTERED ZOD SCHEMA is the enforced contract
   * (at append, and again at ingest for non-library callers).
   */
  appendEvent: (stream: string, payload: unknown) => Promise<EventAppendResult>;
  /**
   * Drain the Outbox now — the Event lane's manual primitive, the twin of {@link flush}. Assembles batches
   * in append (`seq`) order across every Event stream, POSTs them, and applies the per-event verdicts, until
   * nothing more is eligible this pass. A no-op while the lane is in batch-level backoff, and a no-op for a
   * registry with no Event streams. With `autoSync` installed the lane drives itself (appends nudge a pass,
   * an interval is the fallback, and boot/reconnect drain what was written offline); this is the escape
   * hatch for a fully-manual host.
   */
  flushEvents: () => Promise<void>;
  /**
   * The **drain signal** (ADR-0053 decision 2): subscribe to the Outbox's empty ↔ non-empty transitions, with
   * the CURRENT state delivered on subscribe. Returns an unsubscribe.
   *
   * The invalidation hook for a best-guess view that composes pending events with down-synced aggregates:
   * when the Outbox drains, the aggregate is authoritative again. Deliberately carries no count — a count
   * that updates only on transitions is stale by construction, and one that updates per append is a worse
   * live query; for richer detail, query the Outbox table (`getOutboxTable(registry)`).
   */
  onOutboxStatus: (listener: (status: OutboxStatus) => void) => () => void;
  /**
   * The drain signal as a one-shot READ — the pull twin of {@link onOutboxStatus}'s push (the
   * {@link bootReport} pattern). Reads the store, so it is always current: a tab attaching long after the
   * engine's last transition folds its initial state from here rather than waiting for the next one.
   */
  outboxStatus: () => Promise<OutboxStatus>;
  /**
   * The Event lane's verdict/report surface (ADR-0053 decision 2): per flush pass, the TERMINAL non-`acked`
   * verdicts (`refused` — the server's gating hook said no; `rejected` — a schema-invalid or oversized
   * payload for a KNOWN stream), the `deferred` ones (an Event stream the server does not yet know — ordinary
   * rollout skew; the rows stay and retry), and the batch-level backoff transitions. `acked` is not reported:
   * a high-volume append-only lane would drown the app in its own success.
   *
   * An EPHEMERAL subscription, deliberately — a durable client-side verdict table would be retention-bearing
   * state for a debugging need. With nothing subscribed the library logs each report at warn level rather
   * than dropping it, because once a terminal row is deleted the Outbox cannot answer what happened to it.
   */
  onEventLaneReport: (listener: (report: EventLaneReport) => void) => () => void;
  flush: (table?: SyncTableName<TRegistry>) => Promise<void>;
  reconcile: (table?: SyncTableName<TRegistry>) => Promise<void>;
  retryFailed: (table?: SyncTableName<TRegistry>) => Promise<void>;
  /** Review current eligibility and optional app-selected display fields without changing or sending the row. */
  inspectQuarantinedMutationRetry: (
    request: QuarantinedMutationRetryRequest<SyncTableName<TRegistry>>,
  ) => Promise<QuarantinedMutationRetryInspection>;
  /** Send one reviewed, opt-in quarantined create without releasing it into normal automatic convergence. */
  retryQuarantinedMutation: (
    request: QuarantinedMutationRetryRequest<SyncTableName<TRegistry>>,
  ) => Promise<QuarantinedMutationRetryResult>;
  recoverSending: (table?: SyncTableName<TRegistry>) => Promise<void>;
  readMutationDetails: (table?: SyncTableName<TRegistry>) => Promise<MutationDetail[]>;
  mutate: {
    create: <TKey extends SyncTableName<TRegistry>>(
      table: TKey,
      input: SyncTableCreateInput<TRegistry, TKey>,
    ) => Promise<void>;
    update: <TKey extends SyncTableName<TRegistry>>(
      table: TKey,
      entityKey: Record<string, string>,
      patch: SyncTableUpdateInput<TRegistry, TKey>,
    ) => Promise<void>;
    delete: <TKey extends SyncTableName<TRegistry>>(table: TKey, entityKey: Record<string, string>) => Promise<void>;
    batch: (items: ReadonlyArray<MutationBatchItem<TRegistry>>) => Promise<void>;
  };
  /**
   * Discard a `conflicted` entity (ADR-0015): clear its conflicted journal entry and kept optimistic
   * Overlay, so the Read model falls back to the synced (server) value. Use when the user abandons a
   * stale edit instead of resolving it as a new write.
   */
  discardConflict: <TKey extends SyncTableName<TRegistry>>(
    table: TKey,
    entityKey: Record<string, string>,
  ) => Promise<void>;
  /**
   * Discard a `quarantined` entity (ADR-0006): clear its quarantined journal entry and kept optimistic
   * Overlay, so the Read model falls back to the synced (server) value. The rollback path for a write
   * the server permanently rejected — e.g. an RLS policy denial (42501) routed to quarantine. After the
   * discard the phantom optimistic row is gone and the entity accepts new mutations again (no longer
   * blocked behind the quarantined head). Symmetric to {@link SyncClient.discardConflict}; the overlay
   * is kept when another still-owed write depends on it. No-op for an entity with no quarantined entry.
   */
  discardQuarantined: <TKey extends SyncTableName<TRegistry>>(
    table: TKey,
    entityKey: Record<string, string>,
  ) => Promise<void>;
  /**
   * The store's owed-state diagnostics: the mutation journal's per-status counts, plus — when this client has
   * an Event lane — the Outbox's drain signal (ADR-0053 decision 8: the Event lane's durable state takes a
   * position on every lifecycle surface). `outbox` is the boolean signal rather than a count, for the reason
   * {@link onOutboxStatus} carries none; it is absent on a client with no lane. It reports what is OWED, so
   * acked rows held by the ledger's retention (ADR-0060) read as empty.
   */
  diagnostics: (table?: SyncTableName<TRegistry>) => Promise<{
    mutation: MutationDiagnostics;
    outbox?: OutboxStatus;
  }>;
  /**
   * The registry-wide reactive mutation-status surface: a global per-status summary and a
   * filtered normalized detail list over EVERY writable journal, each available one-shot or as a live
   * subscription. Identical on the in-process and worker-attached client. Render a global sync indicator with
   * ONE `subscribeSummary` instead of one journal live query per writable table; consumers never touch the
   * generated journal relation names. See {@link MutationsApi}.
   */
  mutations: MutationsApi<TRegistry>;
  /**
   * The INSPECTION read surface (debug pages, REPLs, ad-hoc counts) — identical on the in-process and
   * worker-attached client (on the latter the statement runs in the worker). The statement runs raw
   * against the local store: it BYPASSES the mutation journal and optimistic overlay, and any write it
   * issues stays local and will NOT converge. For app data reads prefer the live-rows hooks /
   * {@link subscribeLiveRows} (or the guarded {@link query} family); reach for this only to look at the
   * store, not to read app state or mutate it.
   *
   * `options.blob` makes it the single-statement BULK-LOAD seam too: pass a `COPY … FROM '/dev/blob'`
   * statement plus its COPY TEXT bytes ({@link buildCopyFromBlobStatement}) to load a chunk of rows into a
   * LOCAL-ONLY table the app owns without a transaction around it. Use {@link rawTransaction} when the load
   * must land together with other statements.
   */
  rawQuery: (sql: string, params?: unknown[], options?: RawQueryOptions) => Promise<Results>;
  /** {@link rawQuery} for multi-statement SQL, returning one {@link Results} per statement. Takes no `blob`. */
  rawExec: (sql: string, options?: RawQueryOptions) => Promise<Results[]>;
  /**
   * {@link rawQuery}'s ATOMIC form: run the given statements, in order, inside ONE local transaction and
   * resolve one {@link Results} per statement. All-or-nothing — a statement that throws rolls the whole list
   * back and rejects with its error; an empty list resolves `[]` without opening a transaction at all.
   *
   * The seam exists for a consumer that owns LOCAL-ONLY tables pgxsinkit does not manage (a definition cache,
   * a personal dictionary — anything that must delete-then-insert without a torn intermediate state). It is
   * the ONLY way to get that atomicity on a worker-attached client, where the tab has no pgwasm of its own,
   * and it behaves identically on both client forms rather than making atomicity depend on where the engine
   * happens to live.
   *
   * Every {@link rawQuery} caveat still holds, transaction or not: the statements run raw against the local
   * store, BYPASSING the mutation journal and optimistic overlay, so a write through here stays local and
   * will NEVER converge. Use it for the tables the consumer owns — never for a synced table, whose only
   * write path is `mutate` / `tables.*`.
   *
   * A statement may carry {@link RawStatement.blob}: the bytes of a `COPY … FROM '/dev/blob'` BULK load
   * ({@link buildCopyFromBlobStatement} renders the pair). That is how a chunk of thousands of rows lands
   * in one statement instead of one INSERT per row — and, in a list, atomically alongside whatever must
   * land with it. On a worker-attached client those bytes are TRANSFERRED, never copied, so the caller's
   * buffer is detached when the call dispatches.
   */
  rawTransaction: (statements: readonly RawStatement[], options?: RawQueryOptions) => Promise<Results[]>;
  /**
   * @internal The worker host's guarded one-shot read seam (ADR-0032 decision 4): {@link rawQuery} PLUS the
   * ADR-0041 read gate and the ADR-0021 lazy-group guard, sharing one gate+guard core with the in-process
   * `query`/`queryRaw` builder path so the two entry points can never drift on guard semantics.
   * `defineSyncWorker` dispatches the `guardedQuery` RpcOp to this on its owned in-process client; the attach
   * client's Drizzle-over-bridge compiles the SQL on the tab and routes the read here so the guard runs
   * worker-side. Accepts the full pgwasm {@link QueryOptions} (the worker re-applies drizzle's identity
   * parsers here — temporal OIDs + numeric[]) plus the raw-fragment `use` list. NOT part of the app-facing
   * read surface — reach for {@link query} / {@link queryRaw} instead; kept `@internal` (above) and excluded
   * from the generated API docs (typedoc excludeInternal).
   */
  guardedRawQuery: (
    sql: string,
    params?: unknown[],
    options?: QueryOptions,
    use?: readonly SyncTableName<TRegistry>[],
  ) => Promise<Results>;
  /**
   * Run a one-shot (non-live) typed **pure-Drizzle** query with the lazy-relation safety net (ADR-0021).
   * Pass the builder callback directly — pgxsinkit scans the compiled SQL and activates + awaits every
   * lazy relation it reads (FROM, JOIN, subquery, WHERE) before it runs, and the tripwire rejects any
   * lazy relation the SQL still references but that is not active, so the result is never silently
   * empty/stale. The guaranteed-safe alternative to a bare `client.drizzle` read. If the builder embeds
   * a raw `sql` template fragment, use {@link queryRaw} and declare the lazy relations in `use`.
   */
  query: <TRows extends readonly unknown[]>(build: GuardedQueryFn<TRegistry, TRows>) => Promise<TRows>;
  /** {@link query} returning the first row, or null when empty. */
  queryRow: <TRows extends readonly unknown[]>(
    build: GuardedQueryFn<TRegistry, TRows>,
  ) => Promise<TRows[number] | null>;
  /**
   * {@link query} for a builder that embeds a raw `sql` template fragment (ADR-0021). The compiled-SQL
   * scan can miss a lazy relation named as a bare/unquoted identifier inside raw SQL, so declare those
   * in `use` — they are activated and awaited before the query runs. Pure-Drizzle reads should use
   * {@link query} instead (no `use` needed).
   */
  queryRaw: <TRows extends readonly unknown[]>(spec: GuardedRawQuerySpec<TRegistry, TRows>) => Promise<TRows>;
  /** {@link queryRaw} returning the first row, or null when empty. */
  queryRawRow: <TRows extends readonly unknown[]>(
    spec: GuardedRawQuerySpec<TRegistry, TRows>,
  ) => Promise<TRows[number] | null>;
  /**
   * Activate one or more lazy relations (ADR-0021): open their consistency-group subscription if held
   * out of the eager boot, resolving once each group's STREAM IS STARTED — reads are then tripwire-safe,
   * but the initial catch-up may still be in flight (local rows can be legitimately empty/stale until it
   * lands; await {@link groupReady} per relation for catch-up completion — deliberately separate so an
   * offline client still reads its persisted local rows instead of hanging on the network). Idempotent —
   * eager or already-started relations resolve immediately. Use to pre-activate before a
   * raw/`client.drizzle` read, or as the manual escape hatch the tripwire points to.
   */
  ensureSynced: (keys: readonly SyncTableName<TRegistry>[]) => Promise<void>;
  /**
   * Whether a relation's consistency group is STARTED (ADR-0021) — a durable subscription for it exists,
   * so reads of it are meaningful. The synchronous peek, for guards and render paths that cannot await.
   *
   * For an ordinary group that coincides with caught up: it reads `false` while the group is activated but
   * still catching up, and `true` once its catch-up lands. A **promoted** `lazy + persistent` group (one a
   * previous session activated, so boot starts it) reads `true` from boot — including offline, while its
   * subscribe is still retrying — because its local table is durable and populated, which is what "started"
   * asks. A dormant `lazy` relation reads `false`, as does every relation while sync is PENDING (enabled but
   * not yet wired, ADR-0041); every key reads `true` when sync is DISABLED (local-only — nothing is dormant).
   *
   * Catch-up COMPLETION is the separate, strictly stronger question {@link groupReady} answers. A
   * worker-attached client answers this from a snapshot the worker computes with this same method on its own
   * client (ADR-0059), so the two modes cannot diverge.
   */
  isSynced: (key: SyncTableName<TRegistry>) => boolean;
  /**
   * Revert a `lazy` relation to dormant (ADR-0021 §2) — the inverse of on-demand activation: stop its
   * consistency group's stream, clear any persisted `lazy + persistent` activation (so the next boot
   * holds it dormant again), and clean-truncate its local read cache. A later reference re-activates it
   * from scratch. Refuses when the relation is `eager` (always-on, would immediately re-sync) or owes
   * the server unsettled writes (the truncate would drop them — flush or discard first). The reclaim
   * primitive a host wires to navigation/idle for a rarely-opened lazy view; for an `ephemeral`
   * relation, idle-eviction is otherwise automatic at session end.
   */
  desync: (key: SyncTableName<TRegistry>) => Promise<void>;
  /**
   * Drop an **ephemeral** relation's local rows and revert it to dormant (ADR-0021) — the narrow,
   * scoped twin of {@link desync}. It runs the identical group-teardown machinery (stop the group stream,
   * clear the persisted lazy activation, reset the persisted subscription, clean-truncate every member),
   * but under a STRICTER gate: EVERY member of the relation's consistency group must be `retention:
   * "ephemeral"` — it refuses (naming the offender) if any member is persistent. Where a `desync` from one
   * tab reverts the shared group for every attached tab (the SharedWorker footgun), `discardEphemeral` is
   * safe under multi-tab because an ephemeral window is per-delivery-session and inherently single-consumer
   * — nothing durable, and no other tab, depends on it. Refuses an `eager` relation (always-on, would
   * immediately re-sync) and a group that owes the server unsettled writes, exactly as `desync` does. The
   * finalize primitive for a secure-delivery window: drop the local rows at session end without touching a
   * durable relation. Note the drop is local-lifecycle only: a later re-subscription re-activates the lazy
   * group and re-streams whatever the SERVER still serves — post-finalize non-redelivery is the server
   * gate's guarantee (e.g. a consumed server-owned cursor), not this method's. Runs under the single
   * lifecycle slot (ADR-0035 decision 4): a concurrent export (or `destroy`/`dropReadCache`) rejects with a
   * {@link LifecycleBusyError} rather than interleaving the cache truncate with a running export.
   */
  discardEphemeral: (key: SyncTableName<TRegistry>) => Promise<void>;
  /**
   * The read-path safety seam (ADR-0021): scan the compiled `sql` for the lazy relations it reads
   * (∪ the optional `use`) and activate them — so a lazy relation auto-activates on *any* reference
   * (FROM, JOIN, subquery, WHERE). Resolves once it is safe to run the query (streams started, tripwire
   * satisfied) and returns the activated keys ({@link PreparedQueryResult}) so a consumer can further
   * await {@link groupReady} per key for catch-up completion — the React hooks drive `hydrating` off
   * exactly that. A backstop throws {@link LazyRelationNotActivatedError} only if a referenced relation
   * could not be activated. Exposed for the React live hooks (which own their query build);
   * `query`/`queryRow` are the higher-level non-live wrappers. Raw, non-Drizzle SQL is out of scope —
   * pass `use`, or `ensureSynced` first.
   */
  prepareQuery: (input: PrepareQueryInput<TRegistry>) => Promise<PreparedQueryResult<SyncTableName<TRegistry>>>;
  /**
   * Author an atomic write-**unit** (ADR-0022 §2). The callback receives collecting table handles; every
   * mutation it issues is tagged into one unit and enqueued atomically when the callback returns.
   *
   * - `mode: "pessimistic"` — **server-authoritative**: the unit flush-routes to the authoritative endpoint
   *   and this call resolves only once the server has decided. The result's `acks` carry each member's
   *   outcome — `acked`, `conflicted` (overlay kept, ADR-0015), or `rejected` (overlay auto-discarded for
   *   the whole unit, surfaced via `onReject`, ADR-0022 §4). Throws on transport failure (overlay kept). A
   *   pessimistic block may also issue {@link SyncTransactionTableHandle.updateBlind} — an update-by-key with
   *   no local base row and no overlay, for a write target excluded from the actor's read shape.
   * - `mode: "optimistic"` — an atomic batch enqueue that flushes in the background (empty `acks`).
   */
  transaction: (
    options: { mode: WriteMode },
    run: (tx: SyncTransaction<TRegistry>) => void | Promise<void>,
  ) => Promise<SyncTransactionResult>;
  /**
   * Per-group readiness (ADR-0032 decision 6): a promise resolving the moment the given table's
   * consistency group is up-to-date. Resolves immediately for an already-ready (or sync-disabled)
   * group; stays pending for a still-dormant `lazy` relation until it is activated and caught up. The
   * opt-in progressive-paint signal beside the all-eager-groups `ready` gate. `status.groups` carries the
   * same readiness as a synchronous snapshot.
   */
  groupReady: (table: SyncTableName<TRegistry>) => Promise<void>;
  /**
   * The referenced consistency groups' member tables that are NOT YET caught up at call time (ADR-0021 /
   * ADR-0032 decision 6): scan the compiled SQL for every synced relation the query reads (∪ `use`), map
   * each to its consistency group, and return those whose group has not completed its initial catch-up.
   * Empty when sync is disabled OR every referenced group is already ready — the steady-state fast path in
   * which the live-rows seam builds no `hydrated` promise. The seam (and the worker bridge) use this to gate
   * `hydrating` uniformly across eager AND lazy groups; ACTIVATION is separate and stays lazy-only. Returns
   * plain table-name strings (not `keyof TRegistry`) to keep the client covariant in its registry.
   */
  hydratingTablesFor: (query: { sql: string; use?: readonly string[] }) => readonly string[];
  /**
   * The live-rows seam (ADR-0032 S2 §4): register a reactive query and receive its initial ordered
   * snapshot plus subsequent updates via `onRows`. The React live hooks consume THIS (not `pgwasm.live`
   * directly), so they run unchanged against both the in-process client (which implements it over
   * `pgwasm.live`) and the worker-attached client (which implements it over the bridge). Prefer the
   * higher-level `@pgxsinkit/react` hooks; this is the lower-level primitive they build on.
   */
  subscribeLiveRows: <TRow extends Record<string, unknown> = Record<string, unknown>>(
    input: SubscribeLiveRowsInput,
    onRows: (rows: TRow[]) => void,
  ) => Promise<LiveRowsSubscription<TRow>>;
  /**
   * Boot observability (ADR-0034): the engine's most recent COMPLETED boot report, or `null` before the
   * first boot finalizes (and after a `stop()`/`destroy()` that preceded initial sync). Pull — so a
   * late-attaching tab can read a boot that predates it; in worker mode it round-trips to the worker's
   * stored report. The push counterpart is the `onBootReport` client option.
   */
  bootReport: () => Promise<BootReport | null>;
  /**
   * Live-query diagnostics (ADR-0040 decision 5): a point-in-time snapshot of the live-query manager's
   * entries — opaque fingerprint digests plus counts/timings only, NEVER SQL, params, or row values. Both
   * client forms return the real snapshot: in WORKER mode this pulls the worker manager's snapshot over the
   * bridge; the IN-PROCESS client returns its own manager's snapshot directly.
   */
  liveQueryDiagnostics: () => Promise<LiveQueryDiagnostics[]>;
  /**
   * Take a **store backup** (ADR-0035): a full-fidelity, pgwasm-restorable tarball of the whole local
   * store — synced cache, Overlay, and Mutation journal (unflushed writes included) — via pgwasm's
   * `dumpDataDir`. Taken LIVE (a `CHECKPOINT` serialised behind engine work, then the dump; no engine
   * suspension, no tab disruption), so it never blocks and is the only lossless export an offline device
   * with unflushed writes can take. Awaits engine-ready rather than rejecting during boot, then runs under
   * the single lifecycle slot: a second export (or, later, `destroy`/`discardEphemeral`) attempted while
   * one is in flight rejects immediately with a {@link LifecycleBusyError} — retry once it settles.
   * Resolves to the artefact `File` plus an {@link ExportReport} (phase timings + a diagnostics snapshot).
   */
  exportStore: (options?: StoreExportOptions) => Promise<StoreExportResult>;
  /**
   * Take a **diagnostic dump** (ADR-0035): human-readable SQL of EVERYTHING the store holds — synced tables,
   * the `_overlay`/`_mutations` journal (unflushed writes included — the evidence a diagnostic exists for),
   * the `pgxsinkit` metadata schema, the read-model views, and the reconcile functions/triggers — via
   * `pg_dump`. To keep `pg_dump`'s `DEALLOCATE ALL` away from the live engine, the dump runs against a
   * memory-backed THROWAWAY clone booted from a live datadir dump (ADR-0035 addendum): the running store is
   * never suspended and no tab is disrupted. Awaits engine-ready rather than rejecting during boot, then
   * runs under the single lifecycle slot — a concurrent export (or `destroy`/`discardEphemeral`) rejects
   * immediately with a {@link LifecycleBusyError}. Resolves to the SQL `File` (`application/sql`) plus a
   * {@link DiagnosticDumpReport} (phase timings + a diagnostics snapshot). Active ephemeral (`pg_temp`)
   * clusters are absent by construction (ADR-0035 decision 5 — `pg_dump` ignores temp objects).
   */
  exportDiagnostics: (options?: DiagnosticExportOptions) => Promise<DiagnosticExportResult>;
  /**
   * Take a **data export** (ADR-0035): the PORTABLE artefact — the synced tables and the enum types they
   * depend on, schema + data, nothing of pgxsinkit's machinery — as SQL loadable into a vanilla Postgres. It
   * is a generated enum DDL header concatenated ahead of `pg_dump -t <table> ... --no-owner` (one `-t` per
   * physical synced table; ephemeral/read-projection entries excluded by construction), run against the same
   * memory-backed THROWAWAY clone the diagnostic dump uses — so the live engine is never touched.
   *
   * Unlike the other two exports it GUARDS the journal (decision 3): a strict export requires a DRAINED
   * journal — all mutation counts zero, including `acked` writes whose synced echo has not landed (they live
   * only in the Overlay). The drain flushes drainable rows and awaits convergence up to
   * `drainJournal.timeoutMs` (default `15_000`); non-drainable states (`failed`/`quarantined`/`conflicted`)
   * fail FAST with a {@link DataExportDrainError} carrying the diagnostics. `drainJournal: false` is the
   * escape hatch — export synced state as-is (unflushed writes absent; `report.escapeHatch` records it). An
   * offline device with a clean journal exports strictly and instantly; one with a dirty journal cannot
   * produce a strict export (its lossless option is `exportStore`).
   *
   * Awaits engine-ready rather than rejecting during boot, then runs the whole drain+dump under the single
   * lifecycle slot — a concurrent export (or `destroy`/`discardEphemeral`) rejects with a
   * {@link LifecycleBusyError}. Resolves to the SQL `File` (`application/sql`) plus a {@link DataExportReport}
   * (drain + clone-pipeline phase timings, the applied `-t` table list, and the escape-hatch flag).
   */
  exportData: (options?: DataExportOptions) => Promise<DataExportResult>;
}

export type {
  MutationBatchItem,
  MutationDetail,
  MutationDiagnostics,
  MutationKind,
  MutationSummary,
  QuarantinedMutationRetryCandidate,
  QuarantinedMutationRetryInspection,
  QuarantinedMutationRetryPolicy,
  QuarantinedMutationRetryRequest,
  QuarantinedMutationRetryResult,
};
/**
 * The structured-clone-safe subset of pgwasm's `QueryOptions` the inspection surface carries. Kept
 * narrow ON PURPOSE: on a worker-attached client the options object crosses the bridge via
 * `postMessage`, so function-valued options (`parsers`, `serializers`, `onNotice`) can never be part
 * of this contract. `rowMode: "array"` is what `@pgxsinkit/pgwasm-repl` asks for on every exec.
 *
 * `blob` diverges from pgwasm's own type for the same reason: pgwasm takes a `Blob`, which is neither
 * transferable nor (usefully) clonable, so this contract carries BYTES and wraps them into the `Blob` at
 * the pgwasm call (ADR-0061).
 */
export interface RawQueryOptions {
  rowMode?: "object" | "array";
  /**
   * The bytes pgwasm reads when the statement is a `COPY … FROM '/dev/blob'` — the single-statement form
   * of {@link RawStatement.blob}, for a bulk load that needs no surrounding transaction. Build the
   * statement AND these bytes together with {@link buildCopyFromBlobStatement}; any other statement
   * ignores this option.
   *
   * On a worker-attached client the buffer is **TRANSFERRED**, not copied: it is detached the moment the
   * call dispatches, so the caller must NOT read or reuse it afterwards (build a fresh one per chunk).
   *
   * Typed over a real `ArrayBuffer` (not the default `ArrayBufferLike`) because that IS the contract: a
   * `SharedArrayBuffer`-backed view can neither be transferred nor read as a `Blob` part.
   */
  blob?: Uint8Array<ArrayBuffer>;
}

/**
 * One statement of a {@link SyncClient.rawTransaction} list: the SQL plus its bound params, and optionally
 * the `blob` bytes a `COPY` statement ingests. Structured-clone safe by construction (a string, plain
 * values and a `Uint8Array`), because on a worker-attached client the whole list crosses the bridge in a
 * single RPC.
 */
export interface RawStatement {
  readonly sql: string;
  readonly params?: readonly unknown[];
  /**
   * The bytes pgwasm reads for this statement's `/dev/blob` — how a LOCAL-ONLY table an app owns is
   * BULK-LOADED with `COPY` instead of one INSERT per row. It rides ONLY with a `COPY … FROM '/dev/blob'`
   * statement; any other statement ignores it. Build the pair with {@link buildCopyFromBlobStatement},
   * which renders the statement and serializes the rows from ONE column list (and with the same COPY TEXT
   * serializer the sync applier uses), so the SQL and the bytes cannot disagree.
   *
   * **On a worker-attached client the buffer is TRANSFERRED, not copied.** It is listed on the RPC's
   * `postMessage` transfer list, so it is DETACHED (`byteLength === 0`) the moment the call dispatches:
   * the caller must not read, reuse or re-send it afterwards — serialize a fresh chunk for each call.
   * Zero-copy is the point: a 1000-row chunk crosses the bridge without a structured-clone copy.
   *
   * Typed over a real `ArrayBuffer` (not the default `ArrayBufferLike`) because that IS the contract: a
   * `SharedArrayBuffer`-backed view can neither be transferred nor read as a `Blob` part.
   */
  readonly blob?: Uint8Array<ArrayBuffer>;
}

/**
 * Translate the raw seam's structured-clone-safe options into the pgwasm `QueryOptions` the store takes:
 * the COPY body travels as BYTES (a `Uint8Array` — transferable across the worker bridge, unlike a `Blob`)
 * and pgwasm reads `/dev/blob` from a `Blob`, so it is wrapped HERE, at the one place the two meet.
 * A statement's own `blob` ({@link RawStatement.blob}) wins over the call-level {@link RawQueryOptions.blob}.
 */
function toPgwasmQueryOptions(
  options?: RawQueryOptions,
  statementBlob?: Uint8Array<ArrayBuffer>,
): QueryOptions | undefined {
  const bytes = statementBlob ?? options?.blob;
  const rest = withoutCopyBlob(options);
  if (bytes === undefined) return rest;
  return { ...rest, blob: new Blob([bytes]) };
}

/**
 * The same options WITHOUT the COPY bytes — for `rawExec`, whose pgwasm counterpart runs a multi-statement
 * script through the simple protocol and has no `/dev/blob` hook at all. Dropping the field keeps the raw
 * trio on ONE options type (a caller can pass the same object to all three) while the COPY body reaches
 * only the two seams that can actually ingest it.
 */
function withoutCopyBlob(options?: RawQueryOptions): QueryOptions | undefined {
  if (options === undefined) return undefined;
  const { blob: _blobBytes, ...rest } = options;
  return rest;
}

/** The `{ query, exec }` duck `@pgxsinkit/pgwasm-repl` drives, backed by a client's inspection surface. */
export interface ReplInspectionSurface {
  query: (sql: string, params?: unknown[], options?: RawQueryOptions) => Promise<Results>;
  exec: (sql: string, options?: RawQueryOptions) => Promise<Results[]>;
}

/**
 * Shape a {@link SyncClient}'s inspection surface (`rawQuery`/`rawExec`) as the `{ query, exec }` duck
 * `@pgxsinkit/pgwasm-repl` needs. Identical on the in-process and worker-attached client — on the latter
 * each statement routes through the worker bridge, so the REPL works even though `client.pgwasm` is
 * unavailable. Cast the result at the `<Repl pg={...}>` prop (the REPL types the prop as a full `pgwasm`).
 * The surface is registry-independent, so it accepts any client's `rawQuery`/`rawExec` pair.
 */
export function replAdapter(
  client: Pick<SyncClient<SyncTableRegistry>, "rawQuery" | "rawExec">,
): ReplInspectionSurface {
  return {
    // Thread the options through UNMODIFIED — the REPL execs with `{ rowMode: "array" }` and renders
    // each row with `row.map`, so dropping the options here breaks every REPL statement.
    query: (sql, params, options) => client.rawQuery(sql, params, options),
    exec: (sql, options) => client.rawExec(sql, options),
  };
}

/**
 * The read transport this boot runs on: the control plane that grants subscriptions, and the edge that
 * serves the streams it names.
 *
 * Both, resolved once at boot. They are separate deployments (ADR-0055 decision 8) and neither is
 * usable without the other, so a missing one is refused rather than defaulted — a client that derived
 * the other would sync against an ingress its caller never named, which is precisely the class of
 * mistake the native path's ask-don't-construct inversion exists to remove.
 */
interface ReadTransport {
  controlPlaneUrl: string;
  streamBaseUrl: string;
}

function resolveReadTransport(options: { controlPlaneUrl?: string; streamBaseUrl?: string }): ReadTransport {
  if (options.controlPlaneUrl == null || options.controlPlaneUrl === "") {
    throw new Error(
      "[pgxsinkit] createSyncClient needs `controlPlaneUrl` + `streamBaseUrl` — the control plane grants " +
        "the streams this client may read, and the edge serves them.",
    );
  }
  if (options.streamBaseUrl == null || options.streamBaseUrl === "") {
    throw new Error(
      "[pgxsinkit] `controlPlaneUrl` needs `streamBaseUrl` beside it: the control plane grants stream " +
        "paths and the edge serves them, and they are separate deployments.",
    );
  }
  return { controlPlaneUrl: options.controlPlaneUrl, streamBaseUrl: options.streamBaseUrl };
}

/** What a started sync exposes to the client. */
type SyncGroupsRuntime = CircuitsGroupSyncResult;

export async function createSyncClient<const TRegistry extends SyncTableRegistry>(
  options: CreateSyncClientOptions<TRegistry>,
): Promise<SyncClient<TRegistry>> {
  try {
    return await createSyncClientInternal(options);
  } catch (error) {
    // A failed local core produces no client. Still deliver a proven storage failure through the same
    // status callback the worker fans out, without labelling arbitrary configuration/network errors.
    if (isLocalDatabaseError(error)) {
      options.onStatusChange?.({
        phase: "degraded",
        isRunning: false,
        lastReadAt: null,
        readStartedAt: Date.now(),
        failureKind: "local-database",
        lastError: describeErrorChain(error),
      });
    }
    throw error;
  }
}

async function createSyncClientInternal<const TRegistry extends SyncTableRegistry>(
  options: CreateSyncClientOptions<TRegistry>,
): Promise<SyncClient<TRegistry>> {
  // Fail fast on a bad keep-alive policy — before any pgwasm boot work (ADR-0040 decision 4 — bounded).
  validateLiveQueryPolicy(options.liveQueries);
  const status: SyncRuntimeStatus = {
    phase: "booting",
    isRunning: false,
    lastReadAt: null,
    readStartedAt: Date.now(),
  };
  // Coalesce contact-only updates across busy groups. State transitions bypass this delay. The trailing
  // update retains the actual final response time if traffic then stops, so freshness never freezes at the
  // start of a burst. No requests or local database reads are added.
  let contactStatusTimer: ReturnType<typeof setTimeout> | null = null;
  let publishedReadAt: number | null | undefined;
  const clearContactStatusTimer = (): void => {
    if (contactStatusTimer != null) clearTimeout(contactStatusTimer);
    contactStatusTimer = null;
  };
  const emitStatus = (): void => {
    clearContactStatusTimer();
    publishedReadAt = status.lastReadAt;
    options.onStatusChange?.(status);
  };
  const emitContactStatus = (): void => {
    if (!options.onStatusChange) return;
    const remainingMs = 1000 - ((status.lastReadAt ?? 0) - (publishedReadAt ?? 0));
    if (remainingMs <= 0) emitStatus();
    else contactStatusTimer ??= setTimeout(emitStatus, remainingMs);
  };

  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let readCacheReady = ready;
  let resolveReadCacheReady = resolveReady;
  let rejectReadCacheReady = rejectReady;
  let resettingReadCache = false;
  let pendingLiveReads = 0;
  let cacheResetSettled: Promise<void> | null = null;

  // Staged boot readiness (ADR-0041). Three monotonic, idempotent stages resolved as the boot crosses them:
  //   - `localReadReady`: local-read core done (schema + registry reconcile + drizzle facade) — zero network.
  //   - `writeReady`: mutation runtime + boot recovery (+ restore quarantine) done — enqueue is safe.
  //   - `bootSettled`: today's full resolution point (sync START done). The worker bridge awaits it (stage 1).
  // Under the Option B contract this function RESOLVES at `localReadReady` and runs the write/sync tail in the
  // background, so a returning offline consumer gets a readable client without waiting on the network. Each
  // stage's rejection is guarded (below) so an unconsumed stage never surfaces as an unhandled rejection —
  // real awaiters still observe the failure.
  // `localReadReady` has no reject binding: a local-read-core failure throws straight out of this async
  // function (so the returned promise rejects, exactly as a pre-ADR-0041 boot failure did) before the client
  // is handed out, leaving `localReadReady` pending on a store nobody holds — no awaiter, no leak.
  let resolveLocalReadReady!: () => void;
  const localReadReady = new Promise<void>((resolve) => {
    resolveLocalReadReady = resolve;
  });
  let resolveWriteReady!: () => void;
  let rejectWriteReady!: (error: unknown) => void;
  const writeReady = new Promise<void>((resolve, reject) => {
    resolveWriteReady = resolve;
    rejectWriteReady = reject;
  });
  let resolveBootSettled!: () => void;
  let rejectBootSettled!: (error: unknown) => void;
  const bootSettled = new Promise<void>((resolve, reject) => {
    resolveBootSettled = resolve;
    rejectBootSettled = reject;
  });

  if (options.pgwasmInstance && options.precreatedPgwasm) {
    throw new Error(
      "createSyncClient: pass at most one of `pgwasmInstance` or `precreatedPgwasm` — they claim different ownership of the post-create boot steps (schema exec, prepare hooks, and registry reconciliation).",
    );
  }

  // Restore (ADR-0035 decision 6) owns the store's CREATION — the backup tarball is a `loadDataDir` seed on
  // the fresh store — so it cannot coexist with a caller-supplied instance (which claims the store already
  // exists and is provisioned). Fail loudly rather than silently ignore one.
  const restoreBoot = options.restoreFrom != null;
  if (restoreBoot && (options.pgwasmInstance || options.precreatedPgwasm)) {
    throw new Error(
      "createSyncClient: `restoreFrom` is mutually exclusive with `pgwasmInstance` / `precreatedPgwasm` — restore boots a brand-new store from the backup (a create-time `loadDataDir` seed), so it cannot adopt a caller-owned instance. Drop the instance option, or drop `restoreFrom` (ADR-0035).",
    );
  }

  // Restore boots start offline and DEFER the sync-enable decision until AFTER journal recovery (ADR-0046,
  // refining ADR-0035 decision 6): a restore comes online iff recovery found NOTHING to quarantine — an empty
  // recovered journal, the guaranteed-clean server-built bootstrap-artifact case — and stays offline (today's
  // behaviour) when recovered mutations were quarantined, because a replayed write is unsafe without a dedupe
  // ledger. The decision is taken in the restore recovery block below (it needs the quarantine count) and
  // honours an explicit `syncEnabled: false`. A normal boot resolves its final value here, up front.
  let syncEnabled = restoreBoot ? false : (options.syncEnabled ?? true);
  // Which read transport this boot uses. Resolved once, up front, and REFUSED when the answer is
  // ambiguous: two transports configured is a contradiction and none is an omission, and picking a
  // winner for either would silently sync against something the caller did not name.
  const readTransport = resolveReadTransport(options);
  // ADR-0032 S4 overlap prefetch is NOT available on the native read path: it works by holding commits
  // on a `dbReady` gate while the streams prefetch, and the native engine has no such gate. Boot is
  // strictly sequential until it grows one (backlog 0012). Kept as a named constant rather than deleted
  // because the boot report and several branches below are written against the concept.
  const overlapPrefetch = false;
  // How the store presents at boot (ADR-0034 `storeKind`): a restore boot seeds a brand-new store from a
  // backup; otherwise the caller's fresh-store hint (the same signal as `freshStore`) marks a fresh spare;
  // everything else is a warm (existing persisted) store. Restore wins — a restore boot is never "fresh".
  const storeKind: BootReport["storeKind"] = restoreBoot ? "restored" : options.freshStore === true ? "fresh" : "warm";

  // Engine home for the report (ADR-0049 decision 12): the in-process client is always `"in-process"`; a worker
  // boot carries the placement `engineHome` the worker threaded in (`"shared-worker"` / `"elected-worker"`), or
  // omits it (undefined) when that scope never ran the placement probe (a dedicated elected-engine worker).
  const bootMode: BootReport["mode"] = options.bootMode ?? "in-process";
  const engineHome: BootReport["engineHome"] | undefined = bootMode === "worker" ? options.engineHome : "in-process";

  // Boot observability (ADR-0034): build a structured report across the boot, finalized once at initial
  // sync. Created FIRST so its monotonic anchor precedes every timed phase (including the pgwasm create).
  const bootReportBuilder: BootReportBuilder = createBootReportBuilder({
    mode: bootMode,
    freshStore: options.freshStore === true,
    storeKind,
    ...(engineHome != null ? { engineHome } : {}),
    overlapPrefetch,
    registryFingerprint: fingerprintRegistry(options.registry),
  });
  // The single engine lifecycle slot (ADR-0035 decision 4). The three exports plus the destructive
  // lifecycle ops — `destroy()`, `discardEphemeral()`, and `dropReadCache()` — all serialise through it,
  // so a wipe/rebuild can never interleave a running export (nor vice versa): the slot rejects the second
  // entrant with a typed LifecycleBusyError in either direction.
  const lifecycleSlot = createLifecycleSlot();

  let finalizedBootReport: BootReport | null = null;
  const finalizeBootReport = () => {
    if (finalizedBootReport) return;
    finalizedBootReport = bootReportBuilder.finalize();
    options.onBootReport?.(finalizedBootReport);
  };

  // The testing marker (ADR-0036 decision 3), read once off the options object: `"memory"` selects the
  // memory backend for a client-owned create AND acknowledges the BYO seam; `"acknowledged"` only unlocks
  // the BYO refusal. Absent for every production consumer — the marker rides in only via
  // `@pgxsinkit/client/testing`, never named in a public type.
  const testStoreMarker = readTestStoreMarker(options);
  const backendOverride = testStoreMarker === "memory" ? ("memory" as const) : undefined;

  // Bind the create options once for the two client-owned create paths (fresh `storePath`, and the
  // `precreatedPgwasm` reject-fallback), so both consume the same pre-warm + resolve the same backend.
  // ADR-0049 step 11c: the OPFS-home grant the client-owned mint opens under. Starts at the placement probe's
  // value and is ADJUSTED DOWN to `false` by the pre-mint phase machine (an existing idb store is opened in
  // place — the backend is fixed at first mint). Read at mint time by `timedCreate` below, so the phase machine
  // can settle it before the create runs.
  let bootHasOpfsSyncAccess = options.hasOpfsSyncAccess === true;
  // ADR-0049 step 11c: set by the pre-mint fresh-boot phase machine when it stands up an UNCOMMITTED opfs
  // candidate (virgin/restore) that the shared commitment barrier must promote BEFORE exposure. Read at the
  // local-init milestone below, so a fresh/restore boot commits (strictSync → sentinel → opfs-committed) before
  // `localReadReady` resolves and the client is handed out (invariant 3 — commitment precedes exposure).
  let commitmentBarrierPending = false;
  // ADR-0049 decision 12 `storageFallbackReason`: the verbatim reason an opfs-CAPABLE boot (the probe granted)
  // nonetheless opened idb. `probeGranted` is the entering grant; a fallback is `probeGranted && !bootHasOpfs...`
  // once the fresh phase machine has settled (never on a plain idb boot, where `probeGranted` is false).
  const probeGranted = options.hasOpfsSyncAccess === true;
  let storageFallbackReason: string | undefined;
  // Durability (ADR-0047 D2 + ADR-0050): resolve the store's declared mode ONCE here — this is the single
  // resolution point — from the registry's static declaration folded with the worker-threaded wire
  // declaration (`options.storage`, the ADR-0050 internal carrier; absent for in-process consumers). An
  // explicit disagreement is a typed refusal (the worker handlers refuse conflicts before this throws).
  // The resolved mode threads into every client-owned mint (its own boot create and the precreated-reject
  // fallback) via the internal carrier on `createPgwasmClient`; no open site takes a durability option, so
  // no mint can contradict the data contract.
  const resolvedDeclaration = resolveStorageDeclaration(getSyncRegistryStorage(options.registry), options.storage);
  const resolvedDurability: StorageDurability = resolvedDeclaration.durability;
  // ADR-0063: the declared Postgres build (default `"c"`). A client-owned mint runs on the supplied build
  // (`options.build`, else `cBuild`), which must be the declared one; an adopted instance's `pg.build` must too.
  const declaredBuild: StorageBuild = resolvedDeclaration.build;
  const suppliedBuild = options.build ?? cBuild;
  const createClientOptions: CreatePgwasmClientOptions = {
    ...(options.build ? { build: options.build } : {}),
    declaredBuild,
    buildCheckSite: "createSyncClient",
    ...(backendOverride ? { backendOverride } : {}),
    durability: resolvedDurability,
    // Restore (ADR-0035 decision 6): seed the fresh store from the backup via `loadDataDir`. Restore is
    // mutually exclusive with the BYO instance seams (checked above), so it only ever rides a client-owned
    // create — never the adopt paths, which leave `restoreFrom` unread.
    ...(restoreBoot ? { restoreFrom: options.restoreFrom } : {}),
  };
  const fallbackStorePath = options.storePath ?? "pgxsinkit-overlay-v1";
  let openedStorageBackend: NonNullable<BootReport["storageBackend"]> | undefined;

  // A boot that will mint (no adopted instance) refuses a supplied build that is not the declared one here,
  // before the restore probe or any meta read touches a store. A `precreatedPgwasm` whose create rejected
  // mints through `openOwnedStore`, which checks again first.
  if (!options.pgwasmInstance && !options.precreatedPgwasm) {
    assertStoreBuild(declaredBuild, suppliedBuild.identity, "createSyncClient");
  }

  // Fresh-target gate (ADR-0035 decision 6): restore refuses a store that already exists — it boots a
  // brand-new store and never overlays a live one. Checked BEFORE the create so we never touch (let alone
  // half-write) an existing datadir. The memory test lane is fresh by construction, so the probe is a no-op.
  if (restoreBoot) {
    const targetExists = await storeTargetExists(
      fallbackStorePath,
      backendOverride,
      bootHasOpfsSyncAccess ? { hasIndexedDb: true, hasOpfsSyncAccess: true } : undefined,
    );
    if (targetExists) {
      throw new RestoreTargetExistsError(fallbackStorePath);
    }
  }
  // Time a client-owned `createPgwasmClient` into `phases.pgwasmCreateMs`; an ADOPTED store (spare or
  // caller-supplied) leaves it `null` (create ran elsewhere — see the provision block below).
  const timedCreate = async (): Promise<PgwasmClient> => {
    // The build's warm (if any) settles BEFORE the clock starts: `pgwasmCreateMs` measures the create alone,
    // never an unfinished warm (`prepare` never rejects; a failed warm is the build's own lazy load).
    await suppliedBuild.prepare?.();
    const startedAt = performance.now();
    // ADR-0049 step 10b/11c: the OPFS-home grant is spread in at MINT time (not baked into `createClientOptions`),
    // so the pre-mint phase machine that ran just above can settle `bootHasOpfsSyncAccess` first — opening the
    // committed opfs store or the existing idb store. Default absent keeps today's backend.
    // ADR-0049 decision 12: this is the SINGLE client-owned mint seam, so stamp `storageBackend` from the resolved
    // dataDir scheme here — the same resolution `createPgwasmClient` performs, so the diagnostic never diverges
    // from the backend actually opened. Covers every client-owned mint (in-process, worker, precreated-fallback).
    const resolvedDataDir = bootHasOpfsSyncAccess
      ? resolveStoreDataDir(fallbackStorePath, backendOverride, { hasIndexedDb: true, hasOpfsSyncAccess: true })
      : resolveStoreDataDir(fallbackStorePath, backendOverride);
    const created = await createPgwasmClient(fallbackStorePath, {
      ...createClientOptions,
      ...(bootHasOpfsSyncAccess ? { hasOpfsSyncAccess: true } : {}),
    });
    // ADR-0049 decision 12: stamp `storageBackend` only AFTER a SUCCESSFUL open (first-wins). A failed opfs open
    // — the virgin-uncreatable session idbfs fallback below re-mints on idb — therefore never stamps
    // `opfs-repacked`; the idb re-mint's `idbfs` is the one that lands, honestly reflecting the backend opened.
    const mintedBackend = storageBackendFromDataDir(resolvedDataDir);
    if (mintedBackend) {
      openedStorageBackend = mintedBackend;
      bootReportBuilder.setStorageBackend(mintedBackend);
    }
    bootReportBuilder.setPgwasmCreateMs(performance.now() - startedAt);
    return created;
  };

  // Refuse a caller-owned instance that is PROVABLY non-persistent (ADR-0036 decision 4), unless a testing
  // acknowledgment is present. `classifyNonPersistentStorage` inspects the instance's own `storage` — the
  // provably-non-persistent shapes are a memory store (pgwasm's default, or an explicit `memory://`) and a
  // filesystem that reports itself non-persistent. Checked AFTER a
  // successful resolution of the BYO promise, so the refusal PROPAGATES rather than being swallowed by the
  // `precreatedPgwasm` reject-fallback below (which only catches a create that never produced a store).
  const refuseIfNonPersistent = (instance: PgwasmClient): void => {
    if (testStoreMarker !== undefined) return; // a deliberate test store — acknowledged.
    // An opfs-repacked instance reports `{ kind: "vfs", persistent: true }`, so adopting a provisioned opfs
    // store (provision-then-attach, ADR-0049) passes; every store the funnel mints is idb/file/opfs.
    const observed = classifyNonPersistentStorage(instance.storage);
    if (observed !== null) throw new NonPersistentStoreError(observed);
  };

  // The complete client-owned open path. Both an ordinary `storePath` boot and a rejected precreated
  // accelerator MUST enter here: recovery/classification precede every persistent mint. Keeping the flow in one
  // closure prevents a rejected eager create from bypassing live `deleting` authority or the OPFS commitment
  // phase machine by jumping straight to `timedCreate()`.
  const openOwnedStore = async (): Promise<PgwasmClient> => {
    // ADR-0063: the build this path mints on must be the declared one, before any meta read or mint.
    assertStoreBuild(declaredBuild, suppliedBuild.identity, "createSyncClient");
    // A capability-denied browser may inherit an interrupted destroy or an unexposed candidate from an earlier
    // granted engine home, and it may be looking at a store that lives in OPFS it cannot open at all. ONE
    // bounded meta read settles all three before any replacement IDB store is minted: a `deleting` handoff
    // completes, an `opfs-candidate` is retired (sentinel + directory, then idb authority), an `opfs-committed`
    // store is REFUSED typed ({@link CommittedStoreUnreachableError} — never an empty idb sibling minted over
    // it), and every other state (including no meta store at all) proceeds exactly as before.
    if (!bootHasOpfsSyncAccess && backendOverride !== "memory") {
      await resolveDeniedBootAuthority(fallbackStorePath);
    }
    // ADR-0049 step 11c: route the client-owned mint through the boot PHASE MACHINE (invariants 3/12/14). A
    // virgin/restore boot stands up an UNCOMMITTED opfs candidate (record BEFORE directory) and flags the
    // commitment barrier for the local-init milestone; a committed store resolves `open-committed` (no re-run);
    // an EXISTING recordless idb store downgrades to idb (never a fresh opfs mint over an existing idb store's
    // data — the backend is fixed at first mint). A `false` grant (probe denied) SHORT-CIRCUITS: the idbfs home
    // opens directly, without the opfs commitment phase machine.
    if (bootHasOpfsSyncAccess) {
      const fresh = await resolveFreshBoot(fallbackStorePath, bootHasOpfsSyncAccess, backendOverride);
      // ADR-0049 decision 12: the phase machine downgraded a granted opfs boot to idb (invariant 14 — an existing
      // idb store is opened in place, never overwritten by a fresh opfs mint). That is an opfs-capable-boot-on-idb
      // fallback; record its verbatim verdict as the reason.
      if (!fresh.bootHasOpfs && storageFallbackReason == null) {
        storageFallbackReason = `recordless idb store opened in place (invariant 14; verdict ${fresh.verdict?.action ?? "unknown"})`;
      }
      bootHasOpfsSyncAccess = fresh.bootHasOpfs;
      commitmentBarrierPending = fresh.needsCommitmentBarrier;
    }
    // ADR-0049 D6 — the VIRGIN-UNCREATABLE session idbfs fallback (plan step 13 gap; fault row "opfs uncreatable,
    // virgin → Session idbfs fallback after bounded retries, record written"). A VIRGIN/candidate opfs boot
    // (`commitmentBarrierPending` true — phase opfs-candidate, NO sentinel ever published) that cannot OPEN the
    // opfs store after `openWithBoundedRetries` exhausts tears the never-committed candidate down and re-mints on
    // idbfs FOR THIS SESSION ({@link fallbackVirginCandidateToIdb}: record → idb-authoritative, directory
    // deleted). A COMMITTED store's open failure is HARD: `commitmentBarrierPending` is false for
    // `open-committed` / `repair-record-then-open-committed` (record committed OR sentinel present), so the catch
    // is not even entered and the failure propagates. The fallback is thus reachable ONLY on positive proof of
    // absence (the virgin/candidate path), never over a committed store.
    if (commitmentBarrierPending) {
      try {
        return await timedCreate();
      } catch (openError) {
        storageFallbackReason = await fallbackVirginCandidateToIdb(fallbackStorePath, openError);
        bootHasOpfsSyncAccess = false;
        commitmentBarrierPending = false;
        return timedCreate();
      }
    }
    return timedCreate();
  };

  let pgwasm: PgwasmClient;
  // Whether the boot adopted the caller's `precreatedPgwasm` (vs. falling back to a fresh create) — gates
  // whether the provision stamp is honoured (ADR-0034).
  let adoptedPrecreated = false;
  if (options.pgwasmInstance) {
    // The caller created AND provisioned this store; the client runs NONE of the post-create boot steps
    // (schema, prepare hooks, and reconciliation) — see the `pgwasmInstance` JSDoc. No create here →
    // `pgwasmCreateMs` null.
    refuseIfNonPersistent(options.pgwasmInstance);
    // ADR-0063: the adopted instance's own build must be the declared one.
    assertStoreBuild(declaredBuild, options.pgwasmInstance.build, "pgwasmInstance");
    pgwasm = options.pgwasmInstance;
  } else if (options.precreatedPgwasm) {
    // The caller created the raw store eagerly via `createPgwasmClient`; the client still owns every
    // post-create step below. A REJECTED eager create must never fail the boot: fall back to the normal
    // `storePath` create, so the pattern stays a pure accelerator. Reify the promise's outcome first, THEN
    // branch — so the {@link NonPersistentStoreError} refusal runs on a SUCCESSFULLY resolved instance,
    // outside any catch, and PROPAGATES (never swallowed by the reject-fallback, which is only for a create
    // that never produced a store).
    const outcome = await options.precreatedPgwasm.then(
      (instance) => ({ ok: true as const, instance }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (outcome.ok) {
      refuseIfNonPersistent(outcome.instance);
      // ADR-0063: checked outside the reject-fallback, so the refusal propagates (never swallowed as a
      // rejected create that falls back to minting on the supplied build).
      assertStoreBuild(declaredBuild, outcome.instance.build, "precreatedPgwasm");
      pgwasm = outcome.instance;
      adoptedPrecreated = true;
    } else {
      syncDebug("boot precreated pgwasm rejected — falling back to storePath create", {
        error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
      });
      pgwasm = await openOwnedStore();
    }
  } else {
    pgwasm = await openOwnedStore();
  }
  // ADR-0049 decision 12: stamp the fallback reason once the mint's backend is settled. Guarded on `probeGranted`
  // (an opfs-capable boot) — a plain idb boot never enters the fresh phase machine, so it never sets one.
  if (probeGranted && !bootHasOpfsSyncAccess && backendOverride !== "memory" && storageFallbackReason != null) {
    bootReportBuilder.setStorageFallbackReason(storageFallbackReason);
  }
  // ADR-0049 D1/D12 capability-absence fallback: `defineSyncWorker`'s placement bootstrap opened the in-SW IDBFS
  // engine because OPFS was CAPABLE but no home could hold handles. That boot enters here with `hasOpfsSyncAccess`
  // FALSE (so the internal `probeGranted` guard above never fires), so stamp the externally-supplied reason here on
  // the idbfs mint. `setStorageFallbackReason` is first-wins, so an internal reason already set is never clobbered.
  if (options.storageFallbackReason != null && backendOverride !== "memory" && !bootHasOpfsSyncAccess) {
    bootReportBuilder.setStorageFallbackReason(options.storageFallbackReason);
  }
  // ADR-0049 decision 12: a BYO instance / adopted-precreated store was created OUTSIDE the mint seam, so derive
  // its `storageBackend` from the instance's own `storage` where recognisable; an unknown filesystem leaves it
  // omitted (`setStorageBackend` is first-wins, so a fallback-create is never clobbered).
  if (options.pgwasmInstance != null || adoptedPrecreated) {
    const byoBackend = storageBackendFromStorage(pgwasm.storage);
    if (byoBackend) {
      openedStorageBackend = byoBackend;
      bootReportBuilder.setStorageBackend(byoBackend);
    }
  }
  // An ADOPTED opfs store owes the SAME commitment barrier a fresh one does ({@link resolveAdoptedCommitmentBarrier}):
  // the adopt paths skip `openOwnedStore`, so the pre-mint phase machine never ran and `commitmentBarrierPending` is
  // still false — leaving a provision-adopted store uncommitted, which the NEXT client-owned boot reads as a torn
  // candidate and destroys. Gated on the opfs-repacked brand: an idb/file BYO instance has no commitment machinery to
  // run, and the memory test lane has no meta machinery at all. The bounded meta read is kicked off HERE and folded
  // into `commitmentBarrierPending` at the milestone below, so it overlaps schema exec instead of preceding it.
  const adoptedCommitmentGate =
    (options.pgwasmInstance != null || adoptedPrecreated) && backendOverride !== "memory" && isOpfsRepackedStore(pgwasm)
      ? resolveAdoptedCommitmentBarrier(fallbackStorePath)
      : null;
  // The gate's rejection is observed at the milestone (fail closed, invariant 12); this only keeps an unrelated
  // earlier boot failure from surfacing it as an unhandled rejection in the meantime.
  if (adoptedCommitmentGate) void adoptedCommitmentGate.catch(() => undefined);
  // Whether THIS client owns the store's lifecycle (so `destroy()` may run the supervised destruction machine
  // over it). A BYO `pgwasmInstance` is the caller's to dispose of; every other provenance is ours.
  const ownsStoreLifecycle = !options.pgwasmInstance;

  // Provision block (ADR-0034): when the boot adopted a pre-provisioned store and the provisioner stamped
  // its create timing, report the spare's initdb cost + how long it sat ready, and leave `pgwasmCreateMs`
  // null (the create was paid at provision time, off this boot's clock).
  if (adoptedPrecreated && options.provisionStamp) {
    const stamp = await options.provisionStamp.catch(() => null);
    if (stamp) {
      bootReportBuilder.setProvision({
        initdbMs: stamp.initdbMs,
        provisionedMsBeforeBoot: Math.max(0, bootReportBuilder.bootStartPerf - stamp.provisionReadyAt),
      });
    }
  }

  // Attach the sync engine explicitly, over the already-created instance, on ALL three provenance paths
  // Whether the read path's first initial sync has completed, so a recovery from `auth-needed` returns to
  // the right steady-state phase (`ready` if already caught up, else `syncing`).
  let initialSyncCompleted = false;
  // Why the runtime is `degraded` (#4). A read-stream error degraded clears on the next successful batch; a
  // commit-failure degraded is sticky (a fetch can succeed while applies still fail), so a bare
  // `onSyncActivity` must not clear it.
  let degradedReason: "stream" | "commit" | null = null;
  let readRuntimeGeneration = 0;

  // ─── Read-silence watchdog ───────────────────────────────────────────────────────────────────────
  // The "up to date offline" lie: a pulled cable HANGS the live long-poll, so the stall probe (which hears
  // only SETTLED attempts) stays quiet and no batch ever delivers — a runtime that reached `ready` this
  // session would claim it for the whole outage, and in worker mode broadcast that claim to every attaching
  // tab. Silence past the window while claiming `ready` is therefore itself the evidence, and the phase
  // drops to the shared stream-degraded state, recovering exactly where every stream flavour does (the next
  // delivered batch). This is timing-based STATUS honesty, not timing-based retirement — nothing is torn
  // down or restarted (ADR-0049 D5 governs the latter). Armed on `ready` and re-armed on every activity;
  // never armed with sync disabled (`ready` there means "boot complete", with no server to hear from).
  const readSilenceMs = options.readSilenceMs ?? READ_SILENCE_MS;
  let readSilenceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearReadSilenceWatchdog = (): void => {
    if (readSilenceTimer != null) {
      clearTimeout(readSilenceTimer);
      readSilenceTimer = null;
    }
  };
  const armReadSilenceWatchdog = (): void => {
    if (!syncEnabled) return;
    clearReadSilenceWatchdog();
    readSilenceTimer = setTimeout(() => {
      readSilenceTimer = null;
      if (disposed || status.phase !== "ready") return;
      status.phase = "degraded";
      degradedReason = "stream";
      status.failureKind = "transport";
      status.lastError = READ_STREAM_SILENT;
      emitStatus();
    }, readSilenceMs);
  };

  /**
   * The native path's auth adapter.
   *
   * The SAME token lifecycle the write path uses (ADR-0003/ADR-0013), resolved per request rather
   * than captured — a subscription outlives its token by design. The static `requestHeaders` ride
   * along for the deployment gateway; a resolved `Authorization` wins over anything they carry, so a
   * gateway credential can never shadow the subject's own.
   */
  const nativeAuthHeaders = async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { ...(options.requestHeaders ?? {}) };
    const token = await options.getAuthToken?.();
    if (token != null && token !== "") headers["Authorization"] = `Bearer ${token}`;
    return headers;
  };

  /**
   * Start sync on whichever read transport this boot resolved.
   *
   * The single place the read path is started. Everything above it — status, readiness, the boot
   * report, the activation replay — is written against {@link SyncGroupsRuntime}.
   */
  const startSyncRuntime = (promotedGroups: ReadonlySet<string>): Promise<SyncGroupsRuntime> => {
    // Each runtime completes its own cache generation. A last old commit while reset drains must
    // never resolve the replacement cache's promise before its snapshot has even started.
    const finishReadCache = resolveReadCacheReady;
    const generation = ++readRuntimeGeneration;
    const inactive = (): boolean => disposed || generation !== readRuntimeGeneration;
    return startCircuitsSync(pgwasm, {
      registry: options.registry,
      controlPlaneUrl: readTransport.controlPlaneUrl,
      streamBaseUrl: readTransport.streamBaseUrl,
      metadataSchema: DEFAULT_METADATA_SCHEMA,
      promotedGroups,
      // ADR-0034: the per-group rows of the boot report. Only the boot starts open an accumulator.
      bootCollector: bootReportBuilder,
      // Teardown must be able to reach the read path BEFORE this promise resolves. A stop while the
      // first subscribe is still in flight has no runtime handle to unsubscribe — and that is exactly
      // the window where a stop is most likely, since an unreachable control plane is why the boot is
      // still running. Without this, `stop()` waits on a TCP connect to a host that is not answering.
      signal: readPathAbort.signal,
      ...(options.getAuthToken || options.requestHeaders ? { authHeaders: nativeAuthHeaders } : {}),
      onInitialSync: () => {
        if (inactive()) return;
        initialSyncCompleted = true;
        if (degradedReason !== "commit") {
          status.phase = "ready";
          delete status.failureKind;
          delete status.lastError;
          degradedReason = null;
        }
        if (status.cacheHydrating) {
          // Shape commits precede this callback. If the process exits before the following write
          // settles, the next boot conservatively asks the reader to confirm hydration again.
          void writeCacheHydrating(pgwasm, options.registry, false).then(
            () => {
              if (inactive()) return;
              status.cacheHydrating = false;
              emitStatus();
            },
            (error: unknown) => {
              syncDebug("could not confirm rebuilt cache hydration", { error });
            },
          );
        }
        emitStatus();
        syncDebug("boot client ready");
        finalizeBootReport();
        resolveReady();
        finishReadCache();
        armReadSilenceWatchdog();
      },
      onGroupReady: (groupKey: string) => {
        if (inactive()) return;
        status.groups = { ...(status.groups ?? {}), [groupKey]: true };
        emitStatus();
      },
      onSyncError: (error: Error, failureKind?: "local-database") => {
        if (inactive()) return;
        status.phase = "degraded";
        degradedReason = "commit";
        if (failureKind === "local-database" || isLocalDatabaseError(error)) status.failureKind = "local-database";
        else delete status.failureKind;
        status.lastError = describeErrorChain(error);
        emitStatus();
        options.onSyncError?.(error);
      },
      // A subscribe that keeps failing on the deployment's side. Recoverable, so it takes the
      // `stream` reason rather than `commit`: the first delivered batch clears it.
      //
      // Precedence, and both halves matter. It never masks `auth-needed` (more actionable — the
      // subject can fix that one themselves), and it never masks a commit-failure degraded (more
      // serious — its `lastError` names a store that is diverging, which a transport blip must not
      // overwrite, and which the delivered-batch recovery must not then lift).
      //
      // It DOES refresh a stream-degraded status on each new fault rather than freezing on the
      // first, so a control plane that fails one way and then another reports its current cause.
      onSubscribeError: (error: Error) => {
        if (inactive()) return;
        if (status.phase === "auth-needed") return;
        if (status.phase === "degraded" && degradedReason === "commit") return;
        status.phase = "degraded";
        degradedReason = "stream";
        status.failureKind = "transport";
        status.lastError = `${CONTROL_PLANE_UNREACHABLE}: ${describeErrorChain(error)}`;
        emitStatus();
      },
      // A live read that ended — a stream the engine evicted, a `403` past a re-mint, a lost
      // connection — with the group already re-subscribing behind it. Same precedence and the same
      // recovery as `onSubscribeError`, because it is the same kind of fault: the transport, not the
      // store. It never masks `auth-needed` (the subject can fix that one) and never masks a
      // commit-failure degraded (that one names a store that is diverging), and the next delivered
      // batch clears it.
      onStreamError: (error: Error) => {
        if (inactive()) return;
        if (status.phase === "auth-needed") return;
        if (status.phase === "degraded" && degradedReason === "commit") return;
        status.phase = "degraded";
        degradedReason = "stream";
        status.failureKind = "transport";
        status.lastError = `${STREAM_LOST}: ${describeErrorChain(error)}`;
        emitStatus();
      },
      // ADR-0013: a persistent read-path auth failure is its own status — the app prompts re-login
      // while subscribe keeps retrying for a fresh token. Only wired when a token provider exists;
      // without one there is no auth lifecycle to track.
      ...(options.getAuthToken
        ? {
            onAuthError: () => {
              if (inactive()) return;
              if (status.phase === "auth-needed") return;
              if (degradedReason === "commit") return;
              status.phase = "auth-needed";
              delete status.lastError;
              delete status.failureKind;
              emitStatus();
            },
          }
        : {}),
      onSyncActivity: () => {
        if (inactive()) return;
        status.lastReadAt = Date.now();
        // A delivered batch is proof of life, so the two RECOVERABLE statuses clear here: an
        // `auth-needed` whose fresh token has started working (ADR-0013), and a `degraded` whose
        // reason was the read stream. Never a commit failure — that one is sticky by design
        // (ADR-0009 d5), because a fetch can keep succeeding while applies keep failing, and
        // clearing it on traffic would report healthy while the store diverges.
        if (status.phase === "auth-needed" || (status.phase === "degraded" && degradedReason === "stream")) {
          status.phase = initialSyncCompleted ? "ready" : "syncing";
          degradedReason = null;
          delete status.lastError;
          delete status.failureKind;
          emitStatus();
        } else emitContactStatus();
        armReadSilenceWatchdog();
      },
      onLazyActivated: (groupKey: string) => {
        if (inactive()) return;
        void writeLazyGroupActivation(pgwasm, options.registry, groupKey);
      },
    });
  };

  const writePathHeaders =
    options.requestHeaders || options.writeRequestHeaders
      ? { ...(options.requestHeaders ?? {}), ...(options.writeRequestHeaders ?? {}) }
      : undefined;
  const resetReadMetadata = async (tx: Transaction): Promise<void> => {
    await migrateSubscriptionMetadataTables({ pg: tx, metadataSchema: DEFAULT_METADATA_SCHEMA });
    await clearSubscriptionMetadata(tx, DEFAULT_METADATA_SCHEMA);
  };
  let versionEvent: LocalStoreVersionEvent | null = null;

  if (!options.pgwasmInstance) {
    try {
      if (options.prepareLocalDbBeforeSchema) {
        const prepareBeforeSchema = options.prepareLocalDbBeforeSchema;
        await bootReportBuilder.phase("prepare", "boot prepare(before-schema)", () => prepareBeforeSchema(pgwasm));
      }

      // Durable-schema fingerprint fast path. The whole block stays inside the
      // `schemaExec` phase so `schemaExecMs` remains comparable across the fast (skip) and full (replay) paths.
      await bootReportBuilder.phase("schemaExec", "boot local schema", async () => {
        // (2) The minimal bootstrap first — one small crossing so the `local_schema_fingerprint` read/write
        // below has its `pgxsinkit_local_meta` table before the durable replay is decided.
        await pgwasm.exec(buildLocalMetaBootstrapSql(options.registry));

        // (3) Generate the durable SQL (JS-only) and hash it; compare with the stored fingerprint.
        const currentFingerprint = computeLocalSchemaFingerprint(options.registry);
        const storedFingerprint = await readStoredLocalSchemaFingerprint(pgwasm, options.registry);

        if (storedFingerprint === currentFingerprint) {
          // (4a) Match → SKIP the durable replay entirely; the persisted durable schema is already current.
          // Named on the rail: whether a warm boot took the fast path is the first thing a latency reading needs,
          // and the BootReport only surfaces it after finalize (too late to read against the phase timings).
          syncDebug("boot local schema fingerprint match — durable exec skipped");
          bootReportBuilder.setSchemaFastPath({ skipped: true, fingerprintMatch: true });
          if (await readCacheHydrating(pgwasm, options.registry)) status.cacheHydrating = true;
        } else if (storedFingerprint !== null) {
          versionEvent = await bootReportBuilder.phase("storeVersionReconcile", "boot store-version reconcile", () =>
            upgradeDurableLocalStore({
              db: pgwasm,
              registry: options.registry,
              nextFingerprint: fingerprintRegistry(options.registry),
              nextSchemaFingerprint: currentFingerprint,
              previousSchemaFingerprint: storedFingerprint,
              online: syncEnabled && !isBrowserOffline(),
              backupRequested: options.backupOnSchemaUpgradeRequired === true,
              drain: async (registry) => {
                // A boot-time drain uses the normal journal claim, wire envelope and acknowledgement
                // path. The store owner still has exclusive access, and no read stream has started.
                const drainRuntime = createMutationRuntime({
                  db: pgwasm,
                  registry,
                  batchWriteUrl: options.batchWriteUrl,
                  onlyUnattempted: true,
                  ...(options.getAuthToken ? { getAuthToken: options.getAuthToken } : {}),
                  ...(writePathHeaders ? { requestHeaders: writePathHeaders } : {}),
                });
                const deadline = setTimeout(() => drainRuntime.abortInFlight(), 10_000);
                try {
                  await drainRuntime.flush();
                } finally {
                  clearTimeout(deadline);
                  drainRuntime.abortInFlight();
                }
              },
              resetReadMetadata,
              ...(options.onSchemaChange ? { onSchemaChange: options.onSchemaChange } : {}),
            }),
          );
          status.cacheHydrating = true;
          await pgwasm.refreshArrayTypes();
          bootReportBuilder.setSchemaFastPath({ skipped: false, fingerprintMatch: false });
          // The upgrade transaction already built the session relations as well.
          return;
        } else {
          // (4b) Absent/mismatch → replay the durable schema, then stamp the fingerprint after success.
          // `hadStored` separates the two very different causes: no stored fingerprint at all (a fresh/rebuilt
          // store — a replay is expected) versus a stored one that DISAGREES (a registry shape change, or an
          // unexpected fingerprint drift worth investigating).
          syncDebug("boot local schema fingerprint mismatch — replaying durable schema", {
            hadStored: storedFingerprint != null,
          });
          await pgwasm.exec(generateDurableLocalSchemaSql(options.registry));
          // pgwasm discovers array OIDs before the registry DDL creates its enum types. Refresh after
          // replay so enum-array reads are JS arrays on this boot, rather than Postgres array text.
          await pgwasm.refreshArrayTypes();
          await writeStoredLocalSchemaFingerprint(pgwasm, options.registry, currentFingerprint);
          bootReportBuilder.setSchemaFastPath({ skipped: false, fingerprintMatch: false });
        }

        // (5) ALWAYS apply the ephemeral schema (TEMP relations die with the old engine), skipping the
        // crossing when the registry declares no ephemeral entry (the generator returns "").
        const ephemeralSql = generateEphemeralLocalSchemaSql(options.registry);
        if (ephemeralSql.length > 0) {
          await pgwasm.exec(ephemeralSql);
        }
      });

      if (options.prepareLocalDbAfterSchema) {
        const prepareLocalDbAfterSchema = options.prepareLocalDbAfterSchema;
        await bootReportBuilder.phase("prepare", "boot prepare(local-db)", () => prepareLocalDbAfterSchema(pgwasm));
      }
      if (versionEvent) await options.onSchemaChange?.(versionEvent);
    } catch (error) {
      await pgwasm.close().catch(() => undefined);
      throw error;
    }
  }

  // ADR-0039: an ordinary optimistic write activates its target's lazy consistency group (a write is a
  // reference, and a reference activates — the read path already does this). The runtime reports the
  // non-blind table keys per enqueue; this indirection is assigned once `ensureSynced`/`lazyGuardIndex`
  // exist below (a write never fires during boot, so it is a harmless no-op until then).
  let activateOrdinaryWriteTables: ((tables: readonly string[]) => void) | null = null;
  const mutationRuntime = createMutationRuntime({
    db: pgwasm,
    registry: options.registry,
    batchWriteUrl: options.batchWriteUrl,
    ...(options.mutationReceipts ? { mutationReceipts: options.mutationReceipts } : {}),
    // pgxsinkit owns the local schema (and the `pgxsinkit_local_meta` marker table) unless the caller
    // supplied their own pgwasm — then the marker is never touched and recovery runs unconditionally.
    ownsMetaTable: !options.pgwasmInstance,
    onOrdinaryEnqueue: (tables) => activateOrdinaryWriteTables?.(tables),
    ...(options.getAuthToken ? { getAuthToken: options.getAuthToken } : {}),
    ...(writePathHeaders ? { requestHeaders: writePathHeaders } : {}),
    ...(options.maxMutationAttempts != null ? { maxMutationAttempts: options.maxMutationAttempts } : {}),
    ...(!restoreBoot && options.allowQuarantinedMutationRetry
      ? { allowQuarantinedMutationRetry: options.allowQuarantinedMutationRetry }
      : {}),
    ...(options.onQuarantine ? { onQuarantine: options.onQuarantine } : {}),
    ...(options.onConflict ? { onConflict: options.onConflict } : {}),
    ...(options.onReject ? { onReject: options.onReject } : {}),
  });

  // The Event lane (ADR-0053). Constructed on EVERY boot, registry streams or not: the Outbox DDL is
  // stream-independent and the runtime is inert without streams (`appendEvent` throws, `flushEvents` no-ops,
  // no driver is stood up), so there is no conditional to get wrong when a registry gains its first stream.
  // The ingestion endpoint is the mutation endpoint's sibling — derived from `batchWriteUrl` unless the
  // consumer names it — and it shares the write path's headers (same ingress, same gateway credentials).
  // A caller-owned pgwasm (`pgwasmInstance`) never had the toolkit's schema applied, so the Outbox table may
  // not exist: the lane stays unconstructed there, exactly as the meta-table marker is left alone.
  const eventLaneUrl = options.batchEventUrl ?? deriveBatchEventUrl(options.batchWriteUrl);
  const eventLane: EventLaneRuntime | null =
    eventLaneUrl != null && !options.pgwasmInstance
      ? createEventLaneRuntime({
          db: pgwasm,
          registry: options.registry,
          batchEventUrl: eventLaneUrl,
          ...(options.getAuthToken ? { getAuthToken: options.getAuthToken } : {}),
          ...(writePathHeaders ? { requestHeaders: writePathHeaders } : {}),
          ...(options.events ? { events: options.events } : {}),
        })
      : null;
  /** The refusal a lane-less client gives, naming the two ways a lane can be absent. */
  const requireEventLane = (): EventLaneRuntime => {
    if (eventLane) return eventLane;
    throw new Error(
      "pgxsinkit: the Event lane is not available on this client — either `batchWriteUrl` is not the canonical " +
        '"…/api/mutations" shape (pass `batchEventUrl` explicitly), or this client adopted a caller-owned ' +
        "`pgwasmInstance` (whose store pgxsinkit never provisioned, so it has no Outbox).",
    );
  };

  // Activation buffer (ADR-0041): a read (`ensureSynced`) OR a write (`onOrdinaryEnqueue`) can reference a
  // lazy group after `localReadReady` but BEFORE `sync` is wired (the Option B window). With a null `sync` the
  // seams cannot start a group, so BOTH feed this one buffer; the tail replays it once sync is wired, so the
  // activation is never LOST across the staged split (ADR-0039 semantics preserved). Null once replayed (or on
  // a tail failure — see the tail's rejection handler).
  let pendingActivations: Set<string> | null = new Set();

  // Boot recovery (ADR-0005) driven by the durable recovery marker (slice 2), PLUS the restore quarantine
  // (ADR-0035 decision 6, gated on `restoreBoot` inside `runBootRecovery`). Hoisted so the restore path runs
  // it BEFORE read exposure (the ADR-0041 invariant) and the normal path defers it to the background write
  // tail. `runBootRecovery` owns the full decision — marker read, skip/unconditional/transactional recovery, restore
  // quarantine, marker clear — and returns the honest `warmBoot` outcome (ADR-0034).
  const runBootRecoveryStage = async (): Promise<void> => {
    const recoveryOutcome = await bootReportBuilder.phase("journalRecovery", "boot journal recovery", () =>
      mutationRuntime.runBootRecovery({ ownsMetaTable: !options.pgwasmInstance, restore: restoreBoot }),
    );
    bootReportBuilder.setJournalRecovery(recoveryOutcome);
  };

  const runReconcileStage = async (): Promise<void> => {
    if (options.pgwasmInstance || versionEvent?.status === "rebuilt") return;
    versionEvent = await bootReportBuilder.phase("storeVersionReconcile", "boot store-version reconcile", () =>
      reconcileLocalStoreVersion({
        db: pgwasm,
        registry: options.registry,
        runtime: mutationRuntime,
        resetReadMetadata,
        ...(options.onSchemaChange ? { onSchemaChange: options.onSchemaChange } : {}),
      }),
    );
    if (versionEvent?.status === "rebuilt") status.cacheHydrating = true;
  };

  if (restoreBoot) {
    // Restore invariant (ADR-0041): quarantine every recovered write before exposing a read facade.
    // `localReadReady` and `writeReady` therefore coincide on a restore boot.
    await runBootRecoveryStage();

    // ADR-0046: with recovery + quarantine complete, decide whether this restore comes online. The restore
    // quarantine pass parked every recovered non-terminal write (pending/sending/failed) as `quarantined`, so a
    // zero quarantined count means the backup's journal was CLEAN — the server-built bootstrap-artifact case —
    // and sync may start exactly as a normal boot would. A non-zero count keeps the boot offline (the protective
    // ADR-0035 rule, now applied only where it protects) until the app releases the rows; a subsequent normal
    // boot then brings sync online. An explicit `syncEnabled: false` is always honoured (stays offline).
    const recoveredQuarantined = (await mutationRuntime.readMutationStats()).quarantinedCount;
    if (recoveredQuarantined === 0 && options.syncEnabled !== false) {
      syncEnabled = options.syncEnabled ?? true;
      syncDebug("boot restore comes online — recovered journal was clean (nothing to quarantine)");
    } else if (recoveredQuarantined > 0) {
      syncDebug(
        "boot restore stays offline — recovered journal mutations were quarantined; release/discard them and a subsequent normal boot brings sync online",
        { quarantinedCount: recoveredQuarantined, syncEnabledOption: options.syncEnabled ?? null },
      );
    }
    await runReconcileStage();
  } else {
    await runReconcileStage();
  }

  const drizzleDb = createDrizzleDatabase(pgwasm, buildSchema(options.registry));
  // Static index of the registry's lazy relations (ADR-0021), driving the read-path safety net.
  const lazyGuardIndex = buildLazyGuardIndex(options.registry);

  let sync: SyncGroupsRuntime | null = null;
  let convergenceDriver: ConvergenceDriver | null = null;
  let eventFlushDriver: EventFlushDriver | null = null;

  // Lifecycle guard (ADR-0041): `stop()`/`destroy()` can now be called while the background write/sync tail is
  // still in flight (React StrictMode mount/unmount is the canonical case). `disposed` lets the tail bail at
  // each stage boundary — before setting `isRunning`, before starting sync — so no shape stream starts after a
  // stop; and `stop`/`destroy` await `bootSettled` before teardown so the tail can never exec against a
  // closing pgwasm.
  let disposed = false;
  // Resolves the moment `sync` is wired (and the activation buffer replayed); rejects if the boot is disposed
  // or the tail fails before wiring — so a read seam awaiting it in the pre-wire window unblocks rather than
  // hanging. On a sync-DISABLED boot it resolves at tail end (reads short-circuit before awaiting it anyway).
  let resolveSyncWired!: () => void;
  let rejectSyncWired!: (error: unknown) => void;
  const syncWired = new Promise<void>((resolve, reject) => {
    resolveSyncWired = resolve;
    rejectSyncWired = reject;
  });
  void syncWired.catch(() => undefined);
  // True once `sync` is genuinely wired — the read seams use this (not just `sync != null`) plus `syncEnabled`
  // to tell "sync disabled" (trivially ready) apart from "sync pending" (not yet ready / hydrating).
  const isSyncPending = (): boolean => syncEnabled && sync == null && !disposed;

  /** Aborts the read path's control-plane traffic on teardown — see `haltActivity`. */
  const readPathAbort = new AbortController();

  // Quiesce the background write/sync tail before a teardown (ADR-0041 BLOCKER 2). `stop()`/`destroy()` can be
  // called while the tail is still in flight (React StrictMode mount/unmount). Flag disposal so the tail bails
  // at its next stage boundary (never starting sync after this), gracefully release any read seam parked on
  // `syncWired` (it then falls through to the local-only path), then AWAIT `bootSettled` — swallowing a tail
  // failure — so the tail has fully SETTLED before teardown touches the engine/pgwasm. Any sync the tail did
  // manage to start is assigned to `sync` by the time this resolves, for the caller's `sync?.unsubscribe()`.
  const quiesceTailForTeardown = async (): Promise<void> => {
    disposed = true;
    // A disposed client must leave no pending timer behind (the close-hang discipline): the callback's
    // `disposed` guard already suppresses a late fire, but the cleared handle is what lets the realm quiesce.
    clearReadSilenceWatchdog();
    // FIX 2: a stopped client can never reach `writeReady` / `ready`, so reject them (idempotent — a race with
    // the tail's own resolve is settled first-wins; a normal stop AFTER boot is a no-op on the already-resolved
    // promises) so a parked mutation or an `await ready` / `start()` fails FAST rather than hanging past
    // teardown. `bootSettled` still RESOLVES below as teardown completion. Both are guarded by the
    // `.catch(() => undefined)` at construction, so an unconsumed rejection never leaks.
    const disposedError = new ClientDisposedError();
    rejectWriteReady(disposedError);
    rejectReady(disposedError);
    rejectReadCacheReady(disposedError);
    resolveSyncWired();
    await bootSettled.catch(() => undefined);
  };

  // Synchronously halt ALL sync/write ACTIVITY without awaiting anything — the first action of every teardown
  // entry point (stop()/destroy() here, and the SharedWorker host's closeHost, which calls this before it drains
  // pending subscribes or disposes live queries). Abort the mutation runtime's in-flight write fetches + any
  // stalled auth resolve, abort every shape-stream long-poll (engine.close's AbortControllers fire synchronously),
  // and stop convergence scheduling (the in-flight pass then settles fast — its fetch is aborted). Idempotent.
  // Without this, a teardown step that runs BEFORE the streams are aborted (live-query dispose, pending-subscribe
  // drain) races an engine still committing shape data and never settles. The full AWAITED teardown still runs
  // after; this only guarantees the network + scheduling are already dead when it does.
  const haltActivity = (): void => {
    disposed = true;
    clearContactStatusTimer();
    clearReadSilenceWatchdog();
    mutationRuntime.abortInFlight();
    // The Event lane's in-flight POST is aborted on the same synchronous edge as the write path's: a flush
    // must not still be settling verdicts into a store the teardown is about to close.
    eventLane?.abortInFlight();
    // Covers the read path whether or not sync has finished starting: `sync` is still null while the
    // first subscribe is in flight, and that is the case this abort exists for.
    readPathAbort.abort();
    sync?.unsubscribe();
    void convergenceDriver?.stop();
    void eventFlushDriver?.stop();
  };

  // The write/sync activation tail (ADR-0041 decision 3). On a NORMAL boot this runs in the BACKGROUND after
  // `localReadReady` resolves, so `createSyncClient` resolves at `localReadReady` (the Option B contract). On a
  // restore boot recovery already ran in the core, so the tail only opens the (unused) gate and settles. It
  // resolves `bootSettled` — today's full resolution point (sync START done; initial catch-up is NOT awaited,
  // that is `ready`), which the worker bridge awaits so worker-mode external timing is unchanged in stage 1.
  const runWriteAndSyncTail = async (): Promise<void> => {
    // Bail if the client was stopped before the tail even started (StrictMode mount/unmount): no write runtime
    // activation, no sync start. `bootSettled` still resolves (this returns), unblocking `stop()`'s await.
    if (disposed) return;
    // Normal boot: recovery runs here (restore already ran it in the core, before read exposure).
    if (!restoreBoot) {
      await runBootRecoveryStage();
    }
    if (disposed) return;
    // Write runtime + boot recovery complete — enqueue is safe. Stamp + resolve `writeReady` (idempotent: on a
    // restore boot it already resolved in the core alongside `localReadReady`).
    bootReportBuilder.setWriteReadyMs(performance.now() - bootReportBuilder.bootStartPerf);
    resolveWriteReady();

    // Do NOT set `isRunning` / start sync after a stop (BLOCKER 2): bail here so no shape stream is ever
    // started once teardown has begun.
    if (disposed) return;
    status.isRunning = true;

    // Provision the subscription metadata store BEFORE anything reads it. The removed ingest engine did
    // this inside its own construction; the native path has no engine object, so it belongs here.
    //
    // Unconditional, outside the `syncEnabled` branch, for two reasons. Every sync-enabled boot reads a
    // cursor whether or not a reset was asked for — and `desync`/`discardEphemeral` clear one on a
    // client that may have booted with sync off, so the relations cannot be a function of a runtime
    // flag. It is also cheap and idempotent: `IF NOT EXISTS` throughout, and the session-scoped halves
    // (ADR-0042) have to be re-created every boot regardless, since they live in `pg_temp`.
    await migrateSubscriptionMetadataTables({ pg: pgwasm, metadataSchema: DEFAULT_METADATA_SCHEMA });
    if (disposed) return;

    if (syncEnabled) {
      {
        // Apply any explicit subscription resets, promote durable lazy groups, then start — catch-up
        // strictly after the local phases (ADR-0032 S4's overlap has no native form; backlog 0012).
        await resetSubscriptionsIfRequested(pgwasm, options.resetSubscriptionKeys);
        // Re-check after the awaited reset: a stop during it must still abort BEFORE the network shape streams
        // start (BLOCKER 2 — cannot start sync after stop).
        if (disposed) return;

        status.phase = "syncing";
        options.onStatusChange?.(status);

        // Promote any `lazy + persistent` group activated on a previous boot back into the eager set
        // (ADR-0021 §2); the sync engine does no DB read of its own.
        const promotedGroups = await readActivatedLazyGroups(pgwasm, options.registry);
        if (disposed) return;

        sync = await bootReportBuilder.phase("syncStart", "boot sync start", () => startSyncRuntime(promotedGroups));
        bootReportBuilder.markSyncStartDone();
      }
      // If a stop landed DURING the sync-start await, unsubscribe the just-started streams here rather than
      // leaving them running (stop read `sync` as null before this assignment), then bail.
      if (disposed) {
        sync?.unsubscribe();
        sync = null;
        return;
      }
    } else {
      status.phase = "ready";
      options.onStatusChange?.(status);
      // Sync disabled: there is no `onInitialSync` gate, but boot IS complete — finalize the report at the
      // same moment `ready` resolves (ADR-0034). Idempotent with the sync path's finalize.
      finalizeBootReport();
      resolveReady();
    }

    // ADR-0039/0041: replay every activation (read via `ensureSynced` AND write via `onOrdinaryEnqueue`)
    // buffered while `sync` was still null. Now `sync` is wired, re-issuing them through `ensureSynced` starts
    // the referenced groups — the activation is preserved, never lost across the split. Awaited so the groups
    // are STARTED before `syncWired` resolves (a `ensureSynced`/`prepareQuery` awaiter then sees them active).
    const buffered = pendingActivations;
    pendingActivations = null;
    if (sync != null && buffered && buffered.size > 0) {
      await ensureSynced([...buffered] as SyncTableName<TRegistry>[]);
    }
    // Sync is wired (or disabled and boot complete): unblock any read seam that parked on `syncWired`.
    resolveSyncWired();
  };

  // Convergence driver (ADR-0035 decision 6 / ADR-0046): a restore boot that STAYS offline (recovered journal
  // quarantined) never stands up the driver, so an `autoSync` trigger drives NO flush/reconcile passes — the
  // quarantined rows must stay put until the app releases them and a normal boot goes online. A restore that
  // came online (clean recovered journal) is treated exactly like a normal online boot and DOES get the driver.
  // On every non-restore boot the gate is unchanged (`!restoreBoot` is true regardless of `syncEnabled`).
  if (options.autoSync && (!restoreBoot || syncEnabled)) {
    convergenceDriver = createConvergenceDriver({
      client: {
        flush: () => mutationRuntime.flush(),
        reconcile: () => mutationRuntime.reconcile(),
      },
      trigger: options.autoSync,
      ...(options.onConvergencePass ? { onPass: options.onConvergencePass } : {}),
    });

    // Start driving convergence once the initial sync is ready, so a pass never races the first shape load.
    // stop()/destroy() halt it. `ready` is now rejectable (ADR-0041: the background tail rejects it on
    // failure), so the rejection handler keeps the driver un-started and off the unhandled-rejection path.
    void ready.then(
      () => convergenceDriver?.start(),
      () => undefined,
    );
  }

  // The Event-lane flush driver (ADR-0053 decision 3), standing on the SAME scheduling seam as convergence:
  // one `autoSync` trigger answers both "is the app online/foregrounded?" (the offline pause) and "something
  // changed, try now" (online/visibility signals). It keeps its own, slower interval — an append nudges a
  // pass, so the interval only has to catch retries and recovery — and `start()` runs a pass immediately,
  // which is what drains events written offline after a boot or reconnect with no new append.
  //
  // Gated exactly like convergence on a restore boot that stays OFFLINE, for the mirrored reason: recovered
  // Outbox rows are NOT quarantined (ADR-0053 decision 8), but a store whose recovered JOURNAL is parked is
  // being held for human inspection, and starting network activity under it would contradict that.
  if (eventLane?.hasStreams && options.autoSync && (!restoreBoot || syncEnabled)) {
    const autoSync = options.autoSync;
    eventFlushDriver = createEventFlushDriver({
      flush: () => eventLane.flush(),
      gate: { subscribe: autoSync.subscribe, shouldFlush: () => autoSync.shouldConverge() },
      ...(options.events?.intervalMs != null ? { intervalMs: options.events.intervalMs } : {}),
    });
    // Start once initial sync is ready, mirroring convergence: the first pass never races the first shape
    // load, and a rejected `ready` (a failed background tail) leaves the driver un-started.
    void ready.then(
      () => eventFlushDriver?.start(),
      () => undefined,
    );
  }

  // Event-driven convergence: the moment a mutation is enqueued, ask the driver to run a pass so the
  // write flushes immediately rather than waiting for the trigger's next interval tick. This is what
  // lets the interval be a rare fallback (and so run far less often). No-op when `autoSync` is off — the
  // caller drives `flush`/`reconcile` itself.
  const requestConvergence = () => convergenceDriver?.requestPass();
  // Every write-path method gates on `writeReady` (ADR-0041): a write issued the instant `localReadReady`
  // resolves awaits the write runtime + boot recovery rather than racing an unfinished boot or failing
  // opaquely. `writeReady` is already resolved on the steady-state client, so this is a settled-promise await.
  const mutate: SyncClient<TRegistry>["mutate"] = {
    create: async (table, input) => {
      await writeReady;
      await mutationRuntime.create(table, input);
      requestConvergence();
    },
    update: async (table, entityKey, patch) => {
      await writeReady;
      await mutationRuntime.update(table, entityKey, patch);
      requestConvergence();
    },
    delete: async (table, entityKey) => {
      await writeReady;
      await mutationRuntime.delete(table, entityKey);
      requestConvergence();
    },
    batch: async (items) => {
      await writeReady;
      await mutationRuntime.batch(items);
      requestConvergence();
    },
  };

  // ─── Anonymous-activation diagnostic (ADR-0039) ────────────────────────────────────────────────
  // Per group key, whether ANY member's row filter denies (or cannot serve) an unauthenticated caller,
  // plus its member registry keys (for the warning). The registry is static and the group→member map is
  // fixed once sync is running, so it is computed once and cached.
  type GroupClaimsInfo = { claimsDependent: boolean; memberKeys: string[] };
  let groupClaimsInfoCache: Map<string, GroupClaimsInfo> | null = null;
  const groupClaimsInfoFor = (activeSync: NonNullable<typeof sync>): Map<string, GroupClaimsInfo> => {
    if (groupClaimsInfoCache != null) return groupClaimsInfoCache;
    const map = new Map<string, GroupClaimsInfo>();
    for (const key of Object.keys(options.registry) as SyncTableName<TRegistry>[]) {
      const groupKey = activeSync.groupKeyForTable(key as string);
      if (groupKey == null) continue;
      const entry = options.registry[key] as SyncTableEntry;
      const info = map.get(groupKey) ?? { claimsDependent: false, memberKeys: [] };
      info.memberKeys.push(key as string);
      if (isClaimsDependentRowFilter(entry.shape?.rowFilter)) info.claimsDependent = true;
      map.set(groupKey, info);
    }
    groupClaimsInfoCache = map;
    return map;
  };
  // One warning per group key, ever (a claims-denied group activated with no token opens an empty
  // subscription by construction, so repeated activations must not spam).
  const anonymousActivationWarned = new Set<string>();
  const warnIfAnonymousClaimsDependentActivation = (activeSync: NonNullable<typeof sync>, groupKey: string) => {
    if (anonymousActivationWarned.has(groupKey)) return;
    const info = groupClaimsInfoFor(activeSync).get(groupKey);
    if (info == null || !info.claimsDependent) return;
    // Fire-and-forget: activation never blocks or fails on the token probe (a rejected `getAuthToken`
    // is swallowed into a syncDebug line). The dedupe Set is checked+set synchronously around the warn,
    // so concurrent activations still emit at most one console.warn.
    void (async () => {
      try {
        const token = options.getAuthToken ? await options.getAuthToken() : undefined;
        if (token != null && token !== "") return;
        if (anonymousActivationWarned.has(groupKey)) return;
        anonymousActivationWarned.add(groupKey);
        console.warn(
          `pgxsinkit: activating the lazy group [${info.memberKeys.join(", ")}] with no auth token — its ` +
            `row filter denies unauthenticated callers, so this opens an empty subscription. Gate the first ` +
            `query on auth (e.g. the React hooks' \`ready\` option) so the group activates with real claims.`,
        );
        syncDebug("anonymous activation of a claims-dependent lazy group", {
          groupKey,
          tables: info.memberKeys,
        });
      } catch (error) {
        syncDebug("anonymous-activation auth probe failed", { groupKey, error });
      }
    })();
  };

  // ─── Lazy-relation activation + the declared-safe query facade (ADR-0021) ──────────────────────
  const ensureSynced: SyncClient<TRegistry>["ensureSynced"] = async (keys) => {
    if (resettingReadCache) throw new ReadCacheResetRefusedError("live-reads");
    if (keys.length === 0) return;
    // Sync PENDING (ADR-0041 Option B window): `sync` is not yet wired but the boot IS syncing. Record the
    // keys in the shared buffer AND await `syncWired` — the tail replays the buffer and STARTS the groups
    // before resolving `syncWired`, so on return the relations are genuinely active (the tripwire passes).
    // Distinct from sync DISABLED, which falls through to the trivially-active local-only path below.
    if (sync == null && isSyncPending()) {
      if (pendingActivations != null) for (const key of keys) pendingActivations.add(key);
      await syncWired;
    }
    const activeSync = sync;
    // Sync disabled → local-only (or the client was disposed before wiring): every relation is trivially
    // "synced" — reads hit whatever is local, so there is nothing to start.
    if (activeSync == null) return;
    const groupKeys = new Set<string>();
    for (const key of keys) {
      const groupKey = activeSync.groupKeyForTable(key);
      if (groupKey == null) continue;
      // Diagnostic at the activation choke point (ADR-0039): only for a group not yet started — an
      // already-active group has already paid (or dodged) this check. Write-triggered activation flows
      // through here too, so the warning fires for writes as well as reads.
      if (!activeSync.isTableStarted(key)) {
        warnIfAnonymousClaimsDependentActivation(activeSync, groupKey);
      }
      groupKeys.add(groupKey);
    }
    await Promise.all([...groupKeys].map((groupKey) => activeSync.ensureGroupStarted(groupKey)));
  };

  // ADR-0039: now `ensureSynced` + `lazyGuardIndex` exist, wire the ordinary-write activation. Filter the
  // reported tables to the lazy ones, then fire-and-forget `ensureSynced` — enqueue never blocks on the
  // network, and a failed start self-heals on the group's next activation (a `.catch` keeps the rejection
  // off the unhandled-rejection path).
  activateOrdinaryWriteTables = (tables) => {
    // ADR-0041: a write can land after `writeReady` but before `sync` is wired. Buffer the reported tables
    // (the tail replays them once sync is up) so the activation is never lost — this seam is fire-and-forget
    // (`onOrdinaryEnqueue` has a sync signature), so it cannot await `syncWired` the way `ensureSynced` does.
    if (sync == null) {
      if (pendingActivations != null) for (const table of tables) pendingActivations.add(table);
      return;
    }
    const lazyTables = tables.filter((table) => lazyGuardIndex.lazyKeys.has(table)) as SyncTableName<TRegistry>[];
    if (lazyTables.length === 0) return;
    void ensureSynced(lazyTables).catch((error) => {
      syncDebug("write-triggered lazy activation failed", { tables: lazyTables, error });
    });
  };

  // Per-table catch-up completion (ADR-0032 decision 6) — the body of `client.groupReady`, hoisted so the
  // live-rows seam can also await it when building a subscription's `hydrated` promise.
  const groupReadyForTable = async (table: SyncTableName<TRegistry>): Promise<void> => {
    // Sync PENDING (ADR-0041): wait for sync to wire before its catch-up can even be evaluated, so a group
    // referenced in the pre-wire window retains its catch-up meaning rather than resolving instantly.
    if (sync == null && isSyncPending()) {
      await syncWired;
    }
    const activeSync = sync;
    // Sync disabled → local-only (or disposed before wiring): every relation is trivially "ready".
    if (activeSync == null) return;
    const groupKey = activeSync.groupKeyForTable(table as string);
    if (groupKey == null) return;
    await activeSync.groupReady(groupKey);
  };

  // Synchronous peek at a table's consistency-group catch-up (ADR-0032 decision 6) — the counterpart of
  // `groupReadyForTable`, hoisted so the live-rows seam can compute the STEADY-STATE fast path: when every
  // referenced group is already ready at subscribe time, no `hydrated` promise is built (no extra refresh).
  const isGroupReadyForTable = (table: string): boolean => {
    const activeSync = sync;
    if (activeSync == null) {
      // Sync PENDING (ADR-0041): not yet wired → the group is NOT ready (its catch-up has not run). Sync
      // DISABLED → local-only, trivially ready.
      return !isSyncPending();
    }
    const groupKey = activeSync.groupKeyForTable(table);
    // No consistency group (unknown/writeonly) → nothing to await; treat as ready.
    if (groupKey == null) return true;
    return activeSync.isGroupReady(groupKey);
  };

  // The referenced synced tables whose consistency group is NOT YET caught up (ADR-0021/0032): scan the
  // compiled SQL for every synced relation the query reads (∪ the explicit `use`), then keep only those
  // whose group is still catching up. Empty when sync is DISABLED or every referenced group is already ready
  // — the steady-state fast path, where the live-rows seam builds no `hydrated` promise. When sync is PENDING
  // (ADR-0041 window) every referenced synced group is not-yet-ready, so all are returned as hydrating.
  const hydratingTablesFor = (query: { sql: string; use?: readonly string[] }): string[] => {
    // Sync disabled → nothing hydrates. Sync pending → every referenced synced group is hydrating (below).
    if (sync == null && !isSyncPending()) return [];
    const referenced = new Set<string>(query.use ?? []);
    for (const key of findReferencedSyncedKeysInSql(query.sql, lazyGuardIndex)) referenced.add(key);
    return [...referenced].filter((table) => !isGroupReadyForTable(table));
  };

  const isSynced: SyncClient<TRegistry>["isSynced"] = (key) => {
    const activeSync = sync;
    if (activeSync == null) {
      // Sync PENDING (ADR-0041): not yet wired → the relation is not started (dormant). Sync DISABLED →
      // local-only, so nothing is "dormant".
      return !isSyncPending();
    }
    return activeSync.isTableStarted(key);
  };

  // ADR-0021 §2/§4: the tables of `entry`'s consistency GROUP — a group is one subscription / one
  // transaction frontier, so reverting one member to dormant reverts them all (a table with no
  // `consistencyGroup` is its own singleton group).
  const groupTableKeysFor = (key: SyncTableName<TRegistry>, entry: SyncTableEntry): SyncTableName<TRegistry>[] => {
    const targetGroup = entry.consistencyGroup;
    return (
      targetGroup == null
        ? [key]
        : (Object.keys(options.registry) as SyncTableName<TRegistry>[]).filter(
            (candidate) => options.registry[candidate]!.consistencyGroup === targetGroup,
          )
    ) as SyncTableName<TRegistry>[];
  };

  // The shared group-teardown body of {@link desync} and {@link discardEphemeral} (ADR-0021 §2/§4). Both
  // revert a lazy relation's whole consistency group to dormant: refuse if any writable member owes
  // unsettled writes, stop the group stream, clear the persisted lazy activation, delete the persisted
  // stream subscription (so re-activation re-streams from scratch), then clean-truncate every member's
  // local cluster. `label` names the calling primitive in the owed-writes refusal so each keeps its own
  // diagnostic (desync stays byte-identical). Callers apply their own lazy/retention gates BEFORE this.
  const tearDownLazyGroup = async (key: SyncTableName<TRegistry>, entry: SyncTableEntry, label: string) => {
    const groupTableKeys = groupTableKeysFor(key, entry);

    // Refuse if ANY writable member owes the server unsent/unsettled writes: the truncate clears the
    // journal, so dropping un-acked local intent would be silent data loss. Flush (or discard) those first.
    let owed = 0;
    for (const member of groupTableKeys) {
      if (options.registry[member]!.mode === "readonly") continue;
      const stats = await mutationRuntime.readMutationStats(member);
      owed +=
        stats.pendingCount + stats.sendingCount + stats.failedCount + stats.quarantinedCount + stats.conflictedCount;
    }
    if (owed > 0) {
      throw new Error(
        `${label}('${String(key)}') refused: ${owed} unsettled mutation(s) in the group's local journal. Flush or discard them first.`,
      );
    }

    const activeSync = sync;
    // The group key IS the read-path subscription key (`consistencyGroup ?? shapeKey`); fall back to the
    // registry derivation when sync is disabled.
    const groupKey = activeSync?.groupKeyForTable(key) ?? entry.consistencyGroup ?? entry.shape?.shapeKey;
    // Stop the stream BEFORE truncating so a live shape can't re-populate the rows we just cleared, and
    // revert the durable promotion (a no-op for ephemeral, which never persisted a flag) so the next boot
    // holds the relation dormant again.
    if (activeSync != null && groupKey != null) {
      activeSync.stopGroup(groupKey);
      if (status.groups?.[groupKey] === true) {
        status.groups = { ...status.groups, [groupKey]: false };
        options.onStatusChange?.(status);
      }
    }
    if (groupKey != null) await clearLazyGroupActivation(pgwasm, options.registry, groupKey);
    // CRITICAL: delete the group's persisted stream subscription so a later re-activation re-streams the
    // shape from scratch. Without this it would resume from the old cursor and never re-send the rows we
    // truncate below — leaving the relation permanently missing its pre-desync data.
    if (groupKey != null) await resetSubscriptionsIfRequested(pgwasm, [groupKey]);
    // Clean-truncate every member's local cluster.
    for (const member of groupTableKeys) {
      await pgwasm.exec(buildDesyncTableSql(options.registry, member as string));
    }
  };

  const desync: SyncClient<TRegistry>["desync"] = async (key) => {
    // ADR-0041 (SHOULD-FIX 5): a destructive group-teardown reads the journal and stops a group's stream, so
    // it must not race the background tail's recovery updates / subscription reset / sync start. Gate on
    // `bootSettled` — these are rare admin ops, so the stronger gate is correct (a tail failure rejects here).
    await bootSettled;
    const entry = options.registry[key];
    if (entry == null) throw new Error(`desync: unknown table ${String(key)}`);
    if (entry.subscription !== "lazy") {
      throw new Error(
        `desync('${String(key)}') refused: only a lazy relation can be desynced — an eager relation is always-on and would immediately re-sync.`,
      );
    }
    await tearDownLazyGroup(key, entry, "desync");
  };

  const discardEphemeral: SyncClient<TRegistry>["discardEphemeral"] = async (key) => {
    // ADR-0041 (SHOULD-FIX 5): gate the destructive teardown on `bootSettled` so it never races the tail.
    await bootSettled;
    return (
      // Run inside the SAME lifecycle slot the exports use (ADR-0035 decision 4): discardEphemeral
      // clean-truncates an ephemeral group's local cache, so an export must never interleave it (nor it an
      // export) — the slot's typed LifecycleBusyError fires in both directions. The existing lazy/ephemeral
      // gates below stay EXACTLY as they were, now inside the slot run. (`desync` is deliberately NOT slotted:
      // only the ADR-0035-named destructive ops — destroy/discardEphemeral/dropReadCache — serialise here.)
      lifecycleSlot.run("discardEphemeral", async () => {
        const entry = options.registry[key];
        if (entry == null) throw new Error(`discardEphemeral: unknown table ${String(key)}`);
        // Keep the lazy gate desync has: eager+ephemeral is NOT forbidden by the type system (retention and
        // subscription are independent scalars on the entry — see contracts config.ts / registry.ts), and an
        // eager relation would immediately re-stream, so the same refusal applies here.
        if (entry.subscription !== "lazy") {
          throw new Error(
            `discardEphemeral('${String(key)}') refused: only a lazy relation can be discarded — an eager relation is always-on and would immediately re-sync.`,
          );
        }
        // STRICTER gate than desync: every member of the consistency group must be ephemeral. Retention is read
        // as `entry.retention ?? "persistent"` (absent → persistent, matching validateRegistryLifecycleGroups and
        // the schema generator); a read PROJECTION surfaces its declared retention on the same `retention` field
        // (withRetention/asEphemeral/defineReadProjection all set it), so this one read covers tables and
        // projections alike. Refuse (naming the offender) if any member is persistent — discardEphemeral is the
        // multi-tab-safe primitive for per-delivery-session windows, and truncating a persistent member's cache
        // would drop durable local data; use desync for a persistent lazy relation.
        for (const member of groupTableKeysFor(key, entry)) {
          if ((options.registry[member]!.retention ?? "persistent") !== "ephemeral") {
            throw new Error(
              `discardEphemeral('${String(key)}') refused: group member '${String(member)}' is persistent — ` +
                `discardEphemeral only drops an ephemeral relation's local rows. Use desync for a persistent lazy relation.`,
            );
          }
        }
        await tearDownLazyGroup(key, entry, "discardEphemeral");
      })
    );
  };

  const transaction: SyncClient<TRegistry>["transaction"] = async ({ mode }, run) => {
    // Write-path gate (ADR-0041): the atomic unit enqueues + (pessimistic) flushes, so await `writeReady`.
    await writeReady;
    // The block's table handles only COLLECT mutations; the whole set is enqueued atomically as one unit.
    const collected: MutationBatchItem<TRegistry>[] = [];
    const txTables = Object.fromEntries(
      Object.keys(options.registry).map((tableKey) => [
        tableKey,
        {
          create: (input: unknown) => {
            collected.push({ table: tableKey, kind: "create", input } as MutationBatchItem<TRegistry>);
          },
          update: (entityKey: Record<string, string>, patch: unknown) => {
            collected.push({ table: tableKey, kind: "update", entityKey, patch } as MutationBatchItem<TRegistry>);
          },
          updateBlind: (entityKey: Record<string, string>, patch: unknown) => {
            collected.push({
              table: tableKey,
              kind: "update",
              entityKey,
              patch,
              blind: true,
            } as MutationBatchItem<TRegistry>);
          },
          delete: (entityKey: Record<string, string>) => {
            collected.push({ table: tableKey, kind: "delete", entityKey } as MutationBatchItem<TRegistry>);
          },
        },
      ]),
    ) as SyncTransaction<TRegistry>["tables"];

    await run({ tables: txTables });

    if (collected.length === 0) {
      return { acks: [] };
    }

    const unit: WriteUnit = { id: globalThis.crypto.randomUUID(), mode };
    await mutationRuntime.batch(collected, unit);

    if (mode === "optimistic") {
      // An atomic batch enqueue; the background convergence loop flushes it (no foreground answer).
      void mutationRuntime.flush();
      return { acks: [] };
    }

    // Pessimistic: flush-route this unit to the authoritative endpoint and await the per-mutation result.
    return await mutationRuntime.flushUnit(unit.id);
  };

  const prepareQuery: SyncClient<TRegistry>["prepareQuery"] = async ({ sql, use }) => {
    // Scan the compiled SQL for the lazy relations it reads (∪ the explicit `use`) and activate them.
    // The compiled SQL is ground truth and Drizzle quotes every relation, so any reference — FROM, JOIN,
    // subquery, WHERE — is caught; over-matching is bounded and harmless (one spurious persistent
    // subscription at worst, never a wrong result). Detection and activation are one step (ADR-0021).
    const toActivate = new Set<string>(use ?? []);
    for (const key of findReferencedLazyKeysInSql(sql, lazyGuardIndex)) toActivate.add(key);
    const lazyTables = [...toActivate] as SyncTableName<TRegistry>[];
    await ensureSynced(lazyTables);
    // Backstop: if a referenced lazy relation is somehow still not active (a failed start, or no group),
    // throw rather than let the query read empty/stale. In the normal path everything scanned was just
    // activated, so this passes.
    assertLazyRefsActivated({
      sql,
      index: lazyGuardIndex,
      isActive: (key) => isSynced(key as SyncTableName<TRegistry>),
    });
    // Activated = streams started, NOT caught up. Hand back the keys so consumers (the React hooks'
    // `hydrating`) can await `groupReady` per key without blocking the read on the network.
    return { lazyTables };
  };

  // The single gate+guard core shared by BOTH one-shot read entry points (the in-process drizzle-builder path
  // below and the worker-reachable `guardedRawQuery`), so the read gate and lazy-group guard can never drift
  // between modes. Given the query's compiled SQL (∪ `use`): read gate first, then the lazy-group guard.
  const gateAndGuardRead = async (sql: string, use?: readonly SyncTableName<TRegistry>[]): Promise<void> => {
    // Read gate (ADR-0041): a query must not run against a store whose local-read core has not finished. On
    // the in-process client this is a settled-promise await (the client is handed out at `localReadReady`),
    // but it is cheap and keeps the read path safe if a caller retained a query builder across the boundary.
    await localReadReady;
    // Lazy-group guard (ADR-0021): scan the compiled SQL (∪ `use`) for lazy relations it reads and activate +
    // await them before the query runs, so a lazy relation is never read empty/stale.
    await prepareQuery({ sql, ...(use ? { use } : {}) });
  };

  const runGuardedQuery = async <TRows extends readonly unknown[]>(
    build: GuardedQueryFn<TRegistry, TRows>,
    use?: readonly SyncTableName<TRegistry>[],
  ): Promise<TRows> => {
    // Building the drizzle query is pure construction (no DB I/O — it only compiles to SQL), so compile first,
    // then run the shared gate+guard on that SQL, then hand back the still-unexecuted builder (its `await`
    // executes via the local drizzle exactly as before — return shape unchanged).
    const builder = build(client);
    await gateAndGuardRead(builder.toSQL().sql, use);
    return builder;
  };

  // The worker host's guarded one-shot read (ADR-0032 decision 4) — `rawQuery` PLUS the shared gate+guard.
  // `defineSyncWorker`'s `guardedQuery` handler calls this on its owned in-process client (re-applying
  // drizzle's identity parsers — temporal OIDs + numeric[] — in `options` first, since that parser map cannot cross the bridge);
  // the attach client's Drizzle-over-bridge routes reads here. Returns the full pgwasm `Results` so drizzle's
  // own result mapping runs on the tab.
  const guardedRawQuery: SyncClient<TRegistry>["guardedRawQuery"] = async (sql, params, options, use) => {
    await gateAndGuardRead(sql, use);
    return pgwasm.query(sql, params as unknown[] | undefined, options);
  };

  // The live-query manager (ADR-0040) — the SAME module the worker uses (decision 6), so the in-process
  // client gets one lifecycle contract: dedup of identical concurrent subscriptions within this client,
  // bounded zero-subscriber keep-alive (`options.liveQueries`), and awaited teardown (decision 1 — `dispose()`
  // settles every un-awaited unsubscribe before `pgwasm.close()`, subsuming the old pending-teardowns set).
  // It cannot dedup across tabs (that is the worker's job) but keeps the contract identical across both forms.
  const makeLiveManager = (): LiveQueryManager =>
    createLiveQueryManager({
      live: pgwasm.live,
      ...(options.liveQueries ? { policy: options.liveQueries } : {}),
    });
  let liveManager = makeLiveManager();

  const client: SyncClient<TRegistry> = {
    drizzle: drizzleDb,
    pgwasm,
    views: buildViews(options.registry),
    tables: Object.fromEntries(
      Object.keys(options.registry).map((tableKey) => [
        tableKey,
        {
          key: tableKey,
          mode: options.registry[tableKey as SyncTableName<TRegistry>]!.mode,
          create: (input: SyncTableCreateInput<TRegistry, typeof tableKey>) =>
            mutate.create(tableKey as SyncTableName<TRegistry>, input),
          update: (entityKey: Record<string, string>, patch: SyncTableUpdateInput<TRegistry, typeof tableKey>) =>
            mutate.update(tableKey as SyncTableName<TRegistry>, entityKey, patch),
          delete: (entityKey: Record<string, string>) => mutate.delete(tableKey as SyncTableName<TRegistry>, entityKey),
        },
      ]),
    ) as SyncClient<TRegistry>["tables"],
    localReadReady,
    writeReady,
    bootSettled,
    ready,
    status,
    start: async () => {
      await ready;
    },
    haltActivity,
    stop: async () => {
      // Halt all activity FIRST (see haltActivity) — before any await.
      haltActivity();
      // ADR-0041: quiesce the background boot tail FIRST — flag disposal (so it never starts sync after this)
      // and await its settlement — so no shape stream is left running and nothing execs against the closing
      // pgwasm. Any sync the tail started before disposal is now in `sync` for the unsubscribe below.
      await quiesceTailForTeardown();
      await cacheResetSettled?.catch(() => undefined);
      // Await any in-flight convergence pass before closing pgwasm, so a pass never queries a
      // closed handle. The Event-lane flush pass is awaited on the same rule, for the same reason.
      await convergenceDriver?.stop();
      await eventFlushDriver?.stop();
      sync?.unsubscribe();
      status.isRunning = false;
      options.onStatusChange?.(status);
      // Tear the engine down (abort every shape stream) immediately before closing the DB — the exact
      // point the store's own close used to invoke the former extension's close hook (ADR-0032 S1). Order
      // preserved: convergence stop → sync unsubscribe → status → engine close → pgwasm close.
      sync?.unsubscribe();
      // Dispose the live-query manager before closing pgwasm (ADR-0040 decisions 1 & 6): it cancels any
      // keep-alive timers and awaits every in-flight live `unsubscribe()`, so none races `pgwasm.close()`.
      await liveManager.dispose();
      await pgwasm.close();
    },
    destroy: (destroyOptions) =>
      // Run inside the SAME lifecycle slot the exports use (ADR-0035 decision 4), so a destructive wipe can
      // never interleave a running export (nor an export interleave this wipe) — the slot's typed
      // LifecycleBusyError fires in both directions. The refuse-if-owed guard stays EXACTLY as it was, now
      // inside the slot run.
      lifecycleSlot.run("destroy", async () => {
        // Halt all activity FIRST (see haltActivity) — before any await.
        haltActivity();
        // ADR-0041: quiesce the background boot tail BEFORE the owed-mutations read and the wipe, so neither
        // races the tail's recovery journal updates / sync start (BLOCKER 2). After this the tail has settled.
        await quiesceTailForTeardown();
        if (!destroyOptions?.force) {
          const stats = await mutationRuntime.readMutationStats();
          const owed =
            stats.pendingCount +
            stats.sendingCount +
            stats.failedCount +
            stats.quarantinedCount +
            stats.conflictedCount;

          if (owed > 0) {
            throw new Error(
              `destroy() refused: ${owed} mutation(s) still owed to the server. Flush them first or call destroy({ force: true }).`,
            );
          }

          // ADR-0053 decision 8: the same refusal, for the Event lane's durable state. A non-empty Outbox
          // holds events the SERVER has not yet ruled on, and "never discard without a server verdict" is
          // exactly what at-least-once means on this edge — so a non-forced destroy refuses here too,
          // naming the Outbox so the two causes are never confused. Rows the acked ledger is retaining
          // (ADR-0060) have HAD their verdict, so they are not "empty: false" and never block a destroy.
          if (eventLane && !(await eventLane.outboxStatus()).empty) {
            throw new Error(
              "destroy() refused: the Outbox still holds staged event(s) awaiting a server verdict. " +
                "Flush them first (`flushEvents()`) or call destroy({ force: true }).",
            );
          }
        }

        // Drain any in-flight convergence pass before wiping, so a pass never writes into a store
        // being torn down underneath it. Same for the Event lane's flush pass.
        await convergenceDriver?.stop();
        await eventFlushDriver?.stop();
        sync?.unsubscribe();
        status.isRunning = false;
        options.onStatusChange?.(status);
        await pgwasm.exec(buildWipeLocalStoreSql(options.registry));
        // Same teardown ordering as `stop`: abort the engine's streams before closing the DB, the moment
        // the former extension close hook fired during `pgwasm.close()` (ADR-0032 S1).
        sync?.unsubscribe();
        // Dispose the live-query manager before closing pgwasm — same close-vs-unsubscribe hang guard as
        // `stop()` (ADR-0040 decisions 1 & 6).
        await liveManager.dispose();
        await pgwasm.close();
        // ADR-0049 step 10b: phase-aware destructive lifecycle. The wipe + close above cleared the local store;
        // now finish the store-meta / OPFS-namespace side. Every recorded browser store runs the full destructive
        // lifecycle (set `deleting` → delete commitment
        // sentinel → delete both possible backend stores → delete meta). Wiping application tables and closing
        // pgwasm do NOT delete its IndexedDB database; retaining that shell would make the next granted boot
        // classify it as an existing recordless idb store instead of a genuinely fresh path. A recordless lifecycle-owned
        // IDB store therefore enters the same machine; memory, filesystem, non-browser, and caller-owned stores
        // have no toolkit browser authority to finish.
        const { readStoreMetaRecord } = await import("./store-meta");
        const metaResult = await readStoreMetaRecord(fallbackStorePath);
        // A recordless fixed IDB store is still lifecycle-owned: wiping tables does not delete its
        // database shell, so it must enter the same supervised deletion machine. Memory/filesystem and
        // caller-owned instances stay outside this browser authority mechanism.
        if (
          (typeof metaResult === "object" && metaResult !== null) ||
          (ownsStoreLifecycle && openedStorageBackend === "idbfs")
        ) {
          const { runStoreDestruction, createStoreDestructionEffects } = await import("./worker/attach-sync-client");
          await runStoreDestruction(createStoreDestructionEffects(fallbackStorePath));
        }
      }),
    dropReadCache: async () => {
      // ADR-0041 (SHOULD-FIX 5): the drop+rebuild resets subscriptions and rewrites the read cache, so it must
      // not race the background tail's sync start / subscription reset. Gate on `bootSettled` first.
      await bootSettled;
      const task =
        // Under the SAME lifecycle slot as the exports (ADR-0035 decision 4). WHY dropReadCache is slotted and
        // not just destroy/discardEphemeral: it DROPS and rebuilds the synced read-cache tables, so an export
        // racing it would capture a half-rebuilt cache in the artefact (some tables dropped, some re-created,
        // none re-streamed yet). The slot makes the drop+rebuild atomic against any concurrent export.
        lifecycleSlot.run("dropReadCache", async () => {
          if (disposed) throw new ClientDisposedError();
          if (pendingLiveReads > 0 || liveManager.snapshot().some((entry) => entry.subscriberCount > 0)) {
            throw new ReadCacheResetRefusedError("live-reads");
          }
          resettingReadCache = true;
          const previousSync = sync;
          const previousReadCacheReady = readCacheReady;
          const previousResolveReadCacheReady = resolveReadCacheReady;
          const previousRejectReadCacheReady = rejectReadCacheReady;
          let promotedGroups: ReadonlySet<string> = new Set();
          let readerStopped = false;
          let cacheCommitted = false;
          let readerRestored = false;
          readCacheReady = new Promise<void>((resolve, reject) => {
            resolveReadCacheReady = resolve;
            rejectReadCacheReady = reject;
          });
          void readCacheReady.catch(() => undefined);
          try {
            promotedGroups = await readActivatedLazyGroups(pgwasm, options.registry);
            readRuntimeGeneration += 1;
            clearContactStatusTimer();
            clearReadSilenceWatchdog();
            readerStopped = true;
            await previousSync?.stopAndDrain();
            clearReadSilenceWatchdog();
            await liveManager.dispose();
            liveManager = makeLiveManager();
            sync = null;
            initialSyncCompleted = false;
            status.groups = {};
            status.phase = syncEnabled ? "syncing" : "ready";
            delete status.lastError;
            status.lastReadAt = null;
            status.readStartedAt = Date.now();
            delete status.failureKind;
            degradedReason = null;
            options.onStatusChange?.(status);
            await pgwasm.transaction(async (tx) => {
              await tx.exec(buildDropReadCacheSql(options.registry, { restrict: true }));
              await tx.exec(generateLocalSchemaSql(options.registry));
              // A full durable-schema exec re-stamps the durable-schema fingerprint (slice 3): exec and stamp
              // travel together so the next boot's fast path can trust the rebuilt cache's fingerprint.
              await writeStoredLocalSchemaFingerprint(
                tx,
                options.registry,
                computeLocalSchemaFingerprint(options.registry),
              );
              // Reset the read-path subscriptions so the rebuilt synced tables re-stream from scratch
              // rather than the bookkeeping believing they are already caught up (ADR-0006).
              await resetSubscriptionsIfRequested(tx, allGroupSubscriptionKeys(options.registry));
            });
            cacheCommitted = true;
            if (disposed) throw new ClientDisposedError();
            if (syncEnabled) sync = await startSyncRuntime(promotedGroups);
            else resolveReadCacheReady();
            if (disposed) {
              sync?.unsubscribe();
              throw new ClientDisposedError();
            }
          } catch (error) {
            if (!readerStopped) {
              rejectReadCacheReady(error);
              readCacheReady = previousReadCacheReady;
              resolveReadCacheReady = previousResolveReadCacheReady;
              rejectReadCacheReady = previousRejectReadCacheReady;
              throw error;
            }
            // A failed transaction restored the original tables and checkpoints. Resume that read path
            // so refusing a caller-owned dependency never strands a previously healthy store offline.
            if (readerStopped && !cacheCommitted && syncEnabled && !disposed) {
              try {
                sync = await startSyncRuntime(promotedGroups);
                readerRestored = true;
              } catch {
                sync = null;
              }
            }
            if (!readerRestored) {
              status.phase = "degraded";
              if (isLocalDatabaseError(error)) status.failureKind = "local-database";
              else delete status.failureKind;
              status.lastError = describeErrorChain(error);
              options.onStatusChange?.(status);
              rejectReadCacheReady(error);
            }
            throw error;
          } finally {
            resettingReadCache = false;
          }
        });
      cacheResetSettled ??= task;
      try {
        await task;
      } finally {
        if (cacheResetSettled === task) cacheResetSettled = null;
      }
    },
    supportsReadCacheReset: true,
    readCacheReady: () => readCacheReady,
    // The Event lane (ADR-0053). An append touches only the Outbox — no journal, no overlay, no recovery
    // pass — so it gates on `localReadReady` (the store is open and its durable schema, Outbox included, is
    // provisioned), NOT on `writeReady`. That is deliberate: an app that instruments its very first paint
    // should not have its telemetry blocked behind the mutation runtime's boot recovery.
    appendEvent: async (stream, payload) => {
      const lane = requireEventLane();
      await localReadReady;
      const result = await lane.appendEvent(stream, payload);
      // Nudge the driver so a fresh event flushes now rather than at the next interval tick — the
      // event-driven path, coalesced exactly like an interval signal (and a no-op when no driver runs).
      eventFlushDriver?.requestPass();
      return result;
    },
    flushEvents: async () => {
      const lane = requireEventLane();
      await localReadReady;
      return lane.flush();
    },
    onOutboxStatus: (listener) => requireEventLane().onOutboxStatus(listener),
    outboxStatus: async () => {
      const lane = requireEventLane();
      await localReadReady;
      return lane.outboxStatus();
    },
    onEventLaneReport: (listener) => requireEventLane().onEventLaneReport(listener),
    // Write-path methods gate on `writeReady` (ADR-0041): each enqueues, drains, or mutates a journal, so
    // none may run before the write runtime + boot recovery have completed. `writeReady` is already resolved
    // on the steady-state client, so these are settled-promise awaits.
    flush: async (table) => {
      await writeReady;
      return mutationRuntime.flush(table);
    },
    reconcile: async (table) => {
      await writeReady;
      return mutationRuntime.reconcile(table);
    },
    retryFailed: async (table) => {
      await writeReady;
      return mutationRuntime.retryFailed(table);
    },
    inspectQuarantinedMutationRetry: async (request) => {
      await writeReady;
      return mutationRuntime.inspectQuarantinedMutationRetry(request);
    },
    retryQuarantinedMutation: async (request) => {
      await writeReady;
      return mutationRuntime.retryQuarantinedMutation(request);
    },
    recoverSending: async (table) => {
      await writeReady;
      return mutationRuntime.recoverSending(table);
    },
    // NIT 7 (ADR-0041): these are READ diagnostics, deliberately UNGATED so they work at `localReadReady`. In
    // the narrow pre-`writeReady` window they may observe pre-recovery `sending` rows (boot recovery lifts
    // `sending → pending`), i.e. the honest current journal state before recovery has run — not a bug.
    readMutationDetails: (table) => mutationRuntime.readMutationDetails(table),
    mutate,
    discardConflict: async (table, entityKey) => {
      await writeReady;
      return mutationRuntime.discardConflict(table, entityKey);
    },
    discardQuarantined: async (table, entityKey) => {
      await writeReady;
      return mutationRuntime.discardQuarantined(table, entityKey);
    },
    // See the `readMutationDetails` note: a read, ungated, so pre-`writeReady` it may show pre-recovery counts.
    diagnostics: async (table) => ({
      mutation: await mutationRuntime.readMutationStats(table),
      // The Event lane's durable state belongs in the store's diagnostics too (ADR-0053 decision 8). It is
      // the BOOLEAN drain signal, not a count: the read is a `LIMIT 1`, so adding it costs nothing even on
      // the export drain's polling loop. Absent when this client has no lane at all.
      ...(eventLane ? { outbox: await eventLane.outboxStatus() } : {}),
    }),
    // The registry-wide mutation-status API (slice 4). Assigned just below the object so it can close over
    // this client's own `subscribeLiveRows` + `pgwasm.query` seams — the SAME factory the worker facade uses.
    mutations: undefined as unknown as MutationsApi<TRegistry>,
    // Inspection surface (see the interface doc): straight through to the underlying store, no journal /
    // overlay involvement. The worker facade runs the identical call inside the worker's own client.
    // `options.blob` is the single-statement COPY form: the bytes are wrapped into the `Blob` pgwasm reads
    // from `/dev/blob` (see {@link toPgwasmQueryOptions}) — a bulk load that needs no transaction around it.
    rawQuery: (sql, params, options) =>
      pgwasm.query(sql, params as unknown[] | undefined, toPgwasmQueryOptions(options)),
    // `rawExec` takes no blob: pgwasm's `exec` runs a multi-statement script through the simple protocol,
    // which has no `/dev/blob` hook — a COPY-from-blob load goes through `rawQuery`/`rawTransaction`.
    rawExec: (sql, options) => pgwasm.exec(sql, withoutCopyBlob(options)),
    // The atomic form of the same surface. `pgwasm.transaction` opens ONE transaction and rolls it back on a
    // throw, so the all-or-nothing guarantee is the store's, not a re-implementation here. An empty list is
    // answered without touching the store at all — an empty transaction would be pure overhead on the single
    // WASM thread (and, in worker mode, would serialise behind whatever else the engine is doing).
    rawTransaction: async (statements, options) => {
      if (statements.length === 0) {
        return [];
      }
      return pgwasm.transaction(async (tx) => {
        const results: Results[] = [];
        for (const statement of statements) {
          // A statement carrying `blob` is a `COPY … FROM '/dev/blob'` bulk load: its bytes become the
          // `Blob` pgwasm reads, for THAT statement only. Every other statement is unaffected.
          results.push(
            await tx.query(
              statement.sql,
              statement.params as unknown[] | undefined,
              toPgwasmQueryOptions(options, statement.blob),
            ),
          );
        }
        return results;
      });
    },
    // @internal: the guarded raw-SQL read the worker host dispatches `guardedQuery` to (ADR-0032 decision 4).
    guardedRawQuery,
    query: (build) => runGuardedQuery(build),
    queryRow: async (build) => {
      const rows = await runGuardedQuery(build);
      return rows[0] ?? null;
    },
    queryRaw: (spec) => runGuardedQuery(spec.build, spec.use),
    queryRawRow: async (spec) => {
      const rows = await runGuardedQuery(spec.build, spec.use);
      return rows[0] ?? null;
    },
    ensureSynced,
    isSynced,
    desync,
    discardEphemeral,
    prepareQuery,
    transaction,
    groupReady: groupReadyForTable,
    hydratingTablesFor,
    // The live-rows seam, now delegated to the shared `LiveQueryManager` (ADR-0040 decision 6) — identical
    // contract to the pre-adoption inline `pgwasm.live.query` seam, but with dedup of identical concurrent
    // subscriptions, keep-alive (`keepAliveMs`), and awaited teardown for free. The manager delivers a diff
    // stream (`deliverInitial` + `deliverDiff`); we fold it back into FULL ordered row arrays with a
    // per-subscription `LiveRowsMaterializer` (the SAME piece `attachSyncClient` uses tab-side), so the
    // public `onRows(rows)` / `initialRows` contract is byte-unchanged — and unchanged rows now keep `===`
    // identity across diffs (a bonus the raw `results.rows` path did not give). Keyless (no `pkColumns`)
    // exactly as the inline seam was: pgwasm's `live.query` + the manager's value-identity diff.
    subscribeLiveRows: async ({ sql, params, fields, use, keepAliveMs }, onRows) => {
      if (resettingReadCache) throw new ReadCacheResetRefusedError("live-reads");
      pendingLiveReads += 1;
      try {
        // Read gate (ADR-0041): do not register a live query before the local-read core has finished (a
        // settled-promise await on the steady-state client — cheap, and stage-2-safe).
        await localReadReady;
        // Render the query safe to materialise: a JOIN with same-named columns fails `live.query`'s
        // temp-view creation (`column "title" specified more than once`) unless every output column has a
        // unique alias. No `fields` → SQL unchanged (the default name-keyed row shape). The wrap stays
        // caller-side (ADR-0040 decision 3): the manager receives POST-WRAP SQL.
        const materialSql = wrapLiveQueryForMaterialization(sql, fields);
        // Keyless materializer (matches the inline seam, which never passed pkColumns): initial rows seed it;
        // each diff folds into a fresh ordered array whose unchanged rows keep their object identity.
        const materializer = new LiveRowsMaterializer<Record<string, unknown>>(undefined);
        const subscription = await liveManager.subscribe(
          { materialSql, params: params as unknown[] },
          {
            // The initial snapshot is returned via `initialRows`, NOT `onRows` (which fires on CHANGES only) —
            // so `deliverInitial` just seeds the materializer; `initialRows` is read from it below.
            deliverInitial: (rows) => {
              materializer.seed(rows);
            },
            deliverDiff: (diff) => {
              onRows(materializer.apply(diff) as never);
            },
          },
          keepAliveMs != null ? { keepAliveMs } : undefined,
        );
        // Seeded synchronously by `deliverInitial` during `subscribe` above.
        const initialRows = materializer.current();
        let unsubscribed = false;
        // The query's lazy relations (guard scan ∪ `use`; the caller's `prepareQuery` already activated them)
        // are surfaced as `lazyTables` for observability — the relations held out of the eager boot set.
        const lazySet = new Set<string>(use ?? []);
        for (const key of findReferencedLazyKeysInSql(sql, lazyGuardIndex)) lazySet.add(key);
        const lazyTables = [...lazySet];
        // Hydration spans EVERY referenced consistency group (eager AND lazy): the tables whose group is not
        // yet caught up at subscribe time. Empty (steady state / sync disabled) → NO `hydrated` promise, so a
        // post-boot subscription pays no extra refresh (exactly today's eager-only behaviour). Otherwise build
        // `hydrated` with rows-before-signal ordering: await the pending groups' catch-up, refresh the live
        // query (the manager's coalesced refresh; its listener delivers the caught-up rows as a diff → onRows,
        // synchronously inside the refresh), THEN resolve — so a UI flipping out of its loading state on this
        // promise can never flash a false empty.
        const hydratingTables = hydratingTablesFor({ sql, ...(use ? { use } : {}) });
        const hydrated =
          hydratingTables.length > 0
            ? Promise.all(hydratingTables.map((table) => groupReadyForTable(table as SyncTableName<TRegistry>)))
                .then(async () => {
                  if (!unsubscribed) await subscription.refresh();
                })
                .catch(() => undefined)
            : undefined;
        return {
          initialRows: initialRows as never,
          unsubscribe: () => {
            unsubscribed = true;
            // Non-blocking for the caller; the manager retains the teardown promise so `dispose()` (called by
            // `stop()`/`destroy()`) awaits it before closing pgwasm (ADR-0040 decision 1 — the close race).
            void subscription.unsubscribe();
          },
          ...(lazyTables.length > 0 ? { lazyTables } : {}),
          ...(hydrated ? { hydrated } : {}),
        };
      } finally {
        pendingLiveReads -= 1;
      }
    },
    // Boot observability (ADR-0034): the finalized report (null before initial sync completes / after an
    // early stop). Resolves from the builder-owned ref this client holds — no round trip in-process.
    bootReport: async () => finalizedBootReport,
    // Live-query diagnostics (ADR-0040 decisions 5 & 6): the in-process client now owns a real manager, so
    // this returns its live snapshot (digests + counts/timings only — never SQL/params/rows).
    liveQueryDiagnostics: async () => liveManager.snapshot(),
    exportStore: async (exportOptions) => {
      // Await engine-ready first (ADR-0035: exports wait out a boot rather than rejecting during it), THEN
      // take the lifecycle slot — a concurrent export/lifecycle op is refused with a typed busy error.
      await ready;
      // Name the backup from the configured plain store PATH (ADR-0036), never the pgwasm instance's
      // resolved dataDir URL — a resolved URL is internal plumbing and must not leak into an artefact name
      // as something to imitate. The store id is the path's last segment (see `deriveStoreId`).
      return lifecycleSlot.run("exportStore", () =>
        performStoreExport(
          {
            pgwasm,
            readMutationStats: () => mutationRuntime.readMutationStats(),
            ...(options.storePath != null ? { storePath: options.storePath } : {}),
          },
          exportOptions,
        ),
      );
    },
    exportDiagnostics: async (exportOptions) => {
      // Same lifecycle discipline as `exportStore` (ADR-0035): await engine-ready first (wait out a boot
      // rather than reject during it), THEN take the single slot so a concurrent export/lifecycle op is
      // refused with a typed busy error. The diagnostic dump runs the live datadir dump on `pgwasm`, then
      // clones it in memory — the live engine every reference here holds is never closed (the addendum's
      // whole reason for the throwaway clone over the abandoned suspend/reopen seam).
      await ready;
      return lifecycleSlot.run("exportDiagnostics", () =>
        performDiagnosticExport(
          {
            pgwasm,
            readMutationStats: () => mutationRuntime.readMutationStats(),
            ...(options.storePath != null ? { storePath: options.storePath } : {}),
          },
          exportOptions,
        ),
      );
    },
    exportData: async (exportOptions) => {
      // Same lifecycle discipline (ADR-0035): await engine-ready first (wait out a boot rather than reject),
      // THEN take the single slot. The DRAIN runs inside the slot (the caller-side placement decision 3
      // makes): flush needs the running engine and is not lifecycle-exclusive, but the artefact must be
      // taken right after the drain, so export owns the store's lifecycle for the whole drain+dump. The
      // `-t` allowlist + enum header are resolved from the registry through the SAME projection the DDL
      // generator uses — never re-derived by string convention.
      await ready;
      return lifecycleSlot.run("exportData", () =>
        performDataExport(
          {
            pgwasm,
            readMutationStats: () => mutationRuntime.readMutationStats(),
            flush: () => mutationRuntime.flush(),
            syncedTableNames: collectDataExportSyncedTableNames(options.registry),
            enumHeaderSql: buildDataExportEnumHeaderSql(options.registry),
            cloneCleanupSql: buildDataExportCloneCleanupSql(options.registry),
            ...(options.storePath != null ? { storePath: options.storePath } : {}),
          },
          exportOptions,
        ),
      );
    },
  };

  // Wire the mutation-status API over this client's shared seams (slice 4): its live-rows seam (over
  // `pgwasm.live` via the manager) and its one-shot `pgwasm.query`. The worker facade wires the SAME factory
  // over the bridge, so `client.mutations` behaves identically in both modes.
  client.mutations = createMutationsApi({
    registry: options.registry,
    subscribeLiveRows: client.subscribeLiveRows,
    query: (sql, params) => pgwasm.query<Record<string, unknown>>(sql, params),
  });

  // ─── ADR-0049 step 11c: FRESH/RESTORE commitment barrier — the LOCAL-INIT MILESTONE, PRE-EXPOSE ──────────
  // This is the earliest airtight local-initialization milestone (the FRESH/RESTORE provenance gate, D7 — NO
  // server): the durable schema and registry reconciliation (and, on a restore boot, recovery + quarantine)
  // have completed, and the drizzle read facade + client are built — the store is proven initialized. If
  // the pre-mint phase machine stood up an uncommitted opfs candidate, run the shared commitment barrier
  // (strictSync → sentinel → opfs-committed) NOW, BEFORE `resolveLocalReadReady()` resolves and the client is
  // handed out. A throw propagates straight out of this async function (exactly as a local-read-core failure
  // does — see `localReadReady`'s no-reject-binding rationale above): the returned promise rejects, the client
  // is NEVER exposed, nothing is published, the `opfs-candidate` record survives, and the next boot's classifier
  // tears the candidate down and rebuilds (invariant 3 — an uncommitted candidate is never exposed to writes).
  // An ADOPTED boot arrives here with the same debt: fold its gate in (kicked off back at the adopt branch, so the
  // meta read overlapped the phases above). Plain assignment, not `||=`: the adopt paths never enter
  // `openOwnedStore`, so the fresh flag is necessarily false whenever the gate ran.
  if (adoptedCommitmentGate) commitmentBarrierPending = await adoptedCommitmentGate;
  if (commitmentBarrierPending) {
    await runFreshCommitmentBarrier(fallbackStorePath, resolveEngineStrictSync(pgwasm));
  }

  // ─── Local-read core complete → resolve `localReadReady`, then run the write/sync tail in the background ──
  // (ADR-0041 Option B.) The durable schema and registry reconciliation are complete, and the drizzle
  // read facade + client are built — cached reads are safe now, with ZERO network. Stamp + resolve
  // `localReadReady`; on a restore boot `writeReady` coincides (recovery + quarantine already ran in the core,
  // before this read exposure — the ADR-0041 invariant). This function then RESOLVES at `localReadReady`.
  bootReportBuilder.setLocalReadReadyMs(performance.now() - bootReportBuilder.bootStartPerf);
  resolveLocalReadReady();
  if (restoreBoot) {
    bootReportBuilder.setWriteReadyMs(performance.now() - bootReportBuilder.bootStartPerf);
    resolveWriteReady();
  }

  // Guard the downstream stages so a tail failure on an UNCONSUMED stage (e.g. `bootSettled` in-process, where
  // only the worker awaits it) never surfaces as an unhandled rejection — a real awaiter still observes it.
  void writeReady.catch(() => undefined);
  void bootSettled.catch(() => undefined);
  void ready.catch(() => undefined);

  // Kick the write/sync tail (background). Its completion is today's full resolution point → `bootSettled`. A
  // tail failure lands AFTER `localReadReady` resolved, so it can no longer reject this function's returned
  // promise (as a pre-ADR-0041 boot failure would); surface it on every still-pending downstream stage instead
  // so their awaiters (a gated write, `ready`, the worker's `bootSettled`) fail loudly rather than hang.
  void runWriteAndSyncTail().then(
    () => {
      resolveBootSettled();
      // Belt-and-braces: if a `disposed` bail returned before the replay, drop the buffer so it cannot leak or
      // keep collecting (steady-state activations go straight through `ensureSynced` once `sync` is wired).
      pendingActivations = null;
      resolveSyncWired();
    },
    (error: unknown) => {
      syncDebug("boot write/sync tail failed after localReadReady", { error });
      // SHOULD-FIX 4: the tail failed at/before sync start, so buffered activations can never be replayed —
      // null the buffer (bounded, no unbounded growth) and name the loss on the debug rail.
      if (pendingActivations != null && pendingActivations.size > 0) {
        syncDebug("boot tail failure dropped buffered activations", { tables: [...pendingActivations] });
      }
      pendingActivations = null;
      // NIT 8: surface a signal beyond the stage rejections — move the runtime to `degraded` so a consumer
      // watching `status`/`onStatusChange` sees the boot failed, not just an awaiter of a stage promise.
      status.phase = "degraded";
      if (isLocalDatabaseError(error)) status.failureKind = "local-database";
      else delete status.failureKind;
      status.lastError = describeErrorChain(error);
      options.onStatusChange?.(status);
      rejectWriteReady(error);
      rejectReady(error);
      rejectBootSettled(error);
      // Unblock any read seam parked on `syncWired` — it will see `sync == null` and fall back to local-only.
      rejectSyncWired(error);
    },
  );

  return client;
}

/**
 * Every persisted subscription key declared by the registry — one per consistency group (ADR-0009
 * decision 2), not per table. Grouped tables share a subscription-state row keyed by their group;
 * ungrouped tables are singleton groups keyed by their own `shapeKey`. Deduped, since several tables
 * collapse onto one group key.
 */
function allGroupSubscriptionKeys<TRegistry extends SyncTableRegistry>(registry: TRegistry): string[] {
  const keys = Object.values(registry)
    .filter((entry) => typeof entry.shape?.shapeKey === "string" && entry.shape.shapeKey.length > 0)
    .map((entry) => entry.consistencyGroup ?? entry.shape!.shapeKey);
  return [...new Set(keys)];
}

async function resetSubscriptionsIfRequested(pgwasm: PgwasmClient | Transaction, keys: string[] | undefined) {
  if (!keys || keys.length === 0) {
    return;
  }

  const uniqueKeys = [...new Set(keys.map((key) => key.trim()).filter((key) => key.length > 0))];

  if (uniqueKeys.length === 0) {
    return;
  }

  // No migrate here: boot provisions the metadata relations unconditionally, before this can run.
  await Promise.all(
    uniqueKeys.map((key) =>
      deleteSubscriptionState({ pg: pgwasm, metadataSchema: DEFAULT_METADATA_SCHEMA, subscriptionKey: key }),
    ),
  );
}

function createDrizzleDatabase<TRegistry extends SyncTableRegistry>(
  client: PgwasmClient,
  schema: RegistryTables<TRegistry>,
) {
  const relations = defineRelations(schema) as RegistryRelations<TRegistry>;

  return drizzle(client, { relations });
}

function buildSchema<TRegistry extends SyncTableRegistry>(registry: TRegistry) {
  return Object.fromEntries(
    Object.entries(registry).map(([key, entry]) => [key, entry.table]),
  ) as RegistryTables<TRegistry>;
}

function buildViews<TRegistry extends SyncTableRegistry>(registry: TRegistry) {
  return Object.fromEntries(
    Object.entries(registry).flatMap(([key, entry]) => (entry.view != null ? [[key, entry.view]] : [])),
  ) as RegistryViews<TRegistry>;
}

/**
 * The tab-side READ handles a worker-attached client exposes (ADR-0032 S2/decision 4): a Drizzle instance
 * plus the registry views. `createSyncClient`'s SAME builders, so a query built on either client compiles
 * identically. The `client` argument is the executor Drizzle runs against:
 * - Omit it (the default `{}` stub) for a BUILD-ONLY instance — Drizzle only compiles to SQL (`.toSQL()`)
 *   and the stub is never invoked; used where execution happens elsewhere (e.g. the live-rows bridge).
 * - Pass a `PgwasmClient`-shaped BRIDGE executor (its `query` routes to the worker's `guardedQuery` RPC) so
 *   that awaiting a builder executes through the bridge and Drizzle's own result mapping (relational/nested
 *   queries included) runs on the tab — the one-shot read path `attachSyncClient` wires (ADR-0032 decision 4).
 */
export function buildRegistryReadHandles<TRegistry extends SyncTableRegistry>(
  registry: TRegistry,
  client: PgwasmClient = {} as PgwasmClient,
): {
  drizzle: PgwasmDatabase<RegistryRelations<TRegistry>>;
  views: RegistryViews<TRegistry>;
  /**
   * A drizzle-database FACTORY over this registry's schema (ADR-0032 decision 4): `(client) => db`, reusing
   * the schema + relations computed ONCE here so a caller can cheaply build additional per-executor databases
   * without recomputing them. `attachSyncClient` uses it to give each `queryRaw`/`queryRawRow` its OWN
   * bridge executor carrying that call's `use` — a scoped db, never a shared mutable stash (no read races).
   */
  drizzleFor: (client: PgwasmClient) => PgwasmDatabase<RegistryRelations<TRegistry>>;
} {
  const drizzleFor = buildRegistryDrizzleFactory(registry);
  return {
    drizzle: drizzleFor(client),
    views: buildViews(registry),
    drizzleFor,
  };
}

/**
 * Compute a registry's Drizzle schema + relations ONCE and return a `(client) => db` factory over them
 * (ADR-0032 decision 4). Splitting this out of {@link buildRegistryReadHandles} lets `attachSyncClient` build
 * one base bridge database plus a fresh per-read database (each over its own executor) without paying the
 * schema/relations construction on every read — only the `client` binding differs between them.
 */
function buildRegistryDrizzleFactory<TRegistry extends SyncTableRegistry>(
  registry: TRegistry,
): (client: PgwasmClient) => PgwasmDatabase<RegistryRelations<TRegistry>> {
  const relations = defineRelations(buildSchema(registry)) as RegistryRelations<TRegistry>;
  return (client) => drizzle(client, { relations });
}
