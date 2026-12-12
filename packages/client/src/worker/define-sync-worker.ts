// The worker entry factory (ADR-0032 S2, decisions 3/4/6/7). `defineSyncWorker` boots ONE sync engine and
// fans it out to N attached tabs over the bridge. The first attach boots the engine by calling the
// unchanged `createSyncClient` (the strongest form of "reuse createSyncClient internals" — the in-process
// boot pipeline runs verbatim, so the unit suite stays its equivalence proof); later attaches join it.
//
// It serves BOTH a native `SharedWorker` (`onconnect`, many ports) and a dedicated `Worker` (one implicit
// port) behind {@link SyncWorkerHost.connect} — the same entry a test drives with a plain `MessageChannel`
// port, so no real Worker is needed to exercise the whole protocol.

import type {
  ResolvedStorageDeclaration,
  SyncRuntimeStatus,
  SyncStorageDeclaration,
  SyncTableName,
  SyncTableRegistry,
  WriteMode,
} from "@pgxsinkit/contracts";
import {
  assertStorageDeclarationCompatible,
  getSyncRegistryStorage,
  isStorageBackend,
  isStorageBuild,
  isStorageDurability,
  isStorageEngineDeclaration,
  resolveStorageDeclaration,
  StorageDeclarationRefusedError,
} from "@pgxsinkit/contracts";
import { type PostgresBuild, type QueryOptions, StorageInUseError } from "@pgxsinkit/pgwasm";
import { drizzleParsers } from "@pgxsinkit/pgwasm/drizzle";

import { type ConvergenceTrigger, createBrowserConvergenceTrigger } from "../convergence";
import { setSyncDebugSink, syncDebug } from "../debug";
import { describeErrorChain } from "../error-chain";
import type { EventLaneOptions } from "../event-lane";
import {
  createPgwasmClient,
  createSyncClient,
  type CreateSyncClientOptions,
  type DataExportOptions,
  type DiagnosticExportOptions,
  type MutationBatchItem,
  type PgwasmClient,
  type QuarantinedMutationRetryPolicy,
  type QuarantinedMutationRetryRequest,
  type RawQueryOptions,
  type RawStatement,
  type StoreExportOptions,
  type SyncClient,
} from "../index";
import { wrapLiveQueryForMaterialization } from "../live-rows-sql";
import { LocalStoreUpgradeRequiredError, type LocalStoreVersionEvent } from "../local-store";
import { createOpfsEffects } from "../opfs-effects";
import { type PlacementProbeResult, probeOpfsSyncAccess } from "../placement-probe";
import { ReadCacheResetRefusedError } from "../read-cache-reset";
import { assertStoreBuild } from "../store-build";
import { createStoreEngineResolver, type StoreEngineFactory, type StoreEngineModuleLoader } from "../store-engine";
import { idbStoreExists, META_STORE_UNAVAILABLE, readStoreMetaRecord, writeStoreMetaRecord } from "../store-meta";
import { readTestStoreMarker, TEST_STORE_BACKEND, type TestStoreMarker } from "../store-path";
import {
  assertSameExecutionLimit,
  type EngineControlMessage,
  type EngineIdentity,
  type ExecutionLimitConfig,
  ExecutionLimitMismatchError,
  executionLimitMismatchToWire,
  ProvisionStalledError,
  provisionStalledToWire,
  readControlEnvelope,
  shouldApplyControlMessage,
  wrapControlEnvelope as controlEnvelope,
} from "./engine-control";
import { createEngineRouter, type EngineRouter, type RouterPort } from "./engine-router";
import { createIdleStoreHandover } from "./idle-store-handover";
import {
  createLiveQueryManager,
  type LiveQueryManager,
  type LiveSubscription,
  validateLiveQueryPolicy,
} from "./live-query-manager";
import {
  type AttachPayload,
  type BootMilestone,
  type BridgeCodec,
  type BridgeEnvelope,
  type BridgeErrorWire,
  type BridgeEvent,
  type BridgePort,
  type BridgeTransferable,
  type ExportArtefactWire,
  type GuardedQueryWireArgs,
  identityCodec,
  isBridgeEnvelope,
  postBridgeMessage,
  type ProvisionPayload,
  type RpcOp,
  type RpcPayload,
  type RpcResultPayload,
  type SetOnlinePayload,
  type SubscribePayload,
  type TokenResponsePayload,
} from "./protocol";
import { decideSwPlacement, type SwPlacementResult } from "./sw-placement";
import { createWorkerTokenCache } from "./token-cache";

// The identity-parser map a guarded bridge read re-applies before executing (ADR-0032 decision 4) is
// `drizzleParsers` from `@pgxsinkit/pgwasm/drizzle`: the SAME map the in-process drizzle session passes into
// `pg.query`, so the listed OIDs (the temporal scalars and arrays, and `numeric[]`) come back as raw STRINGS
// exactly as they do in process. Over the bridge the map is FUNCTIONS (non-serializable), so the attach side
// strips the options down to `rowMode` and this worker re-applies the identical map.

/**
 * Cadence (ms) of the "worker store provision still pending" heartbeat rail line, emitted from the moment a
 * spare provision attempt starts until it settles. Diagnosability only — no policy hangs off it (the bound is
 * `provisionAdoptionBudgetMs`): it is what turns a silent stall into a visible one on the rail.
 */
const PROVISION_PENDING_HEARTBEAT_MS = 5_000;

export interface DefineSyncWorkerOptions<TRegistry extends SyncTableRegistry> {
  /**
   * The sync registry — imported as CODE by the worker file, never cloned into it (ADR-0032 decision 4).
   * When {@link resolveRegistry} is also given this is the DEFAULT (used when the attach carries no role
   * or an unknown one).
   */
  registry: TRegistry;
  /**
   * Resolve the registry to boot from the attach's `config.role` (ADR-0032 S3). A single worker file can
   * bake BOTH role variants (e.g. the board's admin/member registries — same TS shape, different write
   * capability) and pick per-attach, which the spare flow needs: the spare is provisioned role-agnostic
   * (before the user is known) and the role is only settled at claim/attach. Returns `undefined` to fall
   * back to {@link registry}.
   */
  resolveRegistry?: (role: string | undefined) => TRegistry | undefined;
  /**
   * How the worker creates its raw pgwasm store (provision + fresh-attach paths). Defaults to
   * {@link createPgwasmClient}, which loads pgwasm's own boot assets — in a browser worker those hit the
   * same-origin HTTP cache the tab's login-screen warm already primed (ADR-0032 S3). Injected in tests.
   * Takes a plain store PATH (ADR-0036); the internal `backendOverride` is the test lane's memory selection.
   */
  createStore?: (storePath: string, backendOverride?: "memory") => Promise<PgwasmClient>;
  /**
   * The Postgres build this worker's stores run on: the boot's own mint, the provision mint and every spare
   * mint (never on the wire — code cannot cross it). Defaults to `cBuild`. Pass `createCBuild({ assets })` to
   * boot over assets warmed in the worker. It must be the registry's declared `storage.build` (default
   * `"c"`, ADR-0063): a mismatch throws `StorageBuildMismatchError` before any store is touched. A store a
   * {@link createStore} factory returns is checked against its own `pg.build` the same way.
   */
  build?: PostgresBuild;
  /**
   * How this scope imports a DECLARED store-engine module (ADR-0050 addendum 2026-09-08). Defaults to the
   * scope's own dynamic `import()`; injected by a unit test that has no module to load. It is consulted
   * only when the store's bound declaration carries `storage.engine`, and never for the built-in store.
   */
  loadStoreEngineModule?: StoreEngineModuleLoader;
  /** The pgxsinkit control plane — subscribe, token re-mint, convergence barrier (ADR-0055). */
  controlPlaneUrl: string;
  /** The edge that serves durable-streams reads. */
  streamBaseUrl: string;
  batchWriteUrl: string;
  /** Receipt contract for newly authored mutations. Persisted intents retain their original contract. */
  mutationReceipts?: "v1";
  /** Static headers on every read + write request (e.g. a gateway `apikey`). See `createSyncClient`. */
  requestHeaders?: Record<string, string>;
  /** Write-only headers merged over {@link requestHeaders} (e.g. region/DB-affinity). See `createSyncClient`. */
  writeRequestHeaders?: Record<string, string>;
  /** Default plain store PATH (ADR-0036) if the first attach carries none — a name, not a storage URL. */
  storePath?: string;
  maxMutationAttempts?: number;
  syncEnabled?: boolean;
  /**
   * The **Event lane**'s ingestion endpoint (ADR-0053 decision 3). Omit it and the worker derives it from
   * {@link batchWriteUrl} (`…/api/mutations` → `…/api/events`). See `createSyncClient`'s `batchEventUrl`.
   */
  batchEventUrl?: string;
  /**
   * The Event lane's client-level flush policy (ADR-0053): batch caps, the fallback interval, backoff, the
   * acked ledger's retention (ADR-0060), and per-Event-stream overrides. A worker-ENTRY option, never an
   * attach option — flush cadence is one engine-wide policy, and the Outbox it drains is shared by every
   * attached tab.
   */
  events?: EventLaneOptions;
  /** Authorize scoped quarantine retries for the worker's persisted candidate and optionally provide a preview. */
  allowQuarantinedMutationRetry?: QuarantinedMutationRetryPolicy<SyncTableName<TRegistry>>;
  /**
   * How close to expiry (ms) a cached token may be before a read/write that needs it triggers a pull
   * broadcast (ADR-0032 decision 3). Default 30s — comfortably ahead of a long-poll cycle.
   */
  tokenExpiryMarginMs?: number;
  /**
   * The worker's own convergence cadence (ms) — the interval trigger FALLBACK only. Local writes
   * flush immediately via the event-driven `requestPass` seam and tab `wake` signals, so this
   * interval exists purely for retry/recovery sweeps; each idle pass still costs real worker CPU
   * (`flush` + `reconcile` queries). Default 15000.
   */
  convergenceIntervalMs?: number;
  /**
   * The opt-in engine-construction EXECUTION LIMIT (ADR-0049 D5), threaded into the ROUTER when this
   * SharedWorker lands in `elected-worker` placement (router-only mode). DISABLED by default (`undefined` /
   * absent `maxDispatchMs`) — no finite worst-case query duration exists, so an absent limit means the router
   * forwards no probe and queries run unbounded; enabling it is a deliberate consumer choice.
   * Elected placement ONLY: on SW-direct (`shared-worker`) the engine home is in-scope and there is no control
   * channel to probe, so an enabled value is rejected as unsupported before engine boot.
   */
  executionLimit?: ExecutionLimitConfig;
  /**
   * How long an attach may wait for the engine's IN-FLIGHT spare provision (ADR-0032 decision 5) before it
   * fails typed with {@link ProvisionStalledError} instead of waiting. Measured from the provision attempt's
   * START, not from the attach — a tab attaching late inherits however much of the budget the spare has
   * already burned. The stalled attempt is LEFT RUNNING (an in-flight OPFS/IDB store open cannot be safely
   * abandoned — a second open against the same store is an ownership conflict), so a later attach still
   * ADOPTS it if it completes; refusing costs at most one extra initdb, never data (the spare is schemaless
   * and holds no writes). Default 20000. `Number.POSITIVE_INFINITY` restores the unbounded wait (NOT
   * recommended: a stalled spare then hangs every attach forever). Must be > 0 — anything else throws at
   * construction. This bounds the ACCELERATOR only; nothing is inferred from it about engine liveness
   * (ADR-0049 D5's refusal of timing-based engine-death detection is unchanged).
   */
  provisionAdoptionBudgetMs?: number;
  /** Injected transport binder. Defaults to auto-detecting the SharedWorker/dedicated-worker global scope. */
  installGlobal?: boolean;
  /** Injected codec (ADR-0032 S2 §1). Defaults to the v1 identity codec. */
  codec?: BridgeCodec;
  /**
   * A raw pgwasm the worker uses instead of creating its own (forwarded to `createSyncClient`'s
   * {@link CreateSyncClientOptions.precreatedPgwasm}) — the client still applies schema/reconcile. In a
   * browser worker the store is minted internally (`storePath`); this is the seam for a prepopulated store in
   * tests, and the future spare-worker claim (ADR-0032 decision 5).
   */
  precreatedPgwasm?: CreateSyncClientOptions<TRegistry>["precreatedPgwasm"];
  /** A fully-provisioned pgwasm (forwarded to {@link CreateSyncClientOptions.pgwasmInstance}; caller owns schema). */
  pgwasmInstance?: CreateSyncClientOptions<TRegistry>["pgwasmInstance"];
  /**
   * App-level schema prep run IN THE WORKER, against the engine's own local store, BEFORE the registry
   * schema exec — forwarded verbatim to {@link CreateSyncClientOptions.prepareLocalDbBeforeSchema}, same
   * timing as the in-process client. This is a worker-ENTRY option (baked into the worker file as code),
   * NOT an attach option: the hook is a function and functions cannot cross the bridge, so a tab can never
   * supply it — the worker owns it. Use it for DDL that must precede the registry's local tables (extensions,
   * a bespoke schema search_path). On a fresh store the registry-derived local tables do NOT yet exist when
   * this runs (that ordering is what distinguishes it from {@link prepareLocalDbAfterSchema}).
   *
   * Runs on the storePath, {@link precreatedPgwasm}, and restore boots; SKIPPED entirely on the
   * {@link pgwasmInstance} path (the caller owns schema/prepare/reconcile there). On a restore boot it still
   * runs, but the store already carries the registry tables from the backup's datadir, so the "tables absent"
   * invariant does not hold there.
   */
  prepareLocalDbBeforeSchema?: CreateSyncClientOptions<TRegistry>["prepareLocalDbBeforeSchema"];
  /**
   * App-level schema prep run IN THE WORKER, against the engine's own local store, AFTER the registry schema
   * exec — forwarded verbatim to {@link CreateSyncClientOptions.prepareLocalDbAfterSchema}, same timing as the in-process
   * client. Like {@link prepareLocalDbBeforeSchema} this is a worker-ENTRY option, never an attach option (the
   * tab never sees it — functions cannot cross the bridge). Use it for app-level indexes, views, or migrations
   * that depend on the registry's local tables, which DO exist by the time this runs.
   *
   * Runs on the storePath, {@link precreatedPgwasm}, and restore boots; SKIPPED entirely on the
   * {@link pgwasmInstance} path (the caller owns schema/prepare/reconcile there).
   */
  prepareLocalDbAfterSchema?: CreateSyncClientOptions<TRegistry>["prepareLocalDbAfterSchema"];
  /**
   * Bounded zero-subscriber keep-alive for the live-query manager (ADR-0040 decision 4). When an entry's last
   * subscriber leaves, a nonzero effective keep-alive retains its pgwasm registration + diff state for a grace
   * period so a matching resubscribe (e.g. a re-mounted route across tabs) reuses it verbatim — no ~400 ms
   * re-materialization. Bounded by explicit budgets; DEFAULTS OFF (`defaultKeepAliveMs: 0` → tear a query
   * down the instant its last consumer leaves). The 0 default is justified: a retained entry STILL pays a
   * full SQL rerun + diff on every dependent write — pgwasm live queries cannot be paused — so retention
   * only pays off for a genuinely hot, re-mounted query, and the default keeps worker memory bounded with
   * no surprise standing SQL reruns.
   */
  liveQueries?: {
    /** Baseline retention (ms) for a zero-subscriber entry; floored by each subscriber's own hint. Default 0. */
    defaultKeepAliveMs?: number;
    /** Max simultaneously-retained (zero-subscriber) entries — LRU-evicted past this. Default 16. */
    maxRetainedQueries?: number;
    /** Max total rows across all retained entries — LRU-evicted past this. Default 50_000. */
    maxRetainedRows?: number;
  };
}

/** The worker-side host: attach ports, await the boot, and (for tests) tear down. */
export interface SyncWorkerHost<TRegistry extends SyncTableRegistry> {
  /** Bind a transport port (a SharedWorker connection, the dedicated-worker `self`, or a test channel port). */
  connect: (port: BridgePort) => void;
  /** Resolves with the booted in-process engine once the first attach's `createSyncClient` completes. */
  whenBooted: () => Promise<SyncClient<TRegistry>>;
  /** Detach every port and stop the underlying client — for tests and dedicated-worker teardown. */
  close: () => Promise<void>;
}

interface LiveSub {
  // The manager-owned handle: `unsubscribe()` (awaited teardown, tracked inside the manager — ADR-0040
  // decision 1) and a coalesced `refresh()` the hydration chain drives.
  subscription: LiveSubscription;
  port: BridgePort;
}

/**
 * Build a worker host over the given engine config. In a real worker file the consumer calls this at module
 * top level and it auto-binds the global scope; a test constructs it and drives {@link SyncWorkerHost.connect}.
 */
export function defineSyncWorker<const TRegistry extends SyncTableRegistry>(
  options: DefineSyncWorkerOptions<TRegistry>,
): SyncWorkerHost<TRegistry> {
  // Fail at construction, not first subscribe, on a bad keep-alive policy (ADR-0040 decision 4 — bounded).
  validateLiveQueryPolicy(options.liveQueries);
  const codec = options.codec ?? identityCodec;
  const tokenExpiryMarginMs = options.tokenExpiryMarginMs ?? 30_000;
  const convergenceIntervalMs = options.convergenceIntervalMs ?? 15_000;
  // The spare-store adoption budget (see the option's doc): the bound on how long an attach waits for an
  // in-flight provision. Validated here — a non-positive/NaN budget would refuse every attach that met a
  // pending spare, so it fails at construction rather than at the first sign-in.
  const provisionAdoptionBudgetMs = options.provisionAdoptionBudgetMs ?? 20_000;
  if (!(provisionAdoptionBudgetMs > 0)) {
    throw new Error(
      `[pgxsinkit] provisionAdoptionBudgetMs must be > 0 (got ${String(options.provisionAdoptionBudgetMs)}); it ` +
        "bounds how long an attach waits for an in-flight spare provision. Use Number.POSITIVE_INFINITY for the " +
        "unbounded wait.",
    );
  }
  // ADR-0049 D1: the placement probe's OPFS grant for THIS SharedWorker lifetime. Set true only by a GRANTED
  // `shared-worker` (SW-direct) probe, so both the provision-mint (default `createStore` factory) and the boot
  // create (below) resolve the OPFS-repacked backend. False is the honest capability-absence invariant — the
  // engine home in this scope opens IDBFS: the registry-declared `backend: "idbfs"` mode (no probe ran), or a
  // capability-absence fallback (every home's probe denied / the OPFS API absent). Read at CALL time — every mint
  // that consults it runs only after a port has connected, and connections are gated on the resolved placement.
  let placementOpfsAccess = false;
  // ADR-0049 D1/D12: the verbatim reason this scope's engine opened IDBFS while OPFS was CAPABLE (a fallback,
  // not the declared-idbfs mode). Set alongside `placementOpfsAccess = false` by the bootstrap's capability-absence
  // fallback outcome; threaded into the boot's `storageFallbackReason`. Absent for a granted opfs boot AND for the
  // declared `backend: "idbfs"` mode (that is the contract, not a fallback — no reason to report).
  let placementFallbackReason: string | undefined;
  // ADR-0049 decision 12 (diagnostics): the resolved engine home for THIS SharedWorker scope, threaded into the
  // boot's {@link BootReport} (`engineHome`). Set alongside `placementOpfsAccess` when the placement decision
  // resolves. Both the SharedWorker and an elected dedicated-engine worker run the probe; only a plain test/Node
  // scope that has no browser placement omits `engineHome`.
  let placementEngineHome: SwPlacementResult["engineHome"] | undefined;
  // ADR-0049 step 10b (bug fix — elected engine self-probe): the boot's OPFS grant may be decided ASYNCHRONOUSLY
  // (the SharedWorker placement decision, or — for the elected DEDICATED engine — that scope's own OPFS probe).
  // Both resolve BEFORE the first attach in practice, but the elected engine's probe races the incoming
  // `connect-port` pipe, so `boot()` AWAITS this gate before reading `placementOpfsAccess`/`placementEngineHome` —
  // guaranteeing the grant is threaded into the boot options (invariant 8: probed per boot, never assumed). Opened
  // by {@link bootstrapWorkerScope}'s `onPlacement` (SharedWorker decision OR dedicated-engine probe OR the plain
  // test/Node scope's immediate settle); opened immediately when no global bootstrap runs (`installGlobal:false`).
  let openPlacementGate!: () => void;
  const placementGate = new Promise<void>((resolve) => {
    openPlacementGate = resolve;
  });
  // ─── The store's BOUND storage declaration (ADR-0050) ────────────────────────────────────────────
  // Bound at the FIRST provision/attach payload: the registry-attached static declaration is authoritative,
  // the payload's wire declaration fills the silent fields, capability defaults close the rest. Immutable for
  // the engine's lifetime — a later payload whose explicit field disagrees is refused typed (the handlers ack
  // the `StorageDeclarationRefusedError` through `serializeError`, so the tab rebuilds it by name).
  let engineStorage: ResolvedStorageDeclaration | undefined;
  const bindEngineStorage = (wire: SyncStorageDeclaration | undefined): void => {
    if (engineStorage === undefined) {
      engineStorage = resolveStorageDeclaration(getSyncRegistryStorage(options.registry), wire);
    } else {
      assertStorageDeclarationCompatible(engineStorage, wire);
    }
  };
  // Durability (ADR-0047) comes from the bound declaration. The provision/spare mint does not run through
  // `createSyncClient` (which resolves it for the boot create), so resolve it here — AT MINT TIME, after the
  // provision payload bound the declaration (a construction-time constant could never see a wire declaration).
  const currentDurability = () =>
    engineStorage?.durability ?? getSyncRegistryStorage(options.registry)?.durability ?? "relaxed";
  // The declared build (ADR-0063), read at mint time for the same reason as durability.
  const currentBuild = () => engineStorage?.build ?? getSyncRegistryStorage(options.registry)?.build ?? "c";
  const builtInCreateStore: StoreEngineFactory =
    options.createStore ??
    ((storePath: string, backendOverride?: "memory") =>
      createPgwasmClient(storePath, {
        ...(backendOverride ? { backendOverride } : {}),
        // The worker's build, checked against the declaration before the mint touches a store.
        ...(options.build ? { build: options.build } : {}),
        declaredBuild: currentBuild(),
        buildCheckSite: "defineSyncWorker",
        durability: currentDurability(),
        // SW-direct placement grant (ADR-0049 D1): a spare minted in-scope opens OPFS-repacked, matching the boot.
        ...(placementOpfsAccess ? { hasOpfsSyncAccess: true } : {}),
      }));
  // The DECLARED store engine (ADR-0050 addendum 2026-09-08). A store whose bound declaration carries
  // `storage.engine` is minted by THAT module, not by the built-in factory — generically: the toolkit
  // imports a module URL and calls its `createStore`, and knows nothing else about the engine behind it.
  // Resolved per module URL and memoized (rejections included) for this scope's lifetime.
  const resolveStoreEngine = createStoreEngineResolver(options.loadStoreEngineModule);
  // Read at MINT time, never at construction: the declaration arrives on the first provision/attach payload,
  // long after this closure is built, and it is immutable once bound — so every mint of this store resolves
  // the same engine. A declared module that will not load or exports no factory throws LOUDLY here; it never
  // degrades to the built-in store, which would report a healthy engine for one that never ran.
  // Every store this factory returns is checked against the declared build (ADR-0063) on its own `pg.build`:
  // a caller's `createStore` or a declared engine module may run any build, whatever `options.build` says.
  const createStore: StoreEngineFactory = async (storePath, backendOverride) => {
    const declaredEngine = engineStorage?.engine?.module;
    let store: PgwasmClient;
    if (declaredEngine === undefined) {
      store = await builtInCreateStore(storePath, backendOverride);
    } else {
      const factory = await resolveStoreEngine(declaredEngine);
      syncDebug("worker store engine declared", { storePath, module: declaredEngine });
      store = await factory(storePath, backendOverride);
    }
    try {
      assertStoreBuild(currentBuild(), store.build, "createStore");
    } catch (error) {
      // Refused before any use: release the store's handles (an OPFS store holds exclusive ones) and propagate.
      await store.close().catch(() => undefined);
      throw error;
    }
    return store;
  };
  // A testing acknowledgment (ADR-0036) spread into THIS worker's options — needed when a test injects a
  // non-persistent BYO store (`precreatedPgwasm` / `pgwasmInstance` / a memory-returning `createStore`),
  // which `createSyncClient` would otherwise refuse. Forwarded to the boot below. A browser worker never
  // sets it; a memory selection carried on the attach wire wins over it.
  const workerTestMarker = readTestStoreMarker(options);

  const ports = new Set<BridgePort>();
  const attachedPorts = new Set<BridgePort>();
  let inFlightRpcCount = 0;
  const liveSubs = new Map<string, LiveSub>();
  // The live-query lifecycle (pgwasm registration, diff listener, and the ADR-0040 decision-1 awaited-teardown
  // set) lives in a single manager owned per engine. Created lazily on first subscribe because it needs the
  // booted client's `live` namespace (`active.pgwasm.live`); the worker never restarts its engine in place
  // (ADR-0040 decision 7), so one manager serves the host's whole lifetime. `close()` disposes it.
  let liveManager: LiveQueryManager | null = null;
  let resettingReadCache = false;
  let readCacheResetTask: Promise<void> | null = null;
  let readCacheGeneration = 0;
  const ensureLiveManager = (active: SyncClient<TRegistry>): LiveQueryManager =>
    (liveManager ??= createLiveQueryManager({
      live: active.pgwasm.live,
      ...(options.liveQueries ? { policy: options.liveQueries } : {}),
    }));
  // Subscribes that have entered `handleSubscribe` but not yet reached `liveSubs.set` (they are mid-await on
  // prepareQuery / hydration / manager setup). Registered SYNCHRONOUSLY at entry, keyed by `queryId`, so an
  // `unsubscribe`/`detach` arriving during those awaits can mark the pending subscribe CANCELLED — otherwise
  // it would finish and store a subscription for an already-gone port, escaping the awaited-teardown boundary
  // (ADR-0040 decision 1). Removed in `handleSubscribe`'s finally.
  const pendingSubscribes = new Map<string, { port: BridgePort; cancelled: boolean }>();
  // Host shutdown state (ADR-0040 decision 1 — the pending-before-manager close race). `close()` flips
  // `closing` and awaits every in-flight `handleSubscribe` task BEFORE disposing the manager, so a subscribe
  // still mid-await when close begins can neither create a registration afterwards (it early-bails on
  // `closing`) nor escape the awaited-teardown boundary. `inFlightSubscribes` holds each whole-call task.
  let closing = false;
  const inFlightSubscribes = new Set<Promise<void>>();
  // One stable, opaque diagnostics scope per bridge port (ADR-0040 decision 5) — so a snapshot's `scopeCount`
  // reads as the distinct-tab count. Never part of the fingerprint; a lazy per-port counter.
  const portScopes = new WeakMap<BridgePort, string>();
  let nextScopeId = 0;
  const scopeForPort = (port: BridgePort): string => {
    let scope = portScopes.get(port);
    if (scope === undefined) {
      scope = `port-${nextScopeId++}`;
      portScopes.set(port, scope);
    }
    return scope;
  };

  // ─── Pre-spawned (schemaless) store — the spare flow (ADR-0032 decision 5) ────────────────────────
  // A `provision` mints the raw pgwasm (initdb only) and holds it idle here; the first real `attach`
  // adopts it as `precreatedPgwasm` (the client still runs schema/journal recovery/reconcile). Provision
  // is role-agnostic — the registry is chosen at attach — so the same warmed store serves either role.
  // `stamp` carries the spare's create timing (ADR-0034): a boot adopting this store reports the initdb cost
  // as `BootReport.provision` (with `phases.pgwasmCreateMs = null`) instead of timing a create it never ran.
  let provisioned: {
    storePath: string;
    pgwasm: Promise<PgwasmClient>;
    stamp: Promise<{ initdbMs: number; provisionReadyAt: number }>;
  } | null = null;
  // A provision request performs a bounded authority read before it may mint. An attach that arrives during
  // that read waits for the attempt to settle, then either adopts the minted store or runs the ordinary boot
  // path. This keeps provision a pure accelerator without racing a replacement underneath live deletion.
  // That wait is BOUNDED by `provisionAdoptionBudgetMs` (see `boot`), so a spare whose create never settles
  // refuses the attach typed instead of hanging it — hence the start stamp, the settlement flag, and the
  // attempt's store path tracked alongside the promise.
  let provisionAttempt: Promise<void> | null = null;
  /** `nowStamp()` at which the current {@link provisionAttempt} was created — the budget's origin. */
  let provisionAttemptStartedAt = 0;
  /** Whether {@link provisionAttempt} is still in flight (settlement is observed, never inferred from timing). */
  let provisionAttemptPending = false;
  /** The store path the current attempt is minting — what a refusal reports, resolved before any boot runs. */
  let provisionAttemptStorePath = "";
  /** The "still pending" heartbeat's handle; cleared the moment the attempt settles (never outlives it). */
  let provisionHeartbeat: ReturnType<typeof setInterval> | null = null;

  // ─── Outbound-convergence gate — the tab's Offline toggle over the bridge (ADR-0032 S3) ───────────
  // Browser connectivity belongs to the engine realm, so no tab can leave stale connectivity behind.
  // The explicit app toggle also gates automatic passes. Both mutation and Event drivers subscribe here.
  let convergenceSuppressed = false;
  const convergenceWakeups = new Set<() => void>();
  const wakeConvergence = () => {
    for (const onSignal of convergenceWakeups) onSignal();
  };
  const baseTrigger = createBrowserConvergenceTrigger({ intervalMs: convergenceIntervalMs });
  const gatedTrigger: ConvergenceTrigger = {
    subscribe: (onSignal) => {
      convergenceWakeups.add(onSignal);
      const unsubscribe = baseTrigger.subscribe(onSignal);
      return () => {
        convergenceWakeups.delete(onSignal);
        unsubscribe();
      };
    },
    shouldConverge: () => !convergenceSuppressed && baseTrigger.shouldConverge(),
  };

  // ─── The single auth token cache + pull mechanism (ADR-0032 decision 3) ──────────────────────────
  const tokenCache = createWorkerTokenCache({
    marginMs: tokenExpiryMarginMs,
    broadcastRequest: (requestId) => {
      syncDebug("worker token pull broadcast", { requestId, tabs: ports.size });
      broadcast("token-request", { requestId });
    },
  });
  const getWorkerAuthToken = () => tokenCache.getToken();

  // ─── The broadcast event channel (ADR-0032 decision 7) ───────────────────────────────────────────
  const seenReadyGroups = new Set<string>();
  const broadcast = (type: BridgeEnvelope["type"], payload: unknown) => {
    for (const port of ports) postBridgeMessage(port, codec, type, payload);
  };
  const broadcastEvent = (event: BridgeEvent) => broadcast("event", event);

  // ─── Debug-rail buffer + replay (ADR-0034) ───────────────────────────────────────────────────────
  // The engine boots on the first ATTACH, but the front half of boot (provision, and the boot rail's
  // schema/journal/reconcile lines) can be emitted before any debug-enabled tab is listening — so they
  // vanished. Install the sink at construction (not at boot) into a bounded ring buffer, so the whole boot
  // is captured from worker start; the buffer is REPLAYED (marked `[replay]`) to the first attach, while the
  // back half streams live over the bridge. Bounded so a long-lived worker never grows the buffer unbounded.
  const RAIL_BUFFER_MAX = 500;
  const railBuffer: Array<{ stamp: number; line: string; data?: Record<string, unknown> }> = [];
  let railReplayed = false;
  setSyncDebugSink((line, stamp, data) => {
    if (railBuffer.length >= RAIL_BUFFER_MAX) railBuffer.shift();
    railBuffer.push({ stamp, line, ...(data ? { data } : {}) });
    broadcastEvent({ kind: "debug", stamp, line, ...(data ? { data } : {}) });
  });
  const nowStamp = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  // Replay the pre-attach rail buffer to the first attaching port. Taken as a snapshot BEFORE this attach's
  // boot runs, so the boot's own lines (which stream live to this now-connected port) are never doubled.
  const replayRailBufferTo = (port: BridgePort) => {
    if (railReplayed) return;
    railReplayed = true;
    const buffered = [...railBuffer];
    postBridgeMessage(port, codec, "event", {
      kind: "debug",
      stamp: nowStamp(),
      line: `[replay] replaying ${buffered.length} buffered rail line(s)`,
    } satisfies BridgeEvent);
    for (const entry of buffered) {
      postBridgeMessage(port, codec, "event", {
        kind: "debug",
        stamp: entry.stamp,
        line: `[replay] ${entry.line}`,
        ...(entry.data ? { data: entry.data } : {}),
      } satisfies BridgeEvent);
    }
  };

  // ─── The started-state snapshot (ADR-0059) ───────────────────────────────────────────────────────
  // `client.isSynced` is a SYNCHRONOUS peek, so a tab cannot RPC for it. The worker therefore asks ITS OWN
  // CLIENT — `isSynced(key)` for every key of the booted registry — and pushes the result; the tab answers
  // out of that cache, so its answer is whatever the in-process client would have said. Faithful by
  // construction: the promoted-group case (started from boot while its subscribe still retries), the
  // sync-pending window and ADR-0021's sync-disabled clause all come along for free, and none of it is
  // re-derived from the strictly weaker per-group catch-up readiness. Keyed by TABLE, so the tab needs no
  // table→group mapping. `lastSyncedSnapshot` dedupes the broadcast — a recompute is cheap (the registry is
  // small), an event for an unchanged answer is not.
  let lastSyncedSnapshot: Record<string, boolean> | null = null;
  const computeSyncedSnapshot = (active: SyncClient<TRegistry>): Record<string, boolean> => {
    const snapshot: Record<string, boolean> = {};
    for (const key of Object.keys(bootedRegistry ?? options.registry)) {
      snapshot[key] = active.isSynced(key as SyncTableName<TRegistry>);
    }
    return snapshot;
  };
  const sameSnapshot = (a: Record<string, boolean>, b: Record<string, boolean>): boolean => {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => a[key] === b[key]);
  };
  /** Recompute and broadcast the snapshot when (and only when) the answer changed. A no-op before boot. */
  const publishSyncedIfChanged = (): void => {
    const active = client;
    if (active == null) return;
    const snapshot = computeSyncedSnapshot(active);
    if (lastSyncedSnapshot != null && sameSnapshot(lastSyncedSnapshot, snapshot)) return;
    lastSyncedSnapshot = snapshot;
    broadcastEvent({ kind: "synced", tables: snapshot });
  };

  const emitStatus = (status: SyncRuntimeStatus) => {
    broadcastEvent({ kind: "status", status });
    // Derive a per-group `groupReady` event for each group that newly reached ready, so a tab gets both the
    // status snapshot (`status.groups`) and a discrete edge to await (ADR-0032 decision 6/7).
    const groups = status.groups ?? {};
    for (const groupKey of seenReadyGroups) {
      if (groups[groupKey] !== true) seenReadyGroups.delete(groupKey);
    }
    for (const [groupKey, ready] of Object.entries(groups)) {
      if (ready && !seenReadyGroups.has(groupKey)) {
        seenReadyGroups.add(groupKey);
        broadcastEvent({ kind: "groupReady", groupKey });
      }
    }
    // A status transition accompanies every group-readiness edge and the sync-pending→wired crossing, so the
    // started state can have moved (ADR-0059). Deduped, so a status change that moved nothing posts nothing.
    publishSyncedIfChanged();
  };

  // ─── Engine boot — reuse createSyncClient verbatim (ADR-0032 decision 1/4) ────────────────────────
  let client: SyncClient<TRegistry> | null = null;
  let bootPromise: Promise<SyncClient<TRegistry>> | null = null;
  let idleStoreHandover: ReturnType<typeof createIdleStoreHandover>;
  // The role the engine actually booted with (from the FIRST attach's config). Later attaches compare
  // their requested role against this and get a warning on mismatch (ADR-0032 FIX 5) — never a reject.
  let bootedRole: string | undefined;
  // The registry the engine actually booted with — `options.registry`, or the role variant `resolveRegistry`
  // picked (ADR-0032 S3). The started-state snapshot (ADR-0059) enumerates THIS registry's keys, so a
  // role-selected variant reports its own relations rather than the default's.
  let bootedRegistry: TRegistry | null = null;
  // The engine's `ready` is monotonic: once its initial sync lands it stays resolved even if the phase
  // later degrades. A tab attaching AFTER that moment must still get a resolved `ready`, so track whether
  // it has fired and tell the ack (ADR-0032 FIX 3).
  let engineReadyFired = false;
  let resolveBooted!: (client: SyncClient<TRegistry>) => void;
  const bootedPromise = new Promise<SyncClient<TRegistry>>((resolve) => {
    resolveBooted = resolve;
  });

  // ─── Boot milestone bridge (ADR-0041 stage 2) ────────────────────────────────────────────────────
  // One engine crosses each background boot stage once. Broadcast a one-shot `milestone` as it crosses
  // `writeReady`/`bootSettled` (or a `milestone-error` if the tail rejects the stage), and FOLD the current
  // set into every `attach-ack` so a tab that attached after a stage fired resolves it from the ack. The
  // ack itself fires AT `localReadReady` (the Option B contract), so that stage needs no milestone. Wired
  // exactly once off the booted client's stage promises (`milestonesWired`), then driven purely by them.
  const milestones = { writeReady: false, bootSettled: false };
  const stageErrors: {
    writeReady?: BridgeErrorWire;
    bootSettled?: BridgeErrorWire;
  } = {};
  let milestonesWired = false;
  const markMilestone = (stage: BootMilestone) => {
    if (milestones[stage]) return;
    milestones[stage] = true;
    broadcastEvent({ kind: "milestone", stage });
    // `bootSettled` is the background tail's completion — sync START done, so a promoted lazy-persistent
    // group is now started and every buffered activation has been replayed (ADR-0041/ADR-0021). That is a
    // started-state edge no status transition is guaranteed to carry, so publish here too (ADR-0059).
    // `failMilestone` needs no counterpart: a tail that failed never wired sync, so nothing started.
    publishSyncedIfChanged();
  };
  const failMilestone = (stage: BootMilestone, error: unknown) => {
    if (stageErrors[stage]) return;
    const serialized = serializeError(error);
    stageErrors[stage] = serialized;
    broadcastEvent({ kind: "milestone-error", stage, error: serialized });
  };
  // Attach-ack fold fields for a LATE attach — the milestones/failures already crossed at ack time.
  const milestoneAckFields = () => ({
    ...(milestones.writeReady ? { writeReady: true as const } : {}),
    ...(milestones.bootSettled ? { bootSettled: true as const } : {}),
    ...(stageErrors.writeReady ? { writeReadyError: stageErrors.writeReady } : {}),
    ...(stageErrors.bootSettled ? { bootSettledError: stageErrors.bootSettled } : {}),
  });

  const boot = async (attach: AttachPayload): Promise<SyncClient<TRegistry>> => {
    await placementGate;
    // Provision owns no recovery policy, and it is a pure ACCELERATOR — so this attach waits for an in-flight
    // attempt only within `provisionAdoptionBudgetMs`, counted from the ATTEMPT's start (a late attach inherits
    // the burned budget). A declined/settled attempt leaves `provisioned` null and this attach continues through
    // createSyncClient's full phase machine; a spare whose create never settles instead REFUSES this attach typed
    // (`ProvisionStalledError`), so the host can rebind to a fresh store rather than wait forever. The stalled
    // attempt is deliberately left running — an in-flight store open cannot be safely abandoned (a second open is
    // an ownership conflict) — and a later attach still adopts it if it completes. Nothing here infers engine
    // death from elapsed time (ADR-0049 D5 unchanged); it bounds the accelerator only.
    const pendingAttempt = provisionAttempt;
    if (pendingAttempt !== null) {
      const startedAt = provisionAttemptStartedAt;
      const remainingMs = Math.max(0, provisionAdoptionBudgetMs - (nowStamp() - startedAt));
      if (Number.isFinite(remainingMs)) {
        // A real timer: the worker has no injected clock, so tests drive this with a small budget.
        let budgetTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          pendingAttempt.catch(() => undefined),
          new Promise<void>((resolve) => {
            budgetTimer = setTimeout(resolve, remainingMs);
          }),
        ]);
        if (budgetTimer !== undefined) clearTimeout(budgetTimer);
      } else {
        // `Number.POSITIVE_INFINITY` — the opted-in unbounded wait.
        await pendingAttempt.catch(() => undefined);
      }
      if (provisionAttemptPending) {
        const elapsedMs = Math.round(nowStamp() - startedAt);
        syncDebug("worker provision adoption stalled — attach refused", {
          storePath: provisionAttemptStorePath,
          elapsedMs,
          budgetMs: provisionAdoptionBudgetMs,
        });
        throw new ProvisionStalledError({
          storePath: provisionAttemptStorePath,
          elapsedMs,
          budgetMs: provisionAdoptionBudgetMs,
        });
      }
    }
    const attachLimit = attach.executionLimit?.maxDispatchMs;
    if (placementEngineHome === "shared-worker" && attachLimit !== undefined) {
      throw new Error(
        "[pgxsinkit] executionLimit is unsupported for SharedWorker-direct placement; it is available only " +
          "when the engine runs in elected-worker placement (ADR-0049 D5).",
      );
    }
    assertSameExecutionLimit(options.executionLimit?.maxDispatchMs, attachLimit);
    if (bootPromise) return bootPromise;
    // The tab is the auth owner: seed the cache with the token it presented at attach (decision 3).
    tokenCache.push(attach.token);
    bootedRole = attach.config?.role;
    // The debug-rail sink is installed at construction (ADR-0034) so it buffers from worker start and
    // forwards live to tabs, stamped with the WORKER's monotonic clock (decision 7) — see above.
    // Resolve the registry from the attach's role (ADR-0032 S3): a single worker file bakes both variants
    // and the claim/attach settles which one boots — the spare was provisioned before the role was known.
    const registry = options.resolveRegistry?.(attach.config?.role) ?? options.registry;
    bootedRegistry = registry;
    // ADR-0050: placement and engine binding were resolved against `options.registry`'s static declaration —
    // the spare was placed before any role existed, so a role-selected registry cannot re-home the store. A
    // role registry whose static declaration EXPLICITLY conflicts with that bound resolution is refused typed
    // here (the attach fails), never silently booted under the wrong placement. Role variants sharing one
    // worker must agree on storage.
    if (registry !== options.registry) {
      assertStorageDeclarationCompatible(
        engineStorage ?? resolveStorageDeclaration(getSyncRegistryStorage(options.registry), undefined),
        getSyncRegistryStorage(registry) ?? {},
      );
    }
    // storePath-first, matching the `provision` handler's resolution (below): the board sends BOTH a bare
    // `storeId` (SharedWorker naming, tab-side) AND the real `storePath` (`pgxsinkit-board-<id>`), and the
    // pgwasm store lives at `storePath` — so the provisioned store's path must be what we adopt on.
    // `storeId` is only a last-ditch fallback for a caller that passes it as the store path.
    const storePath = attach.storePath ?? attach.storeId ?? options.storePath ?? "pgxsinkit-overlay-v1";
    // The testing memory-backend override rides as an explicit wire field (a symbol does not survive
    // structured clone, ADR-0036); re-stamp it as the internal marker on the createSyncClient options below.
    // A memory selection on the attach wins over the worker's own acknowledgment (memory implies acknowledged).
    const backendOverride = attach.testStoreBackend;
    const testMarker: TestStoreMarker | undefined = backendOverride === "memory" ? "memory" : workerTestMarker;
    // Restore (ADR-0035 decision 6): the tab decomposed the backup into a transferred `ArrayBuffer` + mime
    // (`RestoreArtefactWire`); recompose a `Blob` to hand `createSyncClient` as `restoreFrom`. Restore OWNS the
    // store's creation (a `loadDataDir` seed), so it is mutually exclusive with adopting a pre-provisioned or
    // caller-supplied instance — when restoring, we suppress the adopt paths below rather than let
    // createSyncClient throw the exclusion error.
    const restoreFrom = attach.restore
      ? new Blob([attach.restore.buffer], { type: attach.restore.mimeType })
      : undefined;
    // Adopt a matching pre-provisioned store (its initdb already ran off-thread) as `precreatedPgwasm`;
    // createSyncClient falls back to a fresh `storePath` create if that promise rejects — a pure accelerator.
    // Never adopt when restoring (restore boots a brand-new store from the backup, not the provisioned one).
    const adoptingProvisioned = restoreFrom == null && provisioned != null && provisioned.storePath === storePath;
    const precreatedPgwasm = adoptingProvisioned
      ? provisioned!.pgwasm
      : restoreFrom
        ? undefined
        : options.precreatedPgwasm;
    // The adopted spare's create timing feeds `BootReport.provision` (ADR-0034); absent otherwise.
    const provisionStamp = adoptingProvisioned ? provisioned!.stamp : undefined;
    if (adoptingProvisioned) {
      // The boot owns this handle now and closes it on failure. A retry must open the store again.
      provisioned = null;
      syncDebug("worker adopting provisioned store", { storePath });
    }
    if (restoreFrom) {
      syncDebug("worker restoring store from backup", { storePath, byteLength: attach.restore!.buffer.byteLength });
    }
    // Gate the store create on the resolved placement grant (ADR-0049 step 10b, elected-engine self-probe fix):
    // `placementOpfsAccess` / `placementEngineHome` are read INSIDE this `.then`, after the probe settles, so the
    // elected dedicated engine boots the OPFS-repacked backend it actually holds instead of racing to `idbfs`.
    const clientOptions: CreateSyncClientOptions<TRegistry> = {
      registry,
      controlPlaneUrl: options.controlPlaneUrl,
      streamBaseUrl: options.streamBaseUrl,
      batchWriteUrl: options.batchWriteUrl,
      ...(options.mutationReceipts ? { mutationReceipts: options.mutationReceipts } : {}),
      storePath,
      // Re-stamp the internal testing marker (ADR-0036) so `createSyncClient`'s option handling selects the
      // memory backend on its fallback create and/or bypasses the BYO refusal for an injected test store —
      // the wire field / worker acknowledgment are the cross-clone carriers for it.
      ...(testMarker ? { [TEST_STORE_BACKEND]: testMarker } : {}),
      // Restore rides the boot attach (ADR-0035 decision 6): createSyncClient seeds the fresh store via
      // `loadDataDir`, boots offline, and quarantines the recovered journal.
      ...(restoreFrom ? { restoreFrom } : {}),
      ...(attach.backupOnSchemaUpgradeRequired === true ? { backupOnSchemaUpgradeRequired: true } : {}),
      // Boot observability (ADR-0034): label the report `worker`, and forward the provision stamp so an
      // adopted spare's initdb cost is reported rather than a create this boot never ran.
      bootMode: "worker",
      // ADR-0049 decision 12 diagnostics: stamp the resolved engine home into the BootReport. This is
      // `"shared-worker"` for the in-scope host or `"elected-worker"` for the elected dedicated engine; it is
      // omitted only for a plain test/Node scope with no browser placement.
      ...(placementEngineHome ? { engineHome: placementEngineHome } : {}),
      ...(provisionStamp ? { provisionStamp } : {}),
      ...(precreatedPgwasm ? { precreatedPgwasm } : {}),
      ...(options.pgwasmInstance && restoreFrom == null ? { pgwasmInstance: options.pgwasmInstance } : {}),
      // The worker's build (ADR-0063) for the boot's own mint; `createSyncClient` checks it against the bound
      // declaration before any store is touched.
      ...(options.build ? { build: options.build } : {}),
      // App-level schema prep runs IN THE WORKER around the registry schema exec (before/after), exactly as
      // the in-process client. Worker-entry options, not attach options: functions cannot cross the bridge.
      ...(options.prepareLocalDbBeforeSchema ? { prepareLocalDbBeforeSchema: options.prepareLocalDbBeforeSchema } : {}),
      ...(options.prepareLocalDbAfterSchema ? { prepareLocalDbAfterSchema: options.prepareLocalDbAfterSchema } : {}),
      // Durability (ADR-0047/ADR-0050): thread the store's BOUND declaration (registry static + first wire
      // declaration + defaults, bound in the attach handler above) into `createSyncClient`'s single storage
      // resolution point. Registry-only stores pass their own static values back — a no-op; wire-declared
      // stores are how the board's toggle reaches the mint. Conflicts were already refused at the handler.
      ...(engineStorage ? { storage: engineStorage } : {}),
      // SW-direct placement grant (ADR-0049 D1): thread a GRANTED probe's grant into the boot create so the engine
      // home in this SharedWorker scope opens the OPFS-repacked backend. Absent (false) is the honest IDBFS home —
      // the declared `backend: "idbfs"` mode or a capability-absence fallback. `createSyncClient` forwards it to
      // its `createPgwasmClient` boot create.
      ...(placementOpfsAccess ? { hasOpfsSyncAccess: true } : {}),
      // ADR-0049 D1/D12: on a capability-absence fallback (OPFS was capable but no home could hold handles) the
      // engine boots IDBFS and stamps this verbatim reason into the BootReport's `storageFallbackReason`. Absent
      // on a granted opfs boot and on the declared-idbfs mode (which is the contract, not a fallback).
      ...(placementFallbackReason ? { storageFallbackReason: placementFallbackReason } : {}),
      // Fresh-store prefetch overlap (ADR-0032 S4): the tab's claim path proved this store a schemaless
      // spare and forwarded the hint in the attach config, so the shape catch-up overlaps schema exec +
      // journal recovery + registry reconciliation. Never inferred from "adopting a provisioned store": the board
      // provisions a worker even for a MAPPED (returning) user, whose idb is NOT fresh — only the claim
      // path's explicit hint distinguishes them.
      ...(attach.config?.freshStore === true ? { freshStore: true } : {}),
      getAuthToken: getWorkerAuthToken,
      // The worker owns convergence. Tabs can also send a wake on browsers without worker online events.
      autoSync: gatedTrigger,
      syncEnabled: attach.config?.syncEnabled ?? options.syncEnabled ?? true,
      ...(options.requestHeaders ? { requestHeaders: options.requestHeaders } : {}),
      ...(options.writeRequestHeaders ? { writeRequestHeaders: options.writeRequestHeaders } : {}),
      ...(options.maxMutationAttempts != null ? { maxMutationAttempts: options.maxMutationAttempts } : {}),
      ...(options.allowQuarantinedMutationRetry
        ? { allowQuarantinedMutationRetry: options.allowQuarantinedMutationRetry }
        : {}),
      // The Event lane (ADR-0053): endpoint + flush policy are worker-entry config, exactly like the write
      // path's. The Outbox is engine-wide, so one policy governs every attached tab's appends.
      ...(options.batchEventUrl ? { batchEventUrl: options.batchEventUrl } : {}),
      ...(options.events ? { events: options.events } : {}),
      onStatusChange: (status) => emitStatus(status),
      onConflict: (details) => broadcastEvent({ kind: "conflict", details }),
      onQuarantine: (details) => broadcastEvent({ kind: "quarantine", details }),
      onReject: (details) => broadcastEvent({ kind: "reject", details }),
      onSchemaChange: (event: LocalStoreVersionEvent) => broadcastEvent({ kind: "schema-change", event }),
      // The cause chain, not just the wrapper message: the bridge carries a string, and dropping
      // `.cause` here hid the actual database error from every tab (SQLSTATE, detail).
      onSyncError: (error) => broadcastEvent({ kind: "sync-error", message: describeErrorChain(error) }),
      // Boot observability (ADR-0034): broadcast the finalized report to currently-attached ports (one-shot
      // push). Later tabs read the same report via the `bootReport` pull RPC — there is no replay event.
      onBootReport: (report) => broadcastEvent({ kind: "boot-report", report }),
      // ADR-0041 stage 2 (Option B contract): `createSyncClient` resolves AT `localReadReady`, so the boot
      // promise now resolves there too — the attach handler acks at local-read readiness and the write/sync
      // tail runs in the background, announced to tabs via the `writeReady`/`bootSettled` milestone messages
      // wired in the attach handler below. The stage-1 `await booted.bootSettled` shim is deleted: attach no
      // longer waits for the whole boot, which is exactly the behavioural change this stage delivers.
    };
    const scope = globalThis as { close?: () => void };
    if (placementEngineHome === "shared-worker" && typeof scope.close === "function") {
      idleStoreHandover ??= createIdleStoreHandover(storePath, retireIdbHostIfIdle, () => scope.close?.());
    }
    const attempt = createSyncClient<TRegistry>(clientOptions).catch(async (error: unknown) => {
      if (!(error instanceof StorageInUseError) || !idleStoreHandover || options.pgwasmInstance) throw error;
      if (!(await idleStoreHandover.requestRelease())) throw error;
      // Native IDB ownership is checked again on this fresh open, even after a cooperative acknowledgement.
      const { precreatedPgwasm: _consumed, provisionStamp: _stamp, ...retryOptions } = clientOptions;
      return createSyncClient<TRegistry>(retryOptions);
    });
    bootPromise = attempt;
    void attempt.catch(() => {
      if (bootPromise === attempt) bootPromise = null;
    });
    return attempt;
  };

  const whenBooted = () => bootedPromise;

  // ─── Event-lane broadcast bridge (ADR-0053 decision 2) ───────────────────────────────────────────
  // ONE Outbox lives in the worker, so the engine's two observation surfaces are subscribed ONCE here and
  // fanned out to every attached port. The drain signal's push carries only TRANSITIONS (the engine's own
  // semantics); a tab attaching later folds the current state from the `outboxStatus` pull instead, exactly
  // as a late attach folds the boot report. Subscribing here also means the ENGINE always has a report
  // subscriber, so its no-subscriber warn never fires in the worker's invisible console — the tab-side
  // surface owns that default logging, where a developer can actually see it.
  const wireEventLaneBroadcast = (booted: SyncClient<TRegistry>): void => {
    try {
      booted.onOutboxStatus((status) => broadcastEvent({ kind: "outbox-status", status }));
      booted.onEventLaneReport((report) => broadcastEvent({ kind: "event-lane-report", report }));
    } catch (error) {
      // A client with no Event lane (a non-canonical write URL, or a caller-owned pgwasm) refuses these
      // subscriptions. Nothing to bridge then — the RPCs refuse identically, so the tab still gets the
      // honest error at its own call site.
      syncDebug("worker: no Event lane to bridge", { error });
    }
  };

  // ─── Write / mutation-state RPC dispatch ─────────────────────────────────────────────────────────
  const dispatchRpc = async (active: SyncClient<TRegistry>, op: RpcOp, args: unknown[]): Promise<unknown> => {
    if (resettingReadCache && op !== "readCacheReady") throw new ReadCacheResetRefusedError("live-reads");
    // Guarded-read parser re-application (ADR-0032 decision 4). A guarded read compiled by the tab's
    // Drizzle-over-bridge arrives as the {@link GuardedQueryWireArgs} tuple `[sql, params?, { rowMode? }, use?]`:
    // the `parsers` map the pgwasm drizzle session normally passes could not cross the bridge (it is FUNCTIONS,
    // not clonable), so the tab stripped it and we re-apply the identical map here before executing. Without it
    // pgwasm's default parsers would turn the identity-parsed OIDs (temporal OIDs + `numeric[]`) into `Date`s
    // and numbers, whereas the in-process drizzle session sees them as raw STRINGS — so a guarded read would
    // diverge from its in-process twin exactly on those columns. Typed against `GuardedQueryWireArgs` so the
    // decode here shares the wire contract with the tab-side encoders (attach-sync-client).
    const runGuardedQueryRpc = (): Promise<unknown> => {
      const [sql, params, options, use] = args as unknown as GuardedQueryWireArgs;
      const queryOptions: QueryOptions = {
        ...(options?.rowMode ? { rowMode: options.rowMode } : {}),
        parsers: drizzleParsers,
      };
      return active.guardedRawQuery(sql, params, queryOptions, use as readonly SyncTableName<TRegistry>[] | undefined);
    };
    type TableKey = SyncTableName<TRegistry>;
    switch (op) {
      case "create":
        return active.mutate.create(args[0] as TableKey, args[1] as never);
      case "update":
        return active.mutate.update(args[0] as TableKey, args[1] as Record<string, string>, args[2] as never);
      case "delete":
        return active.mutate.delete(args[0] as TableKey, args[1] as Record<string, string>);
      case "batch":
        return active.mutate.batch(args[0] as ReadonlyArray<MutationBatchItem<TRegistry>>);
      case "transaction": {
        // The tab collected the unit's mutations (the run callback can't cross the wire); the worker replays
        // the serialized items into a real `client.transaction` so pessimistic acks / optimistic flush match
        // the in-process semantics exactly.
        const { mode, items } = args[0] as { mode: WriteMode; items: MutationBatchItem<TRegistry>[] };
        return active.transaction({ mode }, (tx) => {
          for (const item of items) {
            const handle = tx.tables[item.table];
            if (item.kind === "create") {
              handle.create(item.input as never);
            } else if (item.kind === "update") {
              // ADR-0022 addendum: a `blind` update replays through `updateBlind` (journal-only, no overlay).
              if (item.blind) handle.updateBlind(item.entityKey, item.patch as never);
              else handle.update(item.entityKey, item.patch as never);
            } else {
              handle.delete(item.entityKey);
            }
          }
        });
      }
      case "flush":
        return active.flush(args[0] as TableKey | undefined);
      case "reconcile":
        return active.reconcile(args[0] as TableKey | undefined);
      case "retryFailed":
        return active.retryFailed(args[0] as TableKey | undefined);
      case "inspectQuarantinedMutationRetry":
        return active.inspectQuarantinedMutationRetry(args[0] as QuarantinedMutationRetryRequest<TableKey>);
      case "retryQuarantinedMutation":
        return active.retryQuarantinedMutation(args[0] as QuarantinedMutationRetryRequest<TableKey>);
      case "recoverSending":
        return active.recoverSending(args[0] as TableKey | undefined);
      case "discardConflict":
        return active.discardConflict(args[0] as TableKey, args[1] as Record<string, string>);
      case "discardQuarantined":
        return active.discardQuarantined(args[0] as TableKey, args[1] as Record<string, string>);
      case "desync":
        return active.desync(args[0] as TableKey);
      case "discardEphemeral":
        return active.discardEphemeral(args[0] as TableKey);
      case "dropReadCache": {
        if (resettingReadCache || liveSubs.size > 0 || pendingSubscribes.size > 0) {
          throw new ReadCacheResetRefusedError("live-reads");
        }
        if (attachedPorts.size > 1) throw new ReadCacheResetRefusedError("peer-tabs");
        resettingReadCache = true;
        const generation = ++readCacheGeneration;
        engineReadyFired = false;
        readCacheResetTask = (async () => {
          await liveManager?.dispose();
          liveManager = null;
          await active.dropReadCache();
        })();
        try {
          await readCacheResetTask;
        } finally {
          readCacheResetTask = null;
          resettingReadCache = false;
          void active.readCacheReady().then(
            () => {
              if (generation === readCacheGeneration) engineReadyFired = true;
            },
            () => undefined,
          );
        }
        return;
      }
      case "readCacheReady":
        return active.readCacheReady();
      case "appendEvent":
        // The Event lane (ADR-0053 decision 2) in ONE round trip: validation (the registered zod schema +
        // the payload-size cap), the uuid/`occurredAtUs` stamps, and the durable Outbox insert all happen
        // HERE, on the engine that owns the store — so the attach client and the in-process client share one
        // implementation. A refusal rejects the RPC and rebuilds tab-side as the same name-tagged error.
        return active.appendEvent(args[0] as string, args[1]);
      case "flushEvents":
        return active.flushEvents();
      case "outboxStatus":
        // The drain signal's PULL: a tab attaching after the engine's last transition has no broadcast to
        // fold, so its first `onOutboxStatus` subscriber is served from this (the `bootReport` pattern).
        return active.outboxStatus();
      case "ensureSynced":
        // Lazy activation (ADR-0021) on the worker's real client. Engine-wide but additive/idempotent — a tab
        // activating a group another tab already started is a no-op, so no cross-tab revert hazard (cf. desync).
        return active.ensureSynced(args[0] as readonly TableKey[]);
      case "readMutationDetails":
        return active.readMutationDetails(args[0] as TableKey | undefined);
      case "diagnostics":
        return active.diagnostics(args[0] as TableKey | undefined);
      case "rawQuery":
        // Inspection read (ADR-0032 S2): run straight against the worker's own store — `active.pgwasm`
        // exists worker-side (it's the in-process client). `Results` rows/fields structured-clone across
        // the wire (Dates survive postMessage), so the tab receives the same shape it would in-process.
        // The options arg is the clonable RawQueryOptions subset (rowMode, plus the ADR-0061 COPY `blob`).
        return active.rawQuery(args[0] as string, args[1] as unknown[] | undefined, args[2] as RawQueryOptions);
      case "rawExec":
        return active.rawExec(args[0] as string, args[1] as RawQueryOptions);
      case "rawTransaction":
        // The atomic raw seam: the whole statement list crossed in ONE dispatch, so the transaction begins
        // and ends inside this call on the worker's own store — the tab can never hold one open. Statements
        // are `{ sql, params, blob? }` plain objects (structured-clone safe), and the `Results[]` returns
        // the same way `rawExec`'s does.
        //
        // NOTHING is rebuilt here for a COPY statement's `blob` (ADR-0061). The tab listed each body's
        // `ArrayBuffer` on the dispatch's transfer list, and a `Uint8Array` survives structured clone AS a
        // `Uint8Array` view over the transferred (zero-copy) buffer — so `args[0]` is already exactly the
        // `RawStatement[]` the in-process client takes, and the single `Uint8Array → Blob` wrap lives where
        // it does in-process: inside that client, at the pgwasm call. The tab's buffers are now detached.
        return active.rawTransaction(args[0] as readonly RawStatement[], args[1] as RawQueryOptions);
      case "guardedQuery":
        // Guarded one-shot Drizzle read (ADR-0032 decision 4): the ADR-0041 read gate + the ADR-0021
        // lazy-group guard run worker-side inside the engine's `guardedRawQuery`, so a read referencing a
        // lazy relation activates its group exactly as in-process. The full `Results` structured-clones back
        // and drizzle's own mapping (relational/nested included) runs on the tab.
        return runGuardedQueryRpc();
      case "bootReport":
        // Boot observability (ADR-0034): the worker engine's stored report (or null). Pull, so a late tab
        // reads a boot predating it; the report structured-clones across the bridge as a plain object.
        return active.bootReport();
      case "liveQueryDiagnostics":
        // Live-query diagnostics (ADR-0040 decision 5): the manager lives in THIS host closure (not on
        // `active`), so read it directly. Plain-object records (digests + counts only) structured-clone
        // across the bridge; `[]` when nothing has subscribed yet (the manager is created lazily).
        return liveManager?.snapshot() ?? [];
      case "exportStore": {
        // Store backup (ADR-0035): run the live export on the worker's OWN client (its lifecycle slot
        // serialises it against every tab's export). A `File` cannot cross the bridge as a transferable, so
        // decompose it into an `ExportArtefactWire` — the `ArrayBuffer` is listed on `postMessage`'s transfer
        // list in the `rpc` handler and rebuilt into a `File` tab-side.
        const { file, report } = await active.exportStore(args[0] as StoreExportOptions | undefined);
        const buffer = await file.arrayBuffer();
        return { buffer, fileName: file.name, mimeType: file.type, report } satisfies ExportArtefactWire;
      }
      case "exportDiagnostics": {
        // Diagnostic dump (ADR-0035): identical bridge shape to the store backup — the worker runs the live
        // datadir dump → memory throwaway clone → `pg_dump` on its OWN client (same lifecycle slot), and the
        // SQL crosses back as the same transferred-`ArrayBuffer` `ExportArtefactWire`.
        const { file, report } = await active.exportDiagnostics(args[0] as DiagnosticExportOptions | undefined);
        const buffer = await file.arrayBuffer();
        return { buffer, fileName: file.name, mimeType: file.type, report } satisfies ExportArtefactWire;
      }
      case "exportData": {
        // Data export (ADR-0035): identical bridge shape — the worker runs the drain-guarded `pg_dump -t`
        // per-synced-table export on its OWN client (same lifecycle slot), and the portable SQL crosses back
        // as the same transferred-`ArrayBuffer` `ExportArtefactWire`. A DataExportDrainError rejects the RPC
        // like any other failure (serialised back to the tab).
        const { file, report } = await active.exportData(args[0] as DataExportOptions | undefined);
        const buffer = await file.arrayBuffer();
        return { buffer, fileName: file.name, mimeType: file.type, report } satisfies ExportArtefactWire;
      }
      default: {
        const exhaustive: never = op;
        throw new Error(`unknown rpc op ${String(exhaustive)}`);
      }
    }
  };

  // ─── Live-query bridge (ADR-0032 S2 §4) ──────────────────────────────────────────────────────────
  // `queryId`s are minted by a PER-TAB counter (`live-1`, `live-2`, …), so two tabs collide on the bare id —
  // every worker-side bookkeeping key MUST be port-scoped or one tab's unsubscribe/close tears down another
  // tab's identically-numbered subscription (latent since ADR-0032; exposed the moment tab close started
  // sending unsubscribes — the two-tab board e2e's scenario (c)). The wire keeps the bare `queryId` (the
  // port disambiguates); only the worker's maps compose it with the port's scope.
  const subKeyFor = (port: BridgePort, queryId: string): string => `${scopeForPort(port)}:${queryId}`;

  const handleSubscribe = (port: BridgePort, id: string | undefined, payload: SubscribePayload): Promise<void> => {
    if (resettingReadCache) return Promise.reject(new ReadCacheResetRefusedError("live-reads"));
    // Register the in-flight subscribe SYNCHRONOUSLY (before the first await) so an `unsubscribe`/`detach`/
    // `close` arriving mid-await can mark it cancelled (ADR-0040 decision 1 — no subscription escapes teardown).
    const pending = { port, cancelled: false };
    const subKey = subKeyFor(port, payload.queryId);
    pendingSubscribes.set(subKey, pending);
    // Track the WHOLE call so `close()` awaits it before disposing the manager: the task is added to
    // `inFlightSubscribes` synchronously here and removed in its own finally, so close can never observe an
    // empty set while a subscribe is still awaiting prepareQuery / hydration / manager setup.
    // `let task!` (not `const`): the finally references `task` to remove itself, and it only runs after the
    // first await — by then the assignment below has completed, so the definite-assignment assertion is safe.
    let task!: Promise<void>;
    task = (async () => {
      try {
        await handleSubscribeInner(port, id, payload, pending, subKey);
      } finally {
        pendingSubscribes.delete(subKey);
        inFlightSubscribes.delete(task);
      }
    })();
    inFlightSubscribes.add(task);
    return task;
  };

  const handleSubscribeInner = async (
    port: BridgePort,
    id: string | undefined,
    payload: SubscribePayload,
    pending: { port: BridgePort; cancelled: boolean },
    subKey: string,
  ) => {
    const active = client ?? (await bootPromise);
    if (!active) throw new Error("subscribe before attach");
    const { queryId, sql, params, pkColumns, use, fields, keepAliveMs } = payload;
    // Activate any lazy relations the query reads BEFORE registering the live query (ADR-0021) — the worker
    // owns the real client, so its `prepareQuery` does the real work; the tab's `prepareQuery` is a no-op.
    // Scan the ORIGINAL sql (the wrap only adds an outer `SELECT * FROM (...)`; table refs are inside).
    // The activated keys travel back on the initial snapshot: activation is stream-start, not catch-up,
    // so the tab needs them to await `groupReady` (its `hydrating` signal) without blocking this register.
    const prepared = await active.prepareQuery({ sql, ...(use ? { use: use as SyncTableName<TRegistry>[] } : {}) });
    // Hydration spans EVERY referenced consistency group (eager AND lazy), computed on the real client the
    // worker owns: the referenced tables whose group is not yet caught up at subscribe time. Empty (steady
    // state / sync disabled) → no `hydrated` gating at all; otherwise it drives both the `live-initial`
    // `hydratingTables` field (the tab's `hydrating` source) and the `live-hydrated` block below.
    const hydratingTables = active.hydratingTablesFor({ sql, ...(use ? { use: use as string[] } : {}) });
    // The guard above starts any lazy relation this subscription reads, exactly as a one-shot read's does —
    // so publish the new started state (ADR-0059) BEFORE the initial snapshot is posted below, keeping the
    // same ordering the RPC path has: when the tab's `subscribeLiveRows` resolves, `isSynced` already agrees.
    publishSyncedIfChanged();

    // Render the query safe to materialise: a JOIN with same-named columns fails BOTH live APIs' temp-view
    // creation (`column "title" specified more than once`) unless every output column has a unique alias.
    // No `fields` → SQL unchanged (the default name-keyed row shape; the aliased path keys by alias). The
    // wrap stays caller-side (ADR-0040 decision 3): the manager receives POST-WRAP SQL as its query input.
    const materialSql = wrapLiveQueryForMaterialization(sql, fields);
    // Early bail BEFORE the manager is created (ADR-0040 decision 1 — the pending-before-manager close race):
    // if the host is closing, this subscribe was cancelled, or its port detached WHILE we awaited prepareQuery
    // / hydration, do NOT call `ensureLiveManager` — creating a registration now would race the engine close
    // with a fire-and-forget teardown nothing awaits (a manager born after `close()` disposed is never
    // disposed). Post the rpc error for this subscribe id so a still-live tab's `subscribeLiveRows` rejects
    // instead of hanging, and return without touching the manager. The post-setup check below still catches a
    // cancellation that lands DURING manager setup (after the manager already exists).
    if (closing || pending.cancelled || !ports.has(port)) {
      postBridgeMessage(
        port,
        codec,
        "rpc-result",
        {
          ok: false,
          error: { message: "[pgxsinkit] subscribe cancelled — the worker is closing or the port detached" },
        },
        id,
      );
      return;
    }
    // The manager owns registration + diff + teardown; the bridge posting (per-`queryId`, with the caller-owned
    // `lazyTables`/`hydratingTables` observability fields) stays here — those are per-subscriber pre-steps.
    const subscription = await ensureLiveManager(active).subscribe(
      { materialSql, params: params as unknown[], ...(pkColumns ? { pkColumns } : {}) },
      {
        deliverInitial: (rows) => {
          // Initial snapshot verbatim (not a diff), correlated to the subscribe request so the tab resolves.
          // Row COUNT on the rail: the register line proves the query ran, but only this line shows what the
          // store actually held — a warm boot delivering 0 rows is the "empty store" diagnosis in one glance.
          syncDebug("live-initial post", { rows: rows.length, hydrating: hydratingTables.length });
          postBridgeMessage(
            port,
            codec,
            "live-initial",
            {
              queryId,
              rows,
              // `lazyTables` = the activated lazy relations (observability); `hydratingTables` = the referenced
              // groups (eager OR lazy) still catching up, which the tab turns into its `hydrated` promise.
              ...(prepared.lazyTables.length > 0 ? { lazyTables: prepared.lazyTables.map(String) } : {}),
              ...(hydratingTables.length > 0 ? { hydratingTables: [...hydratingTables] } : {}),
            },
            id,
          );
        },
        deliverDiff: (diff) => {
          postBridgeMessage(port, codec, "live-diff", { queryId, ...diff });
        },
      },
      // The per-subscriber keep-alive hint (ADR-0040 decision 4) — kept OUT of the spec so it never touches
      // the fingerprint (decision 3). Absent → no hint (the manager falls back to its policy default). The
      // `scope` is one stable id per port (decision 5 diagnostics), also fingerprint-excluded.
      { ...(keepAliveMs != null ? { keepAliveMs } : {}), scope: scopeForPort(port) },
    );
    // The port was detached, or this query was unsubscribed, WHILE we awaited (prepareQuery / hydration /
    // manager setup all yield). Neither cleanup path found a `liveSubs` entry — so undo the just-created
    // subscription here and DO NOT record it, else it would outlive its port (ADR-0040 decision 1). A
    // `live-initial` may already have been posted to a dead port; that is harmless (a closed port's
    // postMessage is a no-op) and not worth preventing. `closing` is included so a `close()` that began DURING
    // manager setup still unwinds this just-created subscription rather than recording it.
    if (closing || pending.cancelled || !ports.has(port)) {
      void subscription.unsubscribe();
      return;
    }
    liveSubs.set(subKey, { port, subscription });

    // Hydration completion travels the SAME port as the diff stream, so ordering is guaranteed: await the
    // pending groups' catch-up (eager AND lazy), force one refresh of the live query against the caught-up
    // store (its listener posts the rows as a live-diff, synchronously inside the refresh), THEN post
    // `live-hydrated`. The tab therefore always has the caught-up rows before its `hydrated` resolves — a
    // readiness signal on a side channel (e.g. the `groupReady` broadcast) can beat the rows and flash a
    // false "empty" state. Skipped entirely when nothing is pending (steady state / sync disabled).
    if (hydratingTables.length > 0) {
      void Promise.all(hydratingTables.map((key) => active.groupReady(key as SyncTableName<TRegistry>)))
        .then(async () => {
          if (!liveSubs.has(subKey)) return; // unsubscribed while catching up
          await subscription.refresh();
          if (!liveSubs.has(subKey)) return;
          postBridgeMessage(port, codec, "live-hydrated", { queryId });
        })
        .catch(() => undefined); // a torn-down engine mid-catch-up must not surface as an unhandled rejection
    }
  };

  // ─── Per-port message routing ────────────────────────────────────────────────────────────────────
  const onPortMessage = (port: BridgePort, data: unknown) => {
    if (!isBridgeEnvelope(data)) return;
    const envelope = data;
    const payload = codec.decode(envelope.payload);
    switch (envelope.type) {
      case "provision": {
        // Pre-spawn the raw store (initdb only), idle and schemaless, for the first attach to adopt
        // (ADR-0032 decision 5). A no-op once the engine has booted or a store is already provisioned.
        const provision = payload as ProvisionPayload;
        if (closing) {
          postBridgeMessage(port, codec, "provision-ack", {
            ok: false,
            error: serializeError(new StorageInUseError("The previous worker is closing. Retry this store.")),
            ...(provision.storeId ? { storeId: provision.storeId } : {}),
          });
          break;
        }
        const storePath = provision.storePath ?? provision.storeId ?? options.storePath ?? "pgxsinkit-overlay-v1";
        // The testing memory-backend override rides as an explicit wire field (ADR-0036) — a symbol does not
        // survive structured clone, so the store's backend selection travels here and is passed to createStore.
        const backendOverride = provision.testStoreBackend;
        // ADR-0050: bind (or confirm) the store's storage declaration BEFORE the mint — the mint's durability
        // comes from it. An explicit disagreement with the bound declaration refuses THIS provision typed.
        try {
          bindEngineStorage(provision.storage);
        } catch (error) {
          postBridgeMessage(port, codec, "provision-ack", {
            ok: false,
            error: serializeError(error),
            ...(provision.storeId ? { storeId: provision.storeId } : {}),
          });
          break;
        }
        if (bootPromise != null || provisioned != null || provisionAttempt != null) {
          postBridgeMessage(port, codec, "provision-ack", {
            ok: true,
            ...(provision.storeId ? { storeId: provision.storeId } : {}),
          });
          break;
        }
        // Stamp the spare's create timing (ADR-0034): initdb cost + the monotonic instant it became ready,
        // so an adopting boot can compute how long it sat idle before adoption. Gated on the placement grant
        // (ADR-0049 elected engine self-probe): the elected dedicated engine pre-spawns the OPFS-repacked store it
        // holds access to, not idbfs, so the adopting boot backend matches its engine home. Opens the gate at
        // once for SW-direct / plain scopes (already settled before any port connects).
        const attempt = placementGate.then(async () => {
          // Provision is only an accelerator, never an authority-recovery path: it proceeds ONLY on state the
          // adopting boot would open IDENTICALLY, and DECLINES everything else, leaving the first attach's
          // `createSyncClient` phase machine — the one recovery authority — to own it. The gate follows THIS
          // scope's placement, because the two lanes consult the record differently:
          //
          // GRANTED lane (this scope holds OPFS handles — the full clean-state matrix):
          //   - record `opfs-committed` → mint (the warm-reopen accelerator: the factory opens the committed store).
          //   - NO record, the commitment namespace is a PROVABLE VIRGIN (no sentinel, no store directory), AND
          //     no idb store exists at this path → record `opfs-candidate` BEFORE the mint creates the directory
          //     (record-before-directory, invariant 12), then mint. The adopting boot's commitment barrier
          //     promotes that candidate to `opfs-committed` pre-expose, so no store is ever left uncommitted.
          //     The idb check is load-bearing: a store's backend is fixed at first mint, so a granted home over
          //     an existing idb store opens it `idb-authoritative` — an OPFS candidate here would commit an
          //     EMPTY store over the user's data.
          //   - ANY other state — a live `deleting` authority, a torn `opfs-candidate`, an `idb-authoritative`
          //     record, an existing idb store, or recordless residue in the commitment namespace — → DECLINE. No
          //     replacement (and therefore no journal) may be created beneath state a later boot must resolve.
          //
          // NO-GRANT lane (the idb provision lane): decline on `deleting`, `opfs-candidate` and
          // `opfs-committed`. A no-grant boot is RECORD-BLIND apart from those three — `resolveFreshBoot`
          // short-circuits straight to idbfs without consulting the record further — so declining on
          // `idb-authoritative` protects nothing the adopting boot would not do identically; it only forfeits
          // the accelerator. The three it DOES honour, all via `resolveDeniedBootAuthority`: `deleting` (finish
          // the handoff — no replacement minted beneath it), `opfs-candidate` (that boot RETIRES the unexposed
          // candidate — sentinel, directory, then idb authority — so nothing may be minted beneath a record it
          // has still to resolve), and `opfs-committed`, which that boot REFUSES typed
          // (`CommittedStoreUnreachableError`) because this home cannot open the committed OPFS store. Minting
          // the idb sibling here is the exact hazard the refusal exists to prevent — and it would be minted
          // BEFORE the attach that refuses, so the accelerator must decline first. Nothing is recorded in this
          // lane: it has no opfs commitment machinery to honour.
          //
          // Whether this provision owes the candidate record; written just before the mint, so losing the race
          // below leaves no orphan record behind.
          let recordCandidateBeforeMint = false;
          if (backendOverride !== "memory") {
            const record = await readStoreMetaRecord(storePath);
            const metaUnavailable = record === META_STORE_UNAVAILABLE;
            const phase = metaUnavailable ? undefined : record?.phase;
            if (phase === "opfs-committed" && !placementOpfsAccess) {
              syncDebug(
                "worker provision declined — the store is committed to OPFS and this home holds no sync access",
                {
                  storePath,
                },
              );
              return;
            }
            if (
              phase !== undefined &&
              phase !== "opfs-committed" &&
              (placementOpfsAccess || phase === "deleting" || phase === "opfs-candidate")
            ) {
              syncDebug("worker provision declined — the store phase is owned elsewhere", { storePath, phase });
              return;
            }
            if (phase === undefined && placementOpfsAccess) {
              // A candidate is authoritative only once RECORDED, so a scope that cannot hold a record at all has
              // no way to mint one.
              if (metaUnavailable) {
                syncDebug("worker provision declined — no meta store to record an opfs candidate", { storePath });
                return;
              }
              const observation = await createOpfsEffects(storePath).observeCommitmentNamespace();
              const virgin =
                observation !== "unobservable" && !observation.sentinelPresent && !observation.storeDirectoryPresent;
              if (!virgin) {
                syncDebug("worker provision declined — the commitment namespace is not a provable virgin", {
                  storePath,
                  observation,
                });
                return;
              }
              // A pristine commitment namespace is NOT proof of a virgin STORE. A store's backend is fixed at
              // first mint: a granted home meeting an existing idb store opens it `idb-authoritative` (boot
              // classification 6, invariant 14), so minting an OPFS candidate here would commit an EMPTY store
              // over the user's data. Same NON-CREATING check the boot classifier keys on.
              if (await idbStoreExists(storePath)) {
                syncDebug("worker provision declined — an idb store already exists at this path", { storePath });
                return;
              }
              recordCandidateBeforeMint = true;
            }
          }
          // An attach or another completed provision may have won while the bounded read was in flight.
          if (bootPromise != null || provisioned != null) return;
          // Record-before-directory (invariant 12): the mint's factory creates the store directory, so the
          // `opfs-candidate` record goes in FIRST — a crash between them leaves a recorded candidate the next boot
          // deletes and rebuilds, never an unrecorded directory that reads as residue.
          if (recordCandidateBeforeMint) {
            await writeStoreMetaRecord(storePath, { phase: "opfs-candidate", updatedAt: Date.now() });
          }

          const provisionStartedAt = nowStamp();
          const pgwasm = Promise.resolve().then(() => createStore(storePath, backendOverride));
          const stamp = pgwasm.then(() => {
            const readyAt = nowStamp();
            return { initdbMs: readyAt - provisionStartedAt, provisionReadyAt: readyAt };
          });
          provisioned = { storePath, pgwasm, stamp };
          // Guard unobserved rejections when no attach ever adopts the spare (the page navigated away).
          void pgwasm.catch(() => undefined);
          void stamp.catch(() => undefined);
          syncDebug("worker store provisioned", { storePath });
          await pgwasm;
        });
        provisionAttempt = attempt;
        const attemptStartedAt = nowStamp();
        provisionAttemptStartedAt = attemptStartedAt;
        provisionAttemptStorePath = storePath;
        provisionAttemptPending = true;
        // Heartbeat the pending attempt onto the rail so a stalled create is VISIBLE (the failure that
        // motivated the budget showed `boot pgwasm.create start` and then nothing at all). Cleared on
        // settlement below, so it never outlives the attempt it reports on.
        const heartbeat = setInterval(() => {
          syncDebug("worker store provision still pending", {
            storePath,
            elapsedMs: Math.round(nowStamp() - attemptStartedAt),
          });
        }, PROVISION_PENDING_HEARTBEAT_MS);
        provisionHeartbeat = heartbeat;
        const settled = (): void => {
          clearInterval(heartbeat);
          if (provisionHeartbeat === heartbeat) provisionHeartbeat = null;
          if (provisionAttempt === attempt) {
            provisionAttempt = null;
            provisionAttemptPending = false;
          }
        };
        void attempt.then(settled, settled);
        void attempt.then(
          () =>
            postBridgeMessage(port, codec, "provision-ack", {
              ok: true,
              ...(provision.storeId ? { storeId: provision.storeId } : {}),
            }),
          (error: unknown) =>
            postBridgeMessage(port, codec, "provision-ack", {
              ok: false,
              error: serializeError(error),
              ...(provision.storeId ? { storeId: provision.storeId } : {}),
            }),
        );
        break;
      }
      case "set-online": {
        // The tab's Offline toggle over the bridge (ADR-0032 S3). Suppress/resume the worker's outbound
        // convergence; resuming fires one immediate pass so queued writes flush at once.
        const { online } = payload as SetOnlinePayload;
        convergenceSuppressed = !online;
        syncDebug("worker convergence gate", { online });
        if (online) wakeConvergence();
        break;
      }
      case "attach": {
        if (closing) {
          postBridgeMessage(port, codec, "attach-ack", {
            alreadyBooted: bootPromise !== null,
            error: serializeError(new StorageInUseError("The previous worker is closing. Retry this store.")),
          });
          break;
        }
        if (resettingReadCache) {
          // A new tab must not inherit boot readiness while the cache has been emptied. Re-enter the
          // normal attach only after the reset has restored schema and current group hydration.
          void Promise.resolve(readCacheResetTask)
            .catch(() => undefined)
            .then(() => {
              if (ports.has(port)) onPortMessage(port, data);
            });
          break;
        }
        const attach = payload as AttachPayload;
        // Boot observability (ADR-0034): replay the pre-attach rail buffer (provision + any early lines) to
        // the FIRST attaching tab, so the front half of boot is no longer invisible. Snapshotted before this
        // attach's boot runs, so the boot's own lines (streamed live) are not doubled.
        replayRailBufferTo(port);
        const alreadyBooted = bootPromise !== null;
        // ADR-0050: bind (or confirm) the store's storage declaration BEFORE anything boots or joins. An
        // explicit disagreement — with the registry-attached declaration, or with what an earlier
        // provision/attach bound — refuses THIS attach typed (`StorageDeclarationRefusedError` by name);
        // the engine keeps running its bound mode. Never a silently different storage mode.
        try {
          bindEngineStorage(attach.storage);
        } catch (error) {
          postBridgeMessage(port, codec, "attach-ack", { alreadyBooted, error: serializeError(error) });
          break;
        }
        // Restore rides the FIRST (boot) attach only (ADR-0035 decision 6): a restore attach that arrives once
        // the engine has already booted CANNOT be honoured — `loadDataDir` is a create-time seed and the store
        // is already live. Reject THIS attach with a typed error rather than silently ignoring the backup, so
        // the caller learns their restore did not happen (the engine keeps running its existing store).
        if (alreadyBooted && attach.restore != null) {
          postBridgeMessage(port, codec, "attach-ack", {
            alreadyBooted,
            // `name` (BridgeErrorWire) makes this refusal type-detectable tab-side, like the
            // `RestoreTargetExistsError` the createSyncClient path throws — both mean "a store is already
            // there; this restore lost the race", the only refusals a consumer may fall back from.
            error: {
              name: "RestoreIntoRunningStoreError",
              message:
                "[pgxsinkit] cannot restore into a running store: the worker engine has already booted, and a store backup can only seed a brand-new store on the FIRST attach (ADR-0035 decision 6). Restore into a fresh worker instead.",
            },
          });
          break;
        }
        if (alreadyBooted) {
          // A later attach seeds auth WITHOUT clobbering a fresher cached token (ADR-0032 FIX 5) — the
          // first-boot `push` already ran, and only an explicit `token-push` (auth owner) may overwrite.
          tokenCache.pushIfFresher(attach.token);
          // Role is a property of the (user, store) the engine already booted for: the worker is
          // one-engine-per-(user,store) by ADR-0032 decision 2 and is NOT keyed by role. A mismatch is an
          // app-layer bug to surface, not a supported topology — warn, keep the booted registry.
          const requested = attach.config?.role;
          if (requested !== bootedRole) {
            syncDebug("worker attach role mismatch — engine keeps its booted registry", {
              booted: bootedRole,
              requested,
            });
          }
        }
        void boot(attach).then(
          (booted) => {
            client = booted;
            resolveBooted(booted);
            // Wire the engine's background stage promises to the milestone bridge exactly ONCE (ADR-0041
            // stage 2). `createSyncClient` resolved at `localReadReady`, so by here the engine has crossed
            // that stage — the ack below carries it implicitly. `writeReady`/`bootSettled` cross later (or
            // fail): broadcast each as a one-shot `milestone`/`milestone-error` for currently-attached ports
            // and fold the current set into every subsequent ack for late attachers.
            if (!milestonesWired) {
              milestonesWired = true;
              wireEventLaneBroadcast(booted);
              void booted.writeReady.then(
                () => markMilestone("writeReady"),
                (error: unknown) => failMilestone("writeReady", error),
              );
              void booted.bootSettled.then(
                () => markMilestone("bootSettled"),
                (error: unknown) => failMilestone("bootSettled", error),
              );
            }
            // Track the engine's monotonic `ready` edge exactly once, so a LATER attach acked after the
            // initial sync landed can resolve its `ready` straight from the ack (ADR-0032 FIX 3).
            if (!engineReadyFired) {
              const generation = readCacheGeneration;
              // ADR-0041: `ready` can now reject if the background write/sync tail fails after the client was
              // handed out; swallow that here so it is not an unhandled rejection (the failure surfaces to
              // tabs via the `milestone-error` broadcast / the stage-error ack fold instead).
              void booted.readCacheReady().then(
                () => {
                  if (generation === readCacheGeneration) engineReadyFired = true;
                },
                () => undefined,
              );
            }
            // Ack AFTER the engine exists so the tab's subsequent traffic (rpc/subscribe) has a client to
            // hit; the ack fires AT `localReadReady` (Option B) and folds the current milestone set +
            // engine-ready edge for a late-joining tab (ADR-0041 / ADR-0032 FIX 3).
            if (!ports.has(port)) return;
            attachedPorts.add(port);
            postBridgeMessage(port, codec, "attach-ack", {
              alreadyBooted,
              ...(booted.status.cacheHydrating !== undefined ? { cacheHydrating: booted.status.cacheHydrating } : {}),
              ...(engineReadyFired ? { engineReady: true } : {}),
              ...milestoneAckFields(),
              // The started-state snapshot (ADR-0059). `attachSyncClient` resolves at THIS ack, and the
              // `status` event below is posted after it — so without this field the first synchronous
              // `isSynced` after attach (a microtask later) would answer from an empty cache.
              synced: computeSyncedSnapshot(booted),
            });
            postBridgeMessage(port, codec, "event", { kind: "status", status: booted.status });
          },
          (error: unknown) => {
            // A waiting peer can observe the same refusal without receiving a backup another tab requested.
            const wire = serializeError(error);
            if (error instanceof LocalStoreUpgradeRequiredError && attach.backupOnSchemaUpgradeRequired !== true) {
              const { backup: _backup, ...detail } = error.detail;
              wire.detail = detail;
            }
            postBridgeMessage(port, codec, "attach-ack", {
              alreadyBooted,
              error: wire,
            });
          },
        );
        break;
      }
      case "token-push": {
        // The tab pushed a fresh token (auth state change) — update the cache and satisfy any in-flight pull.
        tokenCache.push(payload as AttachPayload["token"]);
        break;
      }
      case "token-response": {
        const response = payload as TokenResponsePayload;
        // First response for the current pull wins; a stale/duplicate requestId is ignored.
        tokenCache.respond(response.requestId, response.token);
        break;
      }
      case "rpc": {
        const { op, args } = payload as RpcPayload;
        const id = envelope.id;
        if (closing) {
          postBridgeMessage(port, codec, "rpc-result", { ok: false, error: { message: "The worker is closing." } }, id);
          break;
        }
        inFlightRpcCount += 1;
        void (async () => {
          let result: RpcResultPayload;
          // An export artefact (backup tarball or diagnostic SQL) crosses zero-copy: transfer its
          // `ArrayBuffer` (rebuilt into a `File` tab-side, ADR-0035). Every other op's value
          // structured-clones in place with no transfer list.
          let transfer: BridgeTransferable[] | undefined;
          try {
            const active = client ?? (await bootPromise);
            if (!active) throw new Error("rpc before attach");
            const value = await dispatchRpc(active, op, args);
            transfer =
              op === "exportStore" || op === "exportDiagnostics" || op === "exportData"
                ? [(value as ExportArtefactWire).buffer]
                : undefined;
            result = { ok: true, value };
          } catch (error) {
            result = { ok: false, error: serializeError(error) };
          } finally {
            inFlightRpcCount -= 1;
          }
          // ADR-0059's ordering guarantee, for EVERY op rather than a curated list: several ops move the
          // started state (`ensureSynced`/`desync`/`discardEphemeral` explicitly, a `guardedQuery` or an
          // ordinary write implicitly, through the guard) and a rejected one may have moved it before it
          // failed — so publish here, after the dispatch settled either way and BEFORE the result is posted.
          // Events and results share one port and `MessagePort` delivery is FIFO, so on the tab
          // `await client.ensureSynced(["x"]); client.isSynced("x")` is already true. Deduped: an op that
          // changed nothing posts no event.
          publishSyncedIfChanged();
          postBridgeMessage(port, codec, "rpc-result", result, id, transfer);
        })();
        break;
      }
      case "subscribe": {
        const id = envelope.id;
        void handleSubscribe(port, id, payload as SubscribePayload).catch((error) => {
          postBridgeMessage(port, codec, "rpc-result", { ok: false, error: serializeError(error) }, id);
        });
        break;
      }
      case "unsubscribe": {
        const { queryId } = payload as { queryId: string };
        // Compose the SAME port-scoped key the subscribe used — a bare queryId lookup would collide with
        // another tab's identically-numbered subscription (see `subKeyFor`).
        const subKey = subKeyFor(port, queryId);
        const sub = liveSubs.get(subKey);
        if (sub) {
          // Non-blocking for the caller: the manager retains the teardown promise so `close()` awaits it.
          void sub.subscription.unsubscribe();
          liveSubs.delete(subKey);
        } else {
          // No live entry yet → the subscribe is still mid-await. Mark it cancelled so `handleSubscribe`
          // tears down the subscription it is about to create instead of recording it (ADR-0040 decision 1).
          const inFlight = pendingSubscribes.get(subKey);
          if (inFlight) inFlight.cancelled = true;
        }
        break;
      }
      case "wake": {
        // The signal requests a pass. The engine's gate still decides whether to send.
        wakeConvergence();
        break;
      }
      default:
        break;
    }
  };

  const detachPort = (port: BridgePort) => {
    ports.delete(port);
    attachedPorts.delete(port);
    for (const [subKey, sub] of liveSubs) {
      if (sub.port === port) {
        // Non-blocking: the manager retains the teardown promise so `close()` awaits it (ADR-0040 decision 1).
        void sub.subscription.unsubscribe();
        liveSubs.delete(subKey);
      }
    }
    // Also cancel every subscribe for this port still mid-await — its `handleSubscribe` will tear down the
    // subscription it is about to create rather than record it for a detached port (ADR-0040 decision 1).
    for (const pending of pendingSubscribes.values()) {
      if (pending.port === port) pending.cancelled = true;
    }
  };

  // The host's own placement identity for DIRECT connections (no bootstrapWorkerScope): minted once per host.
  const hostInstanceId = crypto.randomUUID();
  const connect = (port: BridgePort, connection?: { placementQueriesHandled?: boolean }) => {
    ports.add(port);
    const listener = (event: { data: unknown }) => {
      if (isDestroyQuery(event.data)) {
        if (connection?.placementQueriesHandled !== true) {
          port.postMessage({ [DESTROY_VERDICT_KEY]: { peers: attachedPorts.size } });
        }
        return;
      }
      // A DIRECTLY-connected host IS the in-scope engine home, so it answers the placement query itself —
      // `electionRequired: false`, exactly what `bootstrapWorkerScope`'s meta listener reports for SW-direct.
      // This makes "every host answers the placement query" true on EVERY transport (including plain test
      // ports), which a restore-bearing attach RELIES on: it awaits the reply to route the one-shot restore
      // artifact to the port that reaches the engine. The real SharedWorker bootstrap owns this query on
      // bootstrapped ports; answering here as well minted a second, unrelated identity and could poison teardown.
      if (isPlacementQuery(event.data)) {
        if (connection?.placementQueriesHandled !== true) {
          port.postMessage({
            [PLACEMENT_RESULT_KEY]: {
              engineHome: "shared-worker",
              electionRequired: false,
              swInstanceId: hostInstanceId,
            } satisfies PlacementQueryResult,
          });
        }
        return;
      }
      if (isBridgeEnvelope(event.data) && event.data.type === "detach") {
        detachPort(port);
        port.removeEventListener("message", listener);
        return;
      }
      onPortMessage(port, event.data);
    };
    port.addEventListener("message", listener);
    port.start?.();
  };

  const retireIdbHostIfIdle = (): Promise<void> | undefined => {
    if (closing || ports.size > 0 || inFlightRpcCount > 0 || client?.pgwasm.storage.kind !== "idb") return;
    return closeHost();
  };

  let hostClosePromise: Promise<void> | undefined;
  const closeHost = (): Promise<void> => (hostClosePromise ??= closeEngine());

  const closeEngine = async (): Promise<void> => {
    // Make the decision and stop accepting new attachments in the same turn.
    closing = true;
    const closeStartedAt = nowStamp();
    const retirementPhase = (phase: string, data?: Record<string, unknown>): void =>
      syncDebug("worker retirement phase", {
        phase,
        workerElapsedMs: Math.max(0, nowStamp() - closeStartedAt),
        ...(data ?? {}),
      });
    retirementPhase("host-close-started", {
      pendingSubscribes: inFlightSubscribes.size,
      liveSubscriptions: liveSubs.size,
      hasBoot: bootPromise !== null,
      hasProvisionedStore: provisioned !== null,
    });
    try {
      // Halt ALL engine activity BEFORE draining subscribes or disposing live queries (ADR-0040 + the halt-first
      // teardown rule): abort the shape-stream long-polls, the write fetches, and convergence NOW. Otherwise those
      // two steps below race an engine still committing shape data into the live queries they are trying to tear
      // down, and never settle — closeHost then parks before it ever reaches active.stop(). The awaited teardown is
      // unchanged; active.stop() below (idempotent halt inside) still runs the full close.
      const active = client ?? (bootPromise ? await bootPromise.catch(() => null) : null);
      active?.haltActivity();
      retirementPhase("activity-halted", { activeClient: active !== null });
      // Quiesce pending subscribes FIRST (ADR-0040 decision 1 — the pending-before-manager race): flip
      // `closing`, mark every mid-await subscribe cancelled, and await every in-flight `handleSubscribe` task.
      // This guarantees the manager exists (if any subscribe created one) BEFORE `dispose()` runs, and that no
      // subscribe can create a registration afterwards — each resumes into the `closing` early-bail instead.
      for (const pending of pendingSubscribes.values()) pending.cancelled = true;
      retirementPhase("pending-subscriptions-wait-started", { count: inFlightSubscribes.size });
      await Promise.allSettled([...inFlightSubscribes]);
      retirementPhase("pending-subscriptions-wait-completed");
      // Dispose the manager BEFORE `active.stop()` (ADR-0040 decision 1): it tears down every remaining live
      // registration and awaits ALL teardowns, so no fire-and-forget unsubscribe is still in flight when the
      // engine closes (the close-vs-unsubscribe hang). No-op when nothing ever subscribed.
      liveSubs.clear();
      retirementPhase("live-query-disposal-started");
      await liveManager?.dispose();
      retirementPhase("live-query-disposal-completed");
      retirementPhase("active-client-stop-started", { activeClient: active !== null });
      await active?.stop();
      retirementPhase("active-client-stop-completed");
      retirementPhase("host-close-completed");
    } catch (error) {
      retirementPhase("host-close-failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      ports.clear();
      // A torn-down host reports on nothing: stop the pending-provision heartbeat even when the attempt it
      // watches is the stalled one that never settles.
      if (provisionHeartbeat !== null) {
        clearInterval(provisionHeartbeat);
        provisionHeartbeat = null;
      }
      setSyncDebugSink(undefined);
    }
  };

  // ─── Global-scope auto-binding (real worker only; tests inject ports via connect) ─────────────────
  // ADR-0049 D1 + ADR-0050: a SharedWorker scope routes through the PLACEMENT bootstrap — it decides its engine
  // home once and gates every `onconnect` port on that decision (SW-direct host connect vs router-only
  // `attachTab`). WHEN the decision runs is the storage declaration's call (ADR-0050): a registry-attached
  // STATIC declaration is authoritative and decides at scope startup; a registry-silent scope DEFERS the
  // decision until the first port's declaration message arrives, because `backend: "idbfs"` selects SW-direct
  // and skips the probe — the declaration must be known before the probe can be (not) run. A dedicated engine
  // worker still delegates to `bindGlobalScope` (the step-9 control plane); a plain test/Node scope is a no-op.
  //
  // The static declaration is read off the DEFAULT registry (placement is decided before any attach settles a
  // role) — storage is a data-contract property, so role variants baked into one worker file share it.
  const staticStorage = getSyncRegistryStorage(options.registry);
  if (options.installGlobal === false) {
    // No global bootstrap runs (a plain host driven via `connect` in tests) — open the placement gate at once so
    // the first boot proceeds with no OPFS grant and no engine home (a plain scope has no browser placement).
    openPlacementGate();
  } else {
    bootstrapWorkerScope({
      connect,
      closeHost,
      peerCount: () => ports.size,
      // ADR-0050: the registry-attached static declaration, when present, decides placement at startup —
      // `backend: "idbfs"` means no probe, no election, in-SW idbfs engine (ADR-0049 D1's declared opt-out).
      ...(staticStorage ? { staticStorage } : {}),
      ...(options.executionLimit ? { executionLimit: options.executionLimit } : {}),
      onPlacement: (outcome) => {
        // The resolved OPFS grant + engine home for THIS scope: the SharedWorker placement decision (`shared-worker`
        // ⇒ granted in-scope engine, or a capability-absence idbfs fallback carrying `storageFallbackReason`), the
        // elected DEDICATED engine's OWN-scope probe (`elected-worker` carrying its real probe verdict), or a plain
        // test/Node scope (no home, no grant). Threaded into the boot's grant/BootReport and OPENS the boot gate.
        // ADR-0049 decision 12: `placementEngineHome` stamps the report; `placementFallbackReason` stamps the
        // capability-absence idbfs fallback's `storageFallbackReason`.
        placementOpfsAccess = outcome.opfsGranted;
        placementEngineHome = outcome.engineHome;
        placementFallbackReason = outcome.storageFallbackReason;
        openPlacementGate();
      },
    });
  }

  return {
    connect,
    whenBooted,
    close: closeHost,
  };
}

/**
 * Serialize a thrown value into the bridge's {@link BridgeErrorWire} shape. `name` is carried whenever the
 * error's is not the bare `"Error"` default, so a typed refusal (e.g. `RestoreTargetExistsError`) stays
 * type-detectable after the tab rebuilds it; `detail` only when structured.
 */
function serializeError(error: unknown): BridgeErrorWire {
  if (error instanceof ReadCacheResetRefusedError) {
    return { message: error.message, name: error.name, detail: { reason: error.reason } };
  }
  if (error instanceof ExecutionLimitMismatchError) {
    return { message: error.message, detail: executionLimitMismatchToWire(error) };
  }
  if (error instanceof ProvisionStalledError) {
    return { message: error.message, detail: provisionStalledToWire(error) };
  }
  if (error instanceof Error) {
    const detail = (error as Error & { detail?: unknown }).detail;
    return {
      message: error.message,
      ...(error.name && error.name !== "Error" ? { name: error.name } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
  }
  return { message: String(error) };
}

interface SharedWorkerConnectEvent {
  ports: BridgePort[];
}
/**
 * A message event that may carry transferred `MessagePort`s (the `ports` array). The engine-entry control plane
 * (ADR-0049 step 9) reads it for the delivered control channel and for each dynamically transferred pipe end.
 */
interface ScopeMessageEvent {
  data: unknown;
  ports?: readonly ControlPortLike[];
}
interface WorkerGlobalScopeLike {
  onconnect?: (event: SharedWorkerConnectEvent) => void;
  postMessage?: (message: unknown) => void;
  addEventListener?: (type: "message", listener: (event: ScopeMessageEvent) => void) => void;
  removeEventListener?: (type: "message", listener: (event: { data: unknown }) => void) => void;
  /** Present on a real `DedicatedWorkerGlobalScope` (`self.close()`); the entry self-closes on teardown. */
  close?: () => void;
}

/**
 * The structural `MessagePort` shape the engine-entry control plane needs: the control channel end delivered on
 * the implicit port, and each transferred pipe end wrapped into a {@link BridgePort}. No DOM lib — structural
 * typing only, matching the router's `RouterPort` discipline.
 */
interface ControlPortLike {
  postMessage: (message: unknown, transfer?: unknown[]) => void;
  addEventListener: (type: "message", listener: (event: ScopeMessageEvent) => void) => void;
  removeEventListener?: (type: "message", listener: (event: ScopeMessageEvent) => void) => void;
  start?: () => void;
}

/**
 * The literal key of the CONTROL-CHANNEL DELIVERY message (ADR-0049 step 9). The spawning coordinator's step-10
 * wiring posts `{ [CONTROL_PORT_DELIVERY_KEY]: true }` on the elected engine worker's IMPLICIT port WITH the
 * engine end of the announce control channel as a transferred `MessagePort`. The engine entry starts that port
 * and runs its control plane on it. Distinct namespace from the data-path bridge envelope and the `pgx0049`
 * control envelope, so it is unambiguous on the shared implicit-port transport.
 */
export const CONTROL_PORT_DELIVERY_KEY = "pgx0049ControlPort" as const;

/** Is this a control-channel DELIVERY message (`{ [CONTROL_PORT_DELIVERY_KEY]: true }`)? */
function isControlPortDelivery(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { [CONTROL_PORT_DELIVERY_KEY]?: unknown })[CONTROL_PORT_DELIVERY_KEY] === true
  );
}

/**
 * The elected-engine-worker CONTROL PLANE (ADR-0049 step 9) — grown on the dedicated-worker ENTRY, leaving the
 * engine CORE (`SyncWorkerHost.connect`) untouched. Runs on the delivered control channel:
 *
 * - `assign-identity` → remember it (gates every subsequent tagged message) and reply `engine-ready`. That
 *   signals CONTROL-plane readiness, NOT engine boot — the engine still boots lazily on the FIRST attach, as
 *   today (the first `connect-port` pipe's traffic drives `boot`).
 * - `connect-port` (matching identity) → reply `connect-port-ack` IMMEDIATELY (the router's engine-liveness
 *   proof: a dead engine's realm answers nothing and the router retires it), then wrap the transferred port into
 *   a {@link BridgePort} (started if it exposes `start()`, exactly as the implicit scope port is wrapped) and
 *   feed it to the SAME `connect(...)` the entry already uses N times — dynamic per-tab pipe acceptance (ADR D4).
 * - `control-ping` → reply `control-ack` with the assigned identity (or the ping's, pre-assignment) and the
 *   SAME `pingId`. Answered on the event loop, so a WASM-blocked engine cannot answer — which is exactly the
 *   execution-limit's liveness signal.
 * - `engine-retiring` (matching) → a no-op hook for now (flush opportunities are engine-CORE concerns wired in
 *   a later step).
 * - `engine-teardown` (matching) → reply `control-ack` with `pingId: -1` (the teardown ack the router relays)
 *   then self-close the scope AFTER a microtask, so the ack flushes before the worker goes.
 *
 * Stale (post-assignment mismatch) tagged messages are discarded via {@link shouldApplyControlMessage}.
 */
function startEngineControlPlane(
  controlPort: ControlPortLike,
  connect: (port: BridgePort) => void,
  closeScope: () => void,
): () => void {
  let assigned: EngineIdentity | undefined;
  const post = (message: EngineControlMessage): void => controlPort.postMessage(controlEnvelope(message));
  const listener = (event: ScopeMessageEvent): void => {
    const message = readControlEnvelope(event.data);
    if (message === undefined) return;
    switch (message.type) {
      case "assign-identity":
        assigned = message.identity;
        post({ type: "engine-ready", identity: message.identity });
        return;
      case "control-ping":
        post({ type: "control-ack", identity: assigned ?? message.identity, pingId: message.pingId });
        return;
      case "connect-port": {
        if (!shouldApplyControlMessage(assigned, message)) return; // stale → discard
        // Answer the router's liveness question FIRST — before the pipe is touched at all. The ack proves only
        // that this engine's realm still exists (the router's bounded window is armed on the delivery), and the
        // identity is the assigned one: the gate above just proved they are equal.
        post({ type: "connect-port-ack", identity: message.identity });
        const transferred = event.ports?.[0];
        if (!transferred) return;
        connect(wrapControlPortAsBridge(transferred));
        return;
      }
      case "engine-retiring":
        // No-op hook for now (matching-identity only) — later steps wire the engine-core flush opportunity.
        void shouldApplyControlMessage(assigned, message);
        return;
      case "engine-teardown":
        if (!shouldApplyControlMessage(assigned, message)) return; // stale → discard
        post({ type: "control-ack", identity: message.identity, pingId: -1 });
        // Defer the close a microtask so the teardown ack flushes before the scope goes.
        void Promise.resolve().then(closeScope);
        return;
      default:
        return;
    }
  };
  controlPort.addEventListener("message", listener);
  controlPort.start?.();
  // Return a disposer that detaches THIS plane's listener, so a repeat control-port delivery (the keepalive
  // SW-reconstruction re-announce, step 11b follow-up 2) can REPLACE this channel and have the old one ignored.
  return () => controlPort.removeEventListener?.("message", listener);
}

/** Wrap a transferred raw port into the {@link BridgePort} the engine's `connect(...)` consumes (started if able). */
function wrapControlPortAsBridge(port: ControlPortLike): BridgePort {
  port.start?.();
  return {
    postMessage: (message, transfer) => port.postMessage(message, transfer),
    addEventListener: (type, listener) => port.addEventListener(type, listener),
    removeEventListener: (type, listener) => port.removeEventListener?.(type, listener),
  };
}

/**
 * Bind the running global scope to `connect`. A `SharedWorkerGlobalScope` exposes `onconnect` (one event per
 * tab, each carrying a port); a dedicated `DedicatedWorkerGlobalScope` has no `onconnect` but IS itself the
 * single implicit port (`self.postMessage`/`addEventListener`). Neither exists in a plain test/Node context,
 * where the host is driven via {@link SyncWorkerHost.connect} directly — so this is a no-op there.
 *
 * `globalScope` defaults to `globalThis` (the real worker binding); tests inject a fake scope to exercise the
 * dedicated-worker control-plane arm (ADR-0049 step 9) without a real Worker.
 */
export function bindGlobalScope(connect: (port: BridgePort) => void, globalScope: unknown = globalThis): void {
  const scope = globalScope as WorkerGlobalScopeLike;
  const hasSharedWorkerScope =
    typeof (globalScope as { SharedWorkerGlobalScope?: unknown }).SharedWorkerGlobalScope !== "undefined";
  const hasDedicatedWorkerScope =
    typeof (globalScope as { DedicatedWorkerGlobalScope?: unknown }).DedicatedWorkerGlobalScope !== "undefined";

  if (hasSharedWorkerScope) {
    scope.onconnect = (event: SharedWorkerConnectEvent) => {
      const port = event.ports[0];
      if (port) connect(port);
    };
    return;
  }
  if (hasDedicatedWorkerScope && scope.postMessage && scope.addEventListener && scope.removeEventListener) {
    // The dedicated worker's own global scope IS the single implicit port (the tab's engine port). Wrap it as a
    // bridge port and connect it — the same engine serves that one port for the worker's whole lifetime.
    const scopePort: BridgePort = {
      postMessage: (message: unknown) => scope.postMessage!(message),
      addEventListener: (type, listener) => scope.addEventListener!(type, listener),
      removeEventListener: (type, listener) => scope.removeEventListener!(type, listener),
    };
    connect(scopePort);
    // ADR-0049 step 9 (elected engine home): the implicit port ALSO carries the control-channel DELIVERY
    // message. On it, start the engine's control plane — dynamic pipe acceptance, probe replies, and
    // retirement/teardown — all identity-tagged. The engine CORE is untouched: transferred pipes flow into the
    // SAME `connect` above. The scope port's own baseline connect is unchanged.
    // A repeat delivery REPLACES the live control plane (ADR-0049 step 11b follow-up 2): when the leader-keepalive
    // reconstructs a dead SharedWorker it re-announces with a FRESH control channel and re-delivers this engine's
    // end. Dispose the previous plane's listener first so stale traffic on the dead old channel is ignored; the
    // engine CORE (`connect`) is untouched — pipes still flow into the same engine.
    let disposeControlPlane: (() => void) | undefined;
    scope.addEventListener("message", (event: ScopeMessageEvent) => {
      if (!isControlPortDelivery(event.data)) return;
      const controlPort = event.ports?.[0];
      if (!controlPort) return;
      disposeControlPlane?.();
      disposeControlPlane = startEngineControlPlane(controlPort, connect, () => scope.close?.());
    });
  }
}

// ─── ADR-0049 D1: the SharedWorker placement bootstrap ───────────────────────────────────────────────
// The SharedWorker arm decides its ENGINE HOME once at startup and gates each tab connection on that decision:
// `shared-worker` (SW-direct) connects the port to the in-scope engine host; `elected-worker` (router-only)
// hands the port to a `createEngineRouter` and NEVER boots the engine in-scope. The probe is UNCONDITIONAL —
// every scope runs `decideSwPlacement` — with ONE exception: a registry declaring `backend: "idbfs"`
// (`deps.declaredIdbfs`) skips the probe and binds the in-SW engine host on idbfs (the declared mode). Both modes
// answer a tab's PLACEMENT query and DESTROY peer-count query; SW-direct additionally answers `pgx0049` keepalive
// pings on each port (the router owns those in elected mode). A dedicated-worker scope (the elected engine worker)
// still routes through `bindGlobalScope` (the step-9 control plane), unchanged.

/**
 * The PLACEMENT-QUERY envelope key: a tab posts `{ [PLACEMENT_QUERY_KEY]: true }` on its SharedWorker
 * connection to learn the engine home; the SharedWorker replies `{ [PLACEMENT_RESULT_KEY]: PlacementQueryResult }`.
 * A distinct namespace from the data-path bridge envelope and the `pgx0049` control envelope, so it is
 * unambiguous on the shared tab↔SharedWorker transport (the attach client reads it off the raw message).
 */
export const PLACEMENT_QUERY_KEY = "pgx0049Placement" as const;
/** The reply to a {@link PLACEMENT_QUERY_KEY} query — carries the engine home, `electionRequired`, and SW id. */
export const PLACEMENT_RESULT_KEY = "pgx0049PlacementResult" as const;
/**
 * The DESTROY peer-count query key (ADR-0049 D8, plan fault row "`destroy()` with peers attached → refused").
 * A tab about to destroy the store posts `{ [DESTROY_QUERY_KEY]: true }`; the SharedWorker — which alone knows
 * the attached-tab count — replies `{ [DESTROY_VERDICT_KEY]: { peers } }`. `peers` INCLUDES the querying tab, so
 * `peers > 1` means other tabs still hold the store and destruction is refused.
 */
export const DESTROY_QUERY_KEY = "pgx0049DestroyQuery" as const;
/** The reply to a {@link DESTROY_QUERY_KEY} query — the attached-tab count (querying tab included). */
export const DESTROY_VERDICT_KEY = "pgx0049DestroyVerdict" as const;
/**
 * The DECLARATION-MESSAGE envelope key (ADR-0050): the tab posts `{ [DECLARATION_KEY]: SyncStorageDeclaration }`
 * on EVERY worker port BEFORE its placement query — always, even when the app declared nothing (an empty `{}`
 * meaning "no opinion: capability defaults"). The bootstrap defers its placement decision until the first one
 * arrives (a registry-attached static declaration decides at startup instead), binds the first arrival for the
 * worker/store lifetime, and refuses explicit conflicts. The worker NAME carries the store path only — never
 * configuration; that was the fault this key replaces.
 */
export const DECLARATION_KEY = "pgx0050Declaration" as const;
/**
 * The reply when a declaration (or an engine-bound message on an undeclared port) is REFUSED (ADR-0050):
 * `{ [DECLARATION_REFUSED_KEY]: { message, name } }`. `name` is the stable typed-error name
 * (`StorageDeclarationRefusedError`) so the tab rebuilds the refusal typed and fails its boot loudly —
 * never a silent old value, never a hang.
 */
export const DECLARATION_REFUSED_KEY = "pgx0050DeclarationRefused" as const;

/** The {@link DECLARATION_REFUSED_KEY} reply payload. */
export interface DeclarationRefusedWire {
  message: string;
  /** The stable typed-error name (`StorageDeclarationRefusedError`) for the tab-side rebuild. */
  name: string;
}

/** The placement a tab learns from the SharedWorker (the reply payload under {@link PLACEMENT_RESULT_KEY}). */
export interface PlacementQueryResult {
  engineHome: SwPlacementResult["engineHome"];
  /** True in `elected-worker` mode — the tab's election coordinator must spawn the engine worker. */
  electionRequired: boolean;
  swInstanceId: string;
  /**
   * The SharedWorker's OWN script URL (`self.location.href`, ADR-0049 D5). In `elected-worker` mode the winning
   * tab constructs the elected engine as `new Worker(swScriptUrl, { type: "module" })` — the worker entry is
   * dual-scope (one file serves both homes), so no consumer wiring is needed; a `createEngineWorker` override is
   * only for entries that cannot be reconstructed from their URL as a module worker. Absent when the scope cannot
   * report its location (a plain test scope) — then a tab with no override fails attach with a typed wiring error.
   */
  swScriptUrl?: string;
}

/** The SharedWorker placement bootstrap's dependencies (all injected so it is unit-testable off-worker). */
export interface SharedWorkerBootstrapDeps {
  /** The engine host `connect` — used in SW-direct (`shared-worker`) placement to pipe a port to the in-scope engine. */
  connect: (port: BridgePort, connection?: { placementQueriesHandled?: boolean }) => void;
  /** Quiesce and close the in-scope host before SW-direct destruction acknowledges handle release. */
  closeHost?: () => Promise<void>;
  /** Current attached-tab count for the DESTROY verdict in SW-direct mode (the host's own port set). */
  peerCount: () => number;
  /** The opt-in execution limit, threaded into the router in `elected-worker` (router-only) placement. */
  executionLimit?: ExecutionLimitConfig;
  /**
   * The registry-attached STATIC storage declaration (ADR-0050) — authoritative when present: it binds the
   * store's declaration and decides placement AT SCOPE STARTUP (no wait for a declaration message).
   * `backend: "idbfs"` skips the probe entirely and binds the in-SharedWorker engine host on idbfs (ADR-0049
   * D1's declared opt-out — the declared mode, not a fallback); any other resolution runs the UNCONDITIONAL
   * placement probe. Absent: the scope is registry-silent and DEFERS its placement decision until the first
   * port's declaration message arrives (whose explicit fields then bind).
   */
  staticStorage?: SyncStorageDeclaration;
  /** Test seam: inject the placement decision (a fake probe result) instead of the real {@link decideSwPlacement}. */
  decidePlacement?: () => Promise<SwPlacementResult>;
  /** Defaults to `globalThis`; tests inject a fake SharedWorker scope. */
  globalScope?: unknown;
  /**
   * Notified once the placement grant for THIS scope resolves (SharedWorker decision, dedicated-engine probe, or
   * the plain-scope immediate settle). The entry threads `opfsGranted` into its `hasOpfsSyncAccess` boot grant and
   * `engineHome` into the BootReport, and opens its boot gate. `engineHome` is `undefined` for a plain test/Node
   * scope (no home) so the report omits it, exactly as before placement.
   */
  onPlacement?: (outcome: PlacementBootstrapOutcome) => void;
  /**
   * Test seam: inject the DEDICATED elected-engine scope's OPFS probe (a fake verdict) instead of the real
   * {@link probeOpfsSyncAccess}. Defaults to the real probe (invariant 8 — a real `createSyncAccessHandle` open in
   * the engine's own scope, per boot, never sniffed or cached).
   */
  probe?: () => Promise<PlacementProbeResult>;
}

/** The resolved placement grant for a worker scope, threaded to the entry's boot grant + BootReport engine home. */
export interface PlacementBootstrapOutcome {
  /** The engine home for this scope; `undefined` for a plain test/Node scope (the report then omits it). */
  engineHome: SwPlacementResult["engineHome"] | undefined;
  /** True when THIS scope actually holds OPFS sync-access (in-scope SW-direct, or the elected engine's own probe). */
  opfsGranted: boolean;
  /**
   * The verbatim reason this scope's engine opened IDBFS while OPFS was CAPABLE (ADR-0049 D1/D12, a
   * capability-absence fallback) — stamped into the boot's `storageFallbackReason`. Absent on a granted opfs boot
   * AND on the declared `backend: "idbfs"` mode (the contract, not a fallback).
   */
  storageFallbackReason?: string;
}

/** Is this a raw `{ [PLACEMENT_QUERY_KEY]: true }` placement query? */
function isPlacementQuery(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { [PLACEMENT_QUERY_KEY]?: unknown })[PLACEMENT_QUERY_KEY] === true
  );
}

/** Is this a raw `{ [DESTROY_QUERY_KEY]: true }` destroy peer-count query? */
function isDestroyQuery(data: unknown): boolean {
  return (
    typeof data === "object" && data !== null && (data as { [DESTROY_QUERY_KEY]?: unknown })[DESTROY_QUERY_KEY] === true
  );
}

/** Narrow a raw `{ [DECLARATION_KEY]: SyncStorageDeclaration }` declaration message, or `undefined` for foreign traffic. */
function readDeclarationMessage(data: unknown): SyncStorageDeclaration | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const raw = (data as { [DECLARATION_KEY]?: unknown })[DECLARATION_KEY];
  if (typeof raw !== "object" || raw === null) return undefined;
  return raw as SyncStorageDeclaration;
}

/** A declared field with a value outside the contract's vocabulary — refused loudly, never ignored (ADR-0050). */
function invalidDeclarationField(declaration: SyncStorageDeclaration): string | undefined {
  if (declaration.backend !== undefined && !isStorageBackend(declaration.backend)) {
    return `backend "${String(declaration.backend)}"`;
  }
  if (declaration.durability !== undefined && !isStorageDurability(declaration.durability)) {
    return `durability "${String(declaration.durability)}"`;
  }
  if (declaration.build !== undefined && !isStorageBuild(declaration.build)) {
    return `build "${String(declaration.build)}"`;
  }
  // ADR-0050 addendum 2026-09-08: a declared engine must be `{ module }` naming an absolute or
  // origin-relative module URL. A malformed one is refused here rather than at the first mint, so a
  // typo surfaces at the handshake instead of halfway through a boot.
  if (declaration.engine !== undefined && !isStorageEngineDeclaration(declaration.engine)) {
    return `engine ${JSON.stringify(declaration.engine)}`;
  }
  return undefined;
}

/**
 * Bootstrap the running worker scope for ADR-0049 placement. A SharedWorker scope runs the placement decision
 * and gates every `onconnect` port on it ({@link wireSharedWorkerPlacement}); any other scope (the dedicated
 * elected-engine worker, or a plain test/Node scope) delegates to {@link bindGlobalScope} unchanged. Called by
 * `defineSyncWorker` in place of the old direct `bindGlobalScope(connect)`.
 */
export function bootstrapWorkerScope(deps: SharedWorkerBootstrapDeps): void {
  const globalScope = deps.globalScope ?? globalThis;
  const hasSharedWorkerScope =
    typeof (globalScope as { SharedWorkerGlobalScope?: unknown }).SharedWorkerGlobalScope !== "undefined";
  if (hasSharedWorkerScope) {
    // ADR-0050: the storage declaration decides HOW placement runs. A registry-attached static declaration
    // binds and decides at startup; a registry-silent scope defers to the first port's declaration message.
    // Either way, `backend: "idbfs"` never probes (ADR-0049 D1's declared opt-out — SW-direct on idbfs, the
    // declared mode, not a fallback) and any other resolution runs the UNCONDITIONAL placement probe.
    wireSharedWorkerPlacement(deps, globalScope);
    return;
  }
  const hasDedicatedWorkerScope =
    typeof (globalScope as { DedicatedWorkerGlobalScope?: unknown }).DedicatedWorkerGlobalScope !== "undefined";
  if (hasDedicatedWorkerScope) {
    // ADR-0049 D1 (elected engine self-probe): the elected DEDICATED engine holds OPFS access in its OWN scope, so
    // it probes THIS scope's real `createSyncAccessHandle` (invariant 8 — per boot, never sniffed/cached) and
    // threads the verdict as the `elected-worker` home's OPFS grant, opening the boot gate. The step-9 control plane
    // (dynamic pipe acceptance, probe replies, teardown) is still wired by `bindGlobalScope`, unchanged. A DENIED
    // dedicated probe is capability absence in this home: the engine opens idbfs, and the outcome carries a verbatim
    // `storageFallbackReason` so the boot's BootReport shows the fallback (decision 12) rather than a silent idb.
    bindGlobalScope(deps.connect, globalScope);
    const probe = deps.probe ?? probeOpfsSyncAccess;
    void probe().then(
      (result) =>
        deps.onPlacement?.({
          engineHome: "elected-worker",
          opfsGranted: result.granted,
          ...(result.granted
            ? {}
            : { storageFallbackReason: `elected engine OPFS probe denied (${result.error ?? "no attribution"})` }),
        }),
      // The probe answers (never rejects); this guard only protects against an injected fake that throws — still
      // open the gate with no grant so the boot cannot deadlock, falling back to the honest idb backend.
      () =>
        deps.onPlacement?.({
          engineHome: "elected-worker",
          opfsGranted: false,
          storageFallbackReason: "elected engine OPFS probe threw",
        }),
    );
    return;
  }
  // A plain test/Node scope: no engine home, no OPFS grant — settle the gate immediately (no browser placement).
  bindGlobalScope(deps.connect, globalScope);
  deps.onPlacement?.({ engineHome: undefined, opfsGranted: false });
}

/** Per-port bootstrap state (ADR-0050): declared gates engine routing; queries queue until placement resolves. */
interface BootstrapPortState {
  /** This port's declaration message arrived (and was compatible) — the routing gate (contract point 3). */
  declared: boolean;
  /** The port was handed to the engine host / router (exactly once). */
  routed: boolean;
  /** Placement/destroy queries that arrived before the placement decision — answered on resolve, in order. */
  queuedQueries: unknown[];
  /** A DECLARED port's engine-bound/control traffic that arrived while placement was still pending — redelivered
      in arrival order after routing (the sender contract is "declaration first, then anything", ADR-0050). */
  queuedTraffic: Array<{ data: unknown; ports?: readonly ControlPortLike[] }>;
}

/**
 * Wire the SharedWorker arm for placement (ADR-0049 D1 + ADR-0050). Every `onconnect` port is started
 * immediately under a live meta listener; the placement decision runs when the store's storage declaration is
 * KNOWN — at scope startup for a registry-attached static declaration, else on the FIRST port's declaration
 * message (`backend: "idbfs"` never probes; anything else runs the unconditional probe). The first arrival
 * binds the declaration for the worker lifetime; later explicit conflicts — and engine-bound traffic on a
 * port that has not declared — are refused typed (`DECLARATION_REFUSED_KEY`), never silently honoured. A port
 * is routed to the engine host (`shared-worker`) or the router (`elected-worker`) once it has declared AND
 * placement is resolved; placement/destroy queries queue until the decision and are answered after routing,
 * so a conforming tab's engine-bound follow-up always finds the engine listener installed.
 */
function wireSharedWorkerPlacement(deps: SharedWorkerBootstrapDeps, globalScope: unknown): void {
  const scope = globalScope as WorkerGlobalScopeLike;
  const decide = deps.decidePlacement ?? (() => decideSwPlacement());
  // The SharedWorker's own script URL (ADR-0049 D5) — reported in the placement reply so the winning tab can
  // construct the elected engine as `new Worker(swScriptUrl, { type: "module" })` with no consumer wiring. Absent
  // when the scope cannot report its location (a plain test scope); a tab with no override then fails attach typed.
  const swScriptUrl = (globalScope as { location?: { href?: string } }).location?.href;
  let placement: SwPlacementResult | undefined;
  let router: EngineRouter | undefined;
  // Whether a `shared-worker` home holds the OPFS grant — true only on the PROBING path (a granted probe placed
  // the engine in-scope on OPFS-repacked); false when `backend: "idbfs"` was declared (no probe ran). A
  // capability-absence fallback (`storageFallbackReason`) is idbfs regardless.
  let opfsGrantedForSharedHome = false;
  // ADR-0050: the store's BOUND storage declaration — the registry-attached static declaration at wire time,
  // else the first declaration message's resolution. Immutable once set; later arrivals only confirm.
  let boundDeclaration: ResolvedStorageDeclaration | undefined;
  let decisionStarted = false;
  const portStates = new Map<BridgePort, BootstrapPortState>();
  let sharedHostTeardown: Promise<{ error?: BridgeErrorWire }> | undefined;

  const currentPeerCount = (): number =>
    placement?.engineHome === "elected-worker" ? (router?.tabCount() ?? 0) : deps.peerCount();

  /** Refuse a declaration (or a pre-declaration engine-bound message) TYPED on the offending port (ADR-0050). */
  const refuseDeclaration = (port: BridgePort, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    port.postMessage({
      [DECLARATION_REFUSED_KEY]: { message, name: "StorageDeclarationRefusedError" } satisfies DeclarationRefusedWire,
    });
  };

  /** Answer a queued-or-live placement query on `port` from the RESOLVED placement. */
  const answerPlacementQuery = (port: BridgePort): void => {
    const live = placement!;
    port.postMessage({
      [PLACEMENT_RESULT_KEY]: {
        engineHome: live.engineHome,
        electionRequired: live.engineHome === "elected-worker",
        swInstanceId: live.swInstanceId,
        ...(swScriptUrl !== undefined ? { swScriptUrl } : {}),
      } satisfies PlacementQueryResult,
    });
  };

  /**
   * Redeliver one queued traffic entry by re-dispatching a real `message` event on the port — EXACTLY
   * equivalent to live delivery: every listener registered by then (the meta listener AND the routed engine
   * host's / router's) sees it in registration order, each ignoring the other's traffic as they already do on
   * a live routed port. Requires an EventTarget-backed port (every real MessagePort is; structural test ports
   * must be too to exercise replay — without `dispatchEvent` the entry is dropped, the pre-queue behavior).
   */
  const redeliver = (port: BridgePort, entry: { data: unknown; ports?: readonly ControlPortLike[] }): void => {
    const target = port as unknown as { dispatchEvent?: (event: unknown) => boolean };
    if (typeof target.dispatchEvent !== "function" || typeof MessageEvent === "undefined") return;
    target.dispatchEvent(
      new MessageEvent("message", {
        data: entry.data,
        ...(entry.ports ? { ports: entry.ports as unknown as MessagePort[] } : {}),
      }),
    );
  };

  /** Hand a declared port to the resolved engine home — the host (SW-direct) or the router (elected). */
  const routePort = (port: BridgePort, state: BootstrapPortState): void => {
    if (state.routed) return;
    state.routed = true;
    if (placement!.engineHome === "shared-worker") {
      deps.connect(port, { placementQueriesHandled: true });
    } else {
      router!.attachTab(port as unknown as RouterPort);
    }
  };

  /** A port's declaration message: bind the first (start the decision), confirm-or-refuse the rest (ADR-0050). */
  const handleDeclaration = (port: BridgePort, state: BootstrapPortState, wire: SyncStorageDeclaration): void => {
    const invalid = invalidDeclarationField(wire);
    if (invalid !== undefined) {
      refuseDeclaration(port, new StorageDeclarationRefusedError(`storage declaration carries an unknown ${invalid}`));
      return;
    }
    if (boundDeclaration === undefined) {
      // First arrival binds (the registry-silent scope; a static declaration bound at wire time instead). A
      // single wire source cannot conflict with an absent static one, so this resolution never throws here.
      boundDeclaration = resolveStorageDeclaration(deps.staticStorage, wire);
      state.declared = true;
      startDecision(boundDeclaration.backend);
    } else {
      try {
        assertStorageDeclarationCompatible(boundDeclaration, wire);
      } catch (error) {
        refuseDeclaration(port, error);
        return;
      }
      state.declared = true;
    }
    if (placement !== undefined) routePort(port, state);
  };

  const installPortListener = (port: BridgePort, state: BootstrapPortState): void => {
    // The meta listener is installed (and the port STARTED) at `onconnect`, before any placement exists — it
    // must be, because the declaration message that UNBLOCKS the placement decision arrives on this port
    // (ADR-0050). It answers the placement + destroy-peer queries on EVERY port (both modes, queued until the
    // decision resolves) and, per mode:
    //   - SW-direct: the `pgx0049` keepalive control-ping (the router owns that in elected mode).
    //   - elected: the tab's `engine-announce` — the SW-side translation into `router.announceEngine`, handing
    //     the transferred router-end control port to the router so it stamps an identity + pipes the tabs (the
    //     router itself does not react to `engine-announce`; the SharedWorker scope drives it).
    // It coexists with the host's / router's own listener on the same port: each ignores the other's traffic.
    const metaListener = (event: { data: unknown; ports?: readonly ControlPortLike[] }): void => {
      const data = event.data;
      const declaration = readDeclarationMessage(data);
      if (declaration !== undefined) {
        handleDeclaration(port, state, declaration);
        return;
      }
      if (isPlacementQuery(data) || isDestroyQuery(data)) {
        // Meta queries: answerable the moment placement resolves (declaration-independent — a query is not
        // engine-bound), queued in arrival order until then.
        if (placement === undefined) {
          state.queuedQueries.push(data);
          return;
        }
        if (isPlacementQuery(data)) answerPlacementQuery(port);
        else port.postMessage({ [DESTROY_VERDICT_KEY]: { peers: currentPeerCount() } });
        return;
      }
      if (!state.declared && isBridgeEnvelope(data)) {
        // Contract point 3 (ADR-0050): an engine-bound message (provision/attach/…) before this port's
        // declaration is a protocol violation — refused typed, never buffered, never silently dropped. The
        // port itself is not poisoned: a declaration may still arrive and route it.
        refuseDeclaration(
          port,
          new StorageDeclarationRefusedError(
            "engine-bound message received before the port's storage declaration — the declaration message " +
              "must precede provision/attach on every worker port (ADR-0050)",
          ),
        );
        return;
      }
      if (placement === undefined) {
        // A DECLARED port's engine-bound/control traffic while the placement decision is still pending: the
        // sender contract is "declaration first, then anything" (ADR-0050) — a bridge-silence reconnect or a
        // keepalive SW reconstruction posts declaration + attach/announce back-to-back without awaiting a
        // placement reply. QUEUE it and redeliver after routing (the drain), never drop it. Undeclared-port
        // control traffic and non-protocol junk keep the drop (a conforming sender always declares first).
        if (state.declared && (isBridgeEnvelope(data) || readControlEnvelope(data) !== undefined)) {
          state.queuedTraffic.push({ data, ...(event.ports?.length ? { ports: event.ports } : {}) });
        }
        return;
      }
      const control = readControlEnvelope(data);
      if (placement.engineHome === "shared-worker") {
        if (control?.type === "control-ping") {
          port.postMessage(
            controlEnvelope({ type: "control-ack", identity: control.identity, pingId: control.pingId }),
          );
          return;
        }
        if (control?.type === "engine-teardown") {
          const sharedIdentity: EngineIdentity = { swInstanceId: placement.swInstanceId, generation: 0 };
          if (!shouldApplyControlMessage(sharedIdentity, control)) return;
          // SW-direct destruction is supervised by the tab, but the exclusive store handles live here. Close
          // the in-scope host first; only the reserved teardown ack proves that quiescence to the tab. The
          // SharedWorker scope then closes itself so a later attach starts a fresh, rebootable host even when
          // `extendedLifetime` would otherwise retain this closed scope.
          sharedHostTeardown ??= Promise.resolve()
            .then(() => deps.closeHost?.())
            .then(
              () => ({}),
              (error: unknown) => ({ error: serializeError(error) }),
            );
          void sharedHostTeardown.then((result) => {
            port.postMessage(
              controlEnvelope({
                type: "control-ack",
                identity: sharedIdentity,
                pingId: -1,
                ...(result.error ? { error: result.error } : {}),
              }),
            );
            // A task boundary, not merely a microtask: give the posted success/failure acknowledgement a delivery
            // turn before closing the SharedWorker global. A close failure poisons this lifetime just as surely as
            // a successful close retires it; never retain a rejected teardown promise in a live scope.
            globalThis.setTimeout(() => scope.close?.(), 0);
          });
        }
        return;
      }
      // elected-worker (router-only): the tab's coordinator drives leadership over this port.
      //   - `leader-granted`: the newly-granted leader is about to (re)spawn its engine. Open the router's handoff
      //     window NOW (fan `leader-granted` to EVERY tab) so in-flight ops settle by outcome and new ops QUEUE
      //     across the spawn→announce→pipe gap, then flush onto the fresh pipe (invariants 5 + 9). Without this the
      //     coordinator's `leader-granted` was DROPPED here, so on a leadership change (succession) a tab kept
      //     dispatching onto the DEAD engine's pipe until the replacement pipe arrived — the elected-flow gap the
      //     step-12 succession/relocation lanes surfaced (the router already owned `openHandoff`; nothing called it).
      //   - `engine-announce`: translate into `router.announceEngine`, handing the transferred router-end control
      //     port to the router so it stamps an identity + pipes the tabs (the router does not react to it itself).
      if (control?.type === "leader-granted") {
        router!.openHandoff("leader-granted");
        return;
      }
      if (control?.type === "engine-announce") {
        const announced = event.ports?.[0];
        if (announced) router!.announceEngine(announced as unknown as RouterPort);
        return;
      }
      // ADR-0049 D1 capability-absence fallback: the tab's elected DEDICATED engine probed its OWN scope and was
      // DENIED — no home on this platform can hold sync-access handles. Abandon election and boot the IN-SCOPE
      // idbfs engine here (with the registry-declared durability), stamping the reported reason into the fallback
      // boot's `storageFallbackReason` (decision 12). This tab's port is connected to the in-scope host now; other
      // tabs re-establish through their placement re-query on reconnect.
      if (control?.type === "engine-fallback") {
        fallBackToIdbfs(control.reason, port);
      }
    };
    port.addEventListener("message", metaListener);
    port.start?.();
  };

  // ADR-0049 D1: flip a router-only (`elected-worker`) scope to the in-SharedWorker IDBFS fallback when the elected
  // engine reports its own probe was denied (capability absence in every home). Idempotent — the first report wins.
  // Re-threads the placement onto the entry (so the lazily-booting in-scope engine opens idbfs with the fallback
  // reason) and connects the reporting tab's port to the in-scope host. Peer tabs re-establish via placement re-query.
  let fellBack = false;
  const fallBackToIdbfs = (reason: string, reportingPort: BridgePort): void => {
    if (fellBack) return;
    fellBack = true;
    placement = { engineHome: "shared-worker", swInstanceId: placement?.swInstanceId ?? crypto.randomUUID() };
    deps.onPlacement?.({ engineHome: "shared-worker", opfsGranted: false, storageFallbackReason: reason });
    deps.connect(reportingPort, { placementQueriesHandled: true });
  };

  /**
   * Run the placement decision for the BOUND backend (ADR-0050) — exactly once, the moment the declaration is
   * known (scope startup for a static declaration, first declaration message otherwise). `idbfs` NEVER probes:
   * the engine binds in-SharedWorker on idb, the declared mode, not a fallback (ADR-0049 D1). Anything else
   * runs the unconditional probe.
   */
  function startDecision(backend: ResolvedStorageDeclaration["backend"]): void {
    if (decisionStarted) return;
    decisionStarted = true;
    let decision: Promise<SwPlacementResult>;
    if (backend === "idbfs") {
      decision = Promise.resolve({ engineHome: "shared-worker", swInstanceId: crypto.randomUUID() });
    } else {
      opfsGrantedForSharedHome = true;
      decision = decide();
    }
    void decision.then((result) => {
      placement = result;
      // `shared-worker` ⇒ the engine boots in-scope: holding OPFS access on a GRANTED probe, or on IDBFS with a
      // `storageFallbackReason` when the decision is a capability-absence fallback (or the declared idbfs mode,
      // no reason). `elected-worker` ⇒ router-only, no in-scope grant (each tab's elected DEDICATED engine
      // probes its own scope). Thread grant + home + fallback reason, open the boot gate.
      const isSharedFallback = result.engineHome === "shared-worker" && result.storageFallbackReason !== undefined;
      deps.onPlacement?.({
        engineHome: result.engineHome,
        opfsGranted: result.engineHome === "shared-worker" && opfsGrantedForSharedHome && !isSharedFallback,
        ...(isSharedFallback ? { storageFallbackReason: result.storageFallbackReason } : {}),
      });
      if (result.engineHome === "elected-worker") {
        router = createEngineRouter({
          swInstanceId: result.swInstanceId,
          ...(deps.executionLimit ? { executionLimit: deps.executionLimit } : {}),
        });
      }
      // Drain: route every DECLARED port first (the engine listener must exist before the tab's next message),
      // THEN answer its queued meta queries — the conforming tab only sends engine-bound traffic after the
      // placement reply, so this ordering closes the gap by construction. Queued declared-port traffic (a
      // reconnect's attach, a reconstruction's announce) redelivers LAST, onto the fully-routed port.
      for (const [port, state] of portStates) {
        if (state.declared) routePort(port, state);
        for (const queued of state.queuedQueries) {
          if (isPlacementQuery(queued)) answerPlacementQuery(port);
          else port.postMessage({ [DESTROY_VERDICT_KEY]: { peers: currentPeerCount() } });
        }
        state.queuedQueries.length = 0;
        const traffic = state.queuedTraffic.splice(0);
        for (const entry of traffic) redeliver(port, entry);
      }
    });
  }

  // ADR-0050: a registry-attached static declaration is authoritative — bind it and decide at scope startup,
  // no wait. (A registry-silent scope binds off the first declaration message instead; see handleDeclaration.)
  if (deps.staticStorage !== undefined) {
    boundDeclaration = resolveStorageDeclaration(deps.staticStorage, undefined);
    startDecision(boundDeclaration.backend);
  }

  scope.onconnect = (event: SharedWorkerConnectEvent) => {
    const port = event.ports[0];
    if (!port) return;
    // Start every port immediately under the live meta listener (ADR-0050): the declaration message that
    // unblocks the deferred placement decision arrives here, so the old buffer-unstarted-until-placement gate
    // is structurally impossible now. Engine routing is still gated — per port — on declared + resolved.
    const state: BootstrapPortState = { declared: false, routed: false, queuedQueries: [], queuedTraffic: [] };
    portStates.set(port, state);
    installPortListener(port, state);
  };
}
