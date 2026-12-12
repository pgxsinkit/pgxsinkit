import { afterEach, describe, expect, it, mock } from "bun:test";

import { bigint, boolean, uuid, varchar } from "drizzle-orm/pg-core";

import {
  attachSyncRegistryStorage,
  defineSyncRegistry,
  defineSyncTable,
  type MutationEnvelope,
} from "@pgxsinkit/contracts";
// Protocol-tier tests for the ADR-0032 S3 bridge extensions: the pre-spawned (schemaless) store the spare
// flow needs (`provision` → `provision-ack`, adopted by the first `attach`), the role-selected registry
// (`config.role` → `resolveRegistry`), and the Offline toggle over the bridge (`set-online` gating the
// worker's outbound convergence). Driven over a bun `MessageChannel` — NO actual Worker — exactly like
// worker-bridge.test.ts.
import { createPgwasm } from "@pgxsinkit/pgwasm";
import { cBuild } from "@pgxsinkit/pgwasm-c";
import { prepopulatedDataDir } from "@pgxsinkit/pgwasm-c/prepopulated";
import { live } from "@pgxsinkit/pgwasm/live";

import {
  attachSyncClient,
  type BridgeEnvelope,
  defineSyncWorker,
  identityCodec,
  isBridgeEnvelope,
  type PgwasmClient,
  provisionSyncWorker,
  type SyncWorkerHost,
} from "../../packages/client/src/index";
import { STORE_META_DATABASE } from "../../packages/client/src/store-meta";
import {
  opfsCommitmentSentinelPath,
  opfsStoreDirectoryPath,
  storeIdentityComponent,
  storeIndexedDbDatabaseName,
} from "../../packages/client/src/store-path";
import { memoryStoreForTests, testStoreAcknowledgment } from "../../packages/client/src/testing";

const todosRegistry = defineSyncRegistry({
  todos: defineSyncTable({
    tableName: "todos",
    makeColumns: () => ({
      id: uuid("id").primaryKey(),
      title: varchar("title", { length: 200 }).notNull(),
      done: boolean("done").notNull(),
      updatedAtUs: bigint("updated_at_us", { mode: "bigint" }).notNull(),
    }),
    mode: "readwrite",
    conflictPolicy: "last-write-wins",
    governance: {
      managedFields: [{ column: "updatedAtUs", applyOn: ["create", "update"], strategy: "nowMicroseconds" }],
    },
  }),
});
type TodosRegistry = typeof todosRegistry;

let hosts: SyncWorkerHost<TodosRegistry>[] = [];
let channels: MessageChannel[] = [];
const savedNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const savedIndexedDbDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
const savedSharedWorkerScopeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "SharedWorkerGlobalScope");
const savedOnConnectDescriptor = Object.getOwnPropertyDescriptor(globalThis, "onconnect");

function notFound(): Error {
  const error = new Error("not found");
  error.name = "NotFoundError";
  return error;
}

class FakeOpfsDir {
  readonly dirs = new Map<string, FakeOpfsDir>();
  readonly files = new Set<string>();
  private readonly order: string[];
  constructor(order: string[]) {
    this.order = order;
  }

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeOpfsDir> {
    const existing = this.dirs.get(name);
    if (existing) return existing;
    if (!options?.create) throw notFound();
    const created = new FakeOpfsDir(this.order);
    this.dirs.set(name, created);
    return created;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<unknown> {
    const handle = {
      name,
      createSyncAccessHandle: async () => ({ close: () => undefined }),
    };
    if (this.files.has(name)) return handle;
    if (!options?.create) throw notFound();
    this.files.add(name);
    return handle;
  }

  async removeEntry(name: string): Promise<void> {
    if (this.files.delete(name)) {
      this.order.push("delete-sentinel");
      return;
    }
    if (this.dirs.delete(name)) return;
    throw notFound();
  }
}

class FakeMetaStore {
  readonly records = new Map<string, unknown>();
  private readonly order: string[];
  constructor(order: string[]) {
    this.order = order;
  }

  private request(run: () => unknown) {
    const request = {
      result: undefined as unknown,
      error: null as unknown,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    queueMicrotask(() => {
      request.result = run();
      request.onsuccess?.();
    });
    return request;
  }

  get(key: string) {
    return this.request(() => this.records.get(key));
  }

  put(value: unknown, key: string) {
    return this.request(() => {
      this.records.set(key, value);
      this.order.push(`record:${(value as { phase: string }).phase}`);
    });
  }

  delete(key: string) {
    return this.request(() => this.records.delete(key));
  }
}

class FakeMetaDatabase {
  readonly objectStoreNames = { contains: () => true };
  private readonly store: FakeMetaStore;
  constructor(store: FakeMetaStore) {
    this.store = store;
  }
  createObjectStore() {
    return this.store;
  }
  transaction() {
    const transaction = {
      objectStore: () => this.store,
      abort: () => undefined,
      error: null as unknown,
      oncomplete: null as (() => void) | null,
      onabort: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    queueMicrotask(() => queueMicrotask(() => transaction.oncomplete?.()));
    return transaction;
  }
  close() {}
}

class FakeAuthorityIdb {
  readonly store: FakeMetaStore;
  /** pgwasm's own idb databases (`/pgwasm/<storePath>`) this scope already holds — the `idbStoreExists` fact. */
  readonly pgwasmDatabases = new Set<string>();
  private readonly database: FakeMetaDatabase;
  private readonly order: string[];
  constructor(order: string[]) {
    this.order = order;
    this.store = new FakeMetaStore(order);
    this.database = new FakeMetaDatabase(this.store);
  }

  /** Seed pgwasm's idb database for a store, as a store minted on the idb backend leaves it. */
  seedPgwasmDb(storePath: string): void {
    this.pgwasmDatabases.add(storeIndexedDbDatabaseName(storePath));
  }

  open(name?: string) {
    const request = {
      result: this.database,
      error: null as unknown,
      transaction: null as { abort: () => void } | null,
      onupgradeneeded: null as ((event: unknown) => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    // The meta database is opened WITH a version and is always present here; any other name is pgwasm's own
    // store database, opened version-less by the non-creating existence check (`idbStoreExists`).
    if (name !== undefined && name !== STORE_META_DATABASE && !this.pgwasmDatabases.has(name)) {
      const transaction = { abort: () => undefined };
      request.transaction = transaction;
      queueMicrotask(() => {
        // The database did NOT exist: `upgradeneeded` fires, the handler aborts the versionchange transaction
        // so nothing persists, and the open then completes via `onerror` (the AbortError).
        request.onupgradeneeded?.({ target: { transaction } });
        request.error = new Error("AbortError");
        request.onerror?.();
      });
      return request;
    }
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }

  deleteDatabase(name: string) {
    const request = {
      error: null as unknown,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onblocked: null as (() => void) | null,
    };
    queueMicrotask(() => {
      this.order.push(`delete-idb:${name}`);
      request.onsuccess?.();
    });
    return request;
  }
}

/** Install the GRANTED engine home: the meta idb, an OPFS root whose handles open, and a SharedWorker scope. */
function installGrantedScope(idb: FakeAuthorityIdb, root: FakeOpfsDir): void {
  Object.defineProperty(globalThis, "indexedDB", { value: idb, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", {
    value: { storage: { getDirectory: async () => root } },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "SharedWorkerGlobalScope", { value: class {}, configurable: true, writable: true });
}

/** Install the DENIED (idb) lane: the meta idb and an OPFS root, but no SharedWorker placement runs at all. */
function installDeniedScope(idb: FakeAuthorityIdb, root: FakeOpfsDir): void {
  Object.defineProperty(globalThis, "indexedDB", { value: idb, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", {
    value: { storage: { getDirectory: async () => root } },
    configurable: true,
    writable: true,
  });
}

async function seedStoreDirectory(root: FakeOpfsDir, storePath: string): Promise<void> {
  let parent = root;
  for (const segment of opfsStoreDirectoryPath(storePath)) {
    parent = await parent.getDirectoryHandle(segment, { create: true });
  }
}

async function seedSentinel(root: FakeOpfsDir, storePath: string): Promise<void> {
  const path = opfsCommitmentSentinelPath(storePath);
  let parent = root;
  for (const segment of path.slice(0, -1)) parent = await parent.getDirectoryHandle(segment, { create: true });
  await parent.getFileHandle(path.at(-1)!, { create: true });
}

async function sentinelPresent(root: FakeOpfsDir, storePath: string): Promise<boolean> {
  const path = opfsCommitmentSentinelPath(storePath);
  let parent = root;
  try {
    for (const segment of path.slice(0, -1)) parent = await parent.getDirectoryHandle(segment);
    return parent.files.has(path.at(-1)!);
  } catch {
    return false;
  }
}

/** A fresh prepopulated memory pgwasm (skips the ~2s initdb) as the raw store the worker would `create`. */
async function makePgwasm(): Promise<PgwasmClient> {
  const pg = await createPgwasm({ build: cBuild, loadDataDir: await prepopulatedDataDir(), extensions: { live } });
  return pg as unknown as PgwasmClient;
}

function connectRaw(host: SyncWorkerHost<TodosRegistry>): {
  port2: MessagePort;
  seen: BridgeEnvelope[];
} {
  const channel = new MessageChannel();
  channels.push(channel);
  host.connect(channel.port1 as unknown as never);
  const seen: BridgeEnvelope[] = [];
  channel.port2.addEventListener("message", (event) => {
    if (isBridgeEnvelope((event as MessageEvent).data)) seen.push((event as MessageEvent).data as BridgeEnvelope);
  });
  channel.port2.start?.();
  return { port2: channel.port2, seen };
}

/** Attach a raw envelope listener to a port the caller connected itself (the granted-lane `onconnect` shape). */
function listenRaw(port: MessagePort): BridgeEnvelope[] {
  const seen: BridgeEnvelope[] = [];
  port.addEventListener("message", (event) => {
    if (isBridgeEnvelope((event as MessageEvent).data)) seen.push((event as MessageEvent).data as BridgeEnvelope);
  });
  port.start?.();
  return seen;
}

/** The `worker provision declined — …` debug lines the worker broadcast over the bridge. */
function declineLines(seen: BridgeEnvelope[]): string[] {
  return seen
    .filter((envelope) => envelope.type === "event")
    .map((envelope) => identityCodec.decode(envelope.payload) as { kind: string; line?: string })
    .filter((event) => event.kind === "debug" && event.line?.startsWith("worker provision declined"))
    .map((event) => event.line!);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(async () => {
  for (const host of hosts) await host.close().catch(() => undefined);
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  hosts = [];
  channels = [];
  if (savedNavigatorDescriptor === undefined) delete (globalThis as { navigator?: unknown }).navigator;
  else Object.defineProperty(globalThis, "navigator", savedNavigatorDescriptor);
  if (savedIndexedDbDescriptor === undefined) delete (globalThis as { indexedDB?: unknown }).indexedDB;
  else Object.defineProperty(globalThis, "indexedDB", savedIndexedDbDescriptor);
  if (savedSharedWorkerScopeDescriptor === undefined) {
    delete (globalThis as { SharedWorkerGlobalScope?: unknown }).SharedWorkerGlobalScope;
  } else Object.defineProperty(globalThis, "SharedWorkerGlobalScope", savedSharedWorkerScopeDescriptor);
  if (savedOnConnectDescriptor === undefined) delete (globalThis as { onconnect?: unknown }).onconnect;
  else Object.defineProperty(globalThis, "onconnect", savedOnConnectDescriptor);
});

describe("provision → adopt (ADR-0032 decision 5)", () => {
  it("declines a granted-lane provision while deletion authority is live", async () => {
    const storePath = "granted-provision-over-deleting";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    idb.store.records.set(storeIdentityComponent(storePath), { phase: "deleting", updatedAt: 1 });
    const root = new FakeOpfsDir(order);
    await seedSentinel(root, storePath);
    Object.defineProperty(globalThis, "indexedDB", { value: idb, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", {
      value: { storage: { getDirectory: async () => root } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "SharedWorkerGlobalScope", {
      value: class {},
      configurable: true,
      writable: true,
    });

    let creates = 0;
    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async () => {
        creates += 1;
        return makePgwasm();
      },
    });
    hosts.push(host);

    const channel = new MessageChannel();
    channels.push(channel);
    const onconnect = (globalThis as { onconnect?: (event: { ports: MessagePort[] }) => void }).onconnect;
    expect(onconnect).toBeFunction();
    onconnect!({ ports: [channel.port1] });
    await provisionSyncWorker({ port: channel.port2 as unknown as never, storePath });

    // Provision is only an accelerator. It must not mint a replacement beneath live deletion authority;
    // the subsequent attach owns the ordinary phase-machine recovery.
    expect(creates).toBe(0);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "deleting" });
    expect(order.some((step) => step.startsWith("delete-idb:"))).toBeFalse();
    expect(await sentinelPresent(root, storePath)).toBeTrue();
  });

  it("declines a denied-lane provision while deletion authority is live", async () => {
    const storePath = "provision-over-deleting";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    idb.store.records.set(storeIdentityComponent(storePath), { phase: "deleting", updatedAt: 1 });
    const root = new FakeOpfsDir(order);
    await seedSentinel(root, storePath);
    Object.defineProperty(globalThis, "indexedDB", { value: idb, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", {
      value: { storage: { getDirectory: async () => root } },
      configurable: true,
      writable: true,
    });

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      createStore: async () => {
        order.push("create-replacement");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    await provisionSyncWorker({ port: port2 as unknown as never, storePath });

    expect(order).toEqual([]);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "deleting" });
    expect(await sentinelPresent(root, storePath)).toBeTrue();
  });

  // The pre-mint clean-state gate. Provision proceeds ONLY on provably clean state: a committed store (the warm
  // reopen) or, in a granted scope, a provable virgin — which it RECORDS as an `opfs-candidate` before the mint
  // creates the directory (record-before-directory, invariant 12), so the adopting boot's commitment barrier can
  // promote it. Every other state is declined, leaving the first attach's phase machine to own the recovery.
  it("records the opfs candidate BEFORE the mint on a provably virgin granted provision (invariant 12)", async () => {
    const storePath = "granted-provision-virgin";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    const root = new FakeOpfsDir(order);
    installGrantedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const channel = new MessageChannel();
    channels.push(channel);
    const onconnect = (globalThis as { onconnect?: (event: { ports: MessagePort[] }) => void }).onconnect;
    onconnect!({ ports: [channel.port1] });
    await provisionSyncWorker({ port: channel.port2 as unknown as never, storePath });

    const recordAt = order.indexOf("record:opfs-candidate");
    expect(recordAt).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("create")).toBeGreaterThan(recordAt);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "opfs-candidate" });
    // The candidate is UNCOMMITTED: no sentinel until the adopting boot's barrier publishes one.
    expect(await sentinelPresent(root, storePath)).toBeFalse();
  });

  it("declines a granted provision over an EXISTING idb store (a store's backend is fixed at first mint)", async () => {
    const storePath = "granted-provision-existing-idb";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    // No meta record, a pristine commitment namespace — but pgwasm's idb database for this store EXISTS.
    idb.seedPgwasmDb(storePath);
    const root = new FakeOpfsDir(order);
    installGrantedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const channel = new MessageChannel();
    channels.push(channel);
    const seen = listenRaw(channel.port2);
    const onconnect = (globalThis as { onconnect?: (event: { ports: MessagePort[] }) => void }).onconnect;
    onconnect!({ ports: [channel.port1] });
    await provisionSyncWorker({ port: channel.port2 as unknown as never, storePath });

    // A granted home over an existing idb store opens it IDB-AUTHORITATIVE (the backend is fixed at first
    // mint, forever). Minting an OPFS candidate here would commit an EMPTY store over the user's data.
    expect(order).not.toContain("create");
    expect(order.filter((step) => step.startsWith("record:"))).toEqual([]);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toBeUndefined();
    expect(await sentinelPresent(root, storePath)).toBeFalse();
    expect(declineLines(seen)).toContain("worker provision declined — an idb store already exists at this path");
  });

  it("mints over a COMMITTED store without touching the record (the warm-reopen accelerator)", async () => {
    const storePath = "granted-provision-committed";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    idb.store.records.set(storeIdentityComponent(storePath), { phase: "opfs-committed", updatedAt: 1 });
    const root = new FakeOpfsDir(order);
    await seedStoreDirectory(root, storePath);
    await seedSentinel(root, storePath);
    installGrantedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const channel = new MessageChannel();
    channels.push(channel);
    const onconnect = (globalThis as { onconnect?: (event: { ports: MessagePort[] }) => void }).onconnect;
    onconnect!({ ports: [channel.port1] });
    await provisionSyncWorker({ port: channel.port2 as unknown as never, storePath });

    expect(order).toContain("create");
    expect(order.filter((step) => step.startsWith("record:"))).toEqual([]);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "opfs-committed" });
    expect(await sentinelPresent(root, storePath)).toBeTrue();
  });

  it("declines a granted provision over a TORN candidate record (only the attach may rebuild it)", async () => {
    const storePath = "granted-provision-torn-candidate";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    idb.store.records.set(storeIdentityComponent(storePath), { phase: "opfs-candidate", updatedAt: 1 });
    const root = new FakeOpfsDir(order);
    await seedStoreDirectory(root, storePath);
    installGrantedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const channel = new MessageChannel();
    channels.push(channel);
    const onconnect = (globalThis as { onconnect?: (event: { ports: MessagePort[] }) => void }).onconnect;
    onconnect!({ ports: [channel.port1] });
    await provisionSyncWorker({ port: channel.port2 as unknown as never, storePath });

    expect(order).not.toContain("create");
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "opfs-candidate" });
  });

  it("declines a granted provision over RECORDLESS directory residue (not a provable virgin)", async () => {
    const storePath = "granted-provision-residue";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    const root = new FakeOpfsDir(order);
    await seedStoreDirectory(root, storePath);
    installGrantedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const channel = new MessageChannel();
    channels.push(channel);
    const onconnect = (globalThis as { onconnect?: (event: { ports: MessagePort[] }) => void }).onconnect;
    onconnect!({ ports: [channel.port1] });
    await provisionSyncWorker({ port: channel.port2 as unknown as never, storePath });

    expect(order).not.toContain("create");
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toBeUndefined();
  });

  it("mints a RECORDLESS idb-lane provision with no record at all (that lane has no opfs commitment machinery)", async () => {
    const storePath = "denied-provision-recordless";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    const root = new FakeOpfsDir(order);
    installDeniedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    await provisionSyncWorker({ port: port2 as unknown as never, storePath });

    expect(order).toEqual(["create"]);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toBeUndefined();
  });

  it("mints an idb-lane provision over an `idb-authoritative` record (a no-grant boot is record-blind but for deletion)", async () => {
    const storePath = "denied-provision-idb-authoritative";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    idb.store.records.set(storeIdentityComponent(storePath), { phase: "idb-authoritative", updatedAt: 1 });
    const root = new FakeOpfsDir(order);
    installDeniedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    await provisionSyncWorker({ port: port2 as unknown as never, storePath });

    // The adopting boot in this lane opens the idb store in place regardless of the record, so declining would
    // forfeit the accelerator and protect nothing. The record is left exactly as it was.
    expect(order).toEqual(["create"]);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "idb-authoritative" });
  });

  it("declines an idb-lane provision over an `opfs-committed` record (the boot it would accelerate now refuses)", async () => {
    const storePath = "denied-provision-committed";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    idb.store.records.set(storeIdentityComponent(storePath), { phase: "opfs-committed", updatedAt: 1 });
    const root = new FakeOpfsDir(order);
    await seedStoreDirectory(root, storePath);
    await seedSentinel(root, storePath);
    installDeniedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const { port2, seen } = connectRaw(host);
    await provisionSyncWorker({ port: port2 as unknown as never, storePath });

    // The store lives in OPFS and this home holds no sync access, so the adopting boot REFUSES it typed.
    // Minting the idb sibling here is the exact hazard the refusal exists to prevent.
    expect(order).toEqual([]);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "opfs-committed" });
    expect(await sentinelPresent(root, storePath)).toBeTrue();
    const declineLines = seen
      .filter((envelope) => envelope.type === "event")
      .map((envelope) => identityCodec.decode(envelope.payload) as { kind: string; line?: string })
      .filter((event) => event.kind === "debug" && event.line?.startsWith("worker provision declined"));
    expect(declineLines.map((event) => event.line)).toContain(
      "worker provision declined — the store is committed to OPFS and this home holds no sync access",
    );
  });

  it("declines an idb-lane provision over an `opfs-candidate` record (the adopting boot retires it first)", async () => {
    const storePath = "denied-provision-candidate";
    const order: string[] = [];
    const idb = new FakeAuthorityIdb(order);
    idb.store.records.set(storeIdentityComponent(storePath), { phase: "opfs-candidate", updatedAt: 1 });
    const root = new FakeOpfsDir(order);
    await seedStoreDirectory(root, storePath);
    installDeniedScope(idb, root);

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      createStore: async () => {
        order.push("create");
        return makePgwasm();
      },
    });
    hosts.push(host);

    const { port2, seen } = connectRaw(host);
    await provisionSyncWorker({ port: port2 as unknown as never, storePath });

    // The adopting boot RETIRES the candidate (sentinel + directory) and publishes idb authority before it
    // mints. A replacement minted here would sit beneath state that boot has still to resolve.
    expect(order).toEqual([]);
    expect(idb.store.records.get(storeIdentityComponent(storePath))).toMatchObject({ phase: "opfs-candidate" });
    expect(declineLines(seen)).toContain("worker provision declined — the store phase is owned elsewhere");
  });

  it("pre-creates the store on `provision` and the first `attach` adopts it (no second create)", async () => {
    const created: string[] = [];
    let instance: PgwasmClient | null = null;
    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async (storePath) => {
        created.push(storePath);
        instance = await makePgwasm();
        return instance;
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    await provisionSyncWorker({ port: port2 as unknown as never, ...memoryStoreForTests("spare-1") });
    expect(created).toEqual(["spare-1"]); // initdb ran once, at provision time

    const client = await attachSyncClient({
      registry: todosRegistry,
      port: port2 as unknown as never,
      ...memoryStoreForTests("spare-1"),
      getToken: async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }),
    });
    await client.ready;

    // The booted engine adopted the provisioned instance — createStore was NOT called a second time.
    expect(created).toEqual(["spare-1"]);
    const booted = await host.whenBooted();
    expect(booted.pgwasm).toBe(instance!);
  });

  it("treats a rejected provision as a pure accelerator failure and boots on attach", async () => {
    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("warm-up failed");
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    const provision = provisionSyncWorker({
      port: port2 as unknown as never,
      ...memoryStoreForTests("rejected-spare"),
    });
    const attaching = attachSyncClient({
      registry: todosRegistry,
      port: port2 as unknown as never,
      ...memoryStoreForTests("rejected-spare"),
      getToken: async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }),
    });
    const provisionError = await provision.then(
      () => null,
      (error: unknown) => error,
    );
    expect(provisionError).toBeInstanceOf(Error);
    expect((provisionError as Error).message).toContain("warm-up failed");
    const client = await attaching;
    await client.ready;
    expect((await host.whenBooted()).pgwasm).toBeDefined();
  });

  it("adopts on the store's storePath even when the attach also carries a distinct bare storeId (board shape)", async () => {
    // The board sends BOTH a bare `storeId` (SharedWorker naming) AND the real `storePath`
    // (`pgxsinkit-board-<id>`); provision carried only the storePath. The worker must adopt on the
    // storePath, not the storeId — otherwise it boots a SECOND store and the pre-paid initdb is wasted.
    const created: string[] = [];
    let instance: PgwasmClient | null = null;
    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      createStore: async (storePath) => {
        created.push(storePath);
        instance = await makePgwasm();
        return instance;
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    await provisionSyncWorker({ port: port2 as unknown as never, ...memoryStoreForTests("pgxsinkit-board-abc") });
    expect(created).toEqual(["pgxsinkit-board-abc"]);

    const client = await attachSyncClient({
      registry: todosRegistry,
      port: port2 as unknown as never,
      storeId: "abc", // the bare id (naming); distinct from the store path
      ...memoryStoreForTests("pgxsinkit-board-abc"), // the real store path provision used
      getToken: async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }),
    });
    await client.ready;

    // Still one create, and the booted engine adopted the provisioned instance.
    expect(created).toEqual(["pgxsinkit-board-abc"]);
    const booted = await host.whenBooted();
    expect(booted.pgwasm).toBe(instance!);
  });
});

describe("role-selected registry (ADR-0032 S3, config.role → resolveRegistry)", () => {
  it("passes the attach role to resolveRegistry and boots the resolved variant", async () => {
    const memberRegistry = todosRegistry; // same TS shape stands in for the member projection
    const roles: Array<string | undefined> = [];
    const host = defineSyncWorker({
      registry: todosRegistry,
      resolveRegistry: (role) => {
        roles.push(role);
        return role === "member" ? memberRegistry : todosRegistry;
      },
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      // A memory precreated store (test only) — acknowledge it past the BYO refusal (ADR-0036).
      ...testStoreAcknowledgment(),
      precreatedPgwasm: makePgwasm(),
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    const client = await attachSyncClient({
      registry: todosRegistry,
      port: port2 as unknown as never,
      role: "member",
      getToken: async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }),
    });
    await client.ready;
    expect(roles).toEqual(["member"]);
  });

  it("refuses a role registry whose static storage declaration conflicts with the bound placement (ADR-0050)", async () => {
    // The spare is placed against `options.registry` before any role exists (storage-silent here → the
    // opfs/relaxed default). A role-selected registry that EXPLICITLY declares idbfs cannot re-home the
    // already-placed store, so boot refuses it typed rather than booting under the wrong placement.
    const idbfsRoleRegistry = attachSyncRegistryStorage(
      defineSyncRegistry({
        todos: defineSyncTable({
          tableName: "todos",
          makeColumns: () => ({
            id: uuid("id").primaryKey(),
            title: varchar("title", { length: 200 }).notNull(),
            done: boolean("done").notNull(),
            updatedAtUs: bigint("updated_at_us", { mode: "bigint" }).notNull(),
          }),
          mode: "readwrite",
          conflictPolicy: "last-write-wins",
          governance: {
            managedFields: [{ column: "updatedAtUs", applyOn: ["create", "update"], strategy: "nowMicroseconds" }],
          },
        }),
      }) as unknown as TodosRegistry,
      { backend: "idbfs" },
    );
    const host = defineSyncWorker({
      registry: todosRegistry, // storage-silent → bound opfs default
      resolveRegistry: (role) => (role === "member" ? idbfsRoleRegistry : todosRegistry),
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      ...testStoreAcknowledgment(),
      precreatedPgwasm: makePgwasm(),
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    let refusal: unknown;
    try {
      const client = await attachSyncClient({
        registry: todosRegistry,
        port: port2 as unknown as never,
        role: "member",
        getToken: async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }),
      });
      await client.ready;
    } catch (error) {
      refusal = error;
    }
    expect((refusal as Error | undefined)?.message).toMatch(/backend/);
  });
});

describe("Offline toggle over the bridge (ADR-0032 S3, set-online)", () => {
  it("flips the worker's convergence gate and emits the gate debug both ways", async () => {
    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      // A memory precreated store (test only) — acknowledge it past the BYO refusal (ADR-0036).
      ...testStoreAcknowledgment(),
      precreatedPgwasm: makePgwasm(),
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
    });
    hosts.push(host);

    const { port2, seen } = connectRaw(host);
    // __pgxsinkitDebug gates the tab's re-print, but the worker always BROADCASTS the debug event; assert
    // on the raw envelopes so the test does not depend on the global flag.
    const client = await attachSyncClient({
      registry: todosRegistry,
      port: port2 as unknown as never,
      getToken: async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }),
    });
    await client.ready;

    const gateEvents = () =>
      seen
        .filter((e) => e.type === "event")
        .map((e) => identityCodec.decode(e.payload) as { kind: string; line?: string; data?: { online?: boolean } })
        .filter((ev) => ev.kind === "debug" && ev.line === "worker convergence gate");

    client.setOnline(false);
    await tick();
    client.setOnline(true);
    await tick();

    const online = gateEvents().map((ev) => ev.data?.online);
    expect(online).toContain(false);
    expect(online).toContain(true);
  });
});

describe("browser connectivity in worker mode", () => {
  it.each(["engine", "tab"])(
    "drains the shared journal on reconnect through the %s after the first tab closes",
    async (wakeSource) => {
      const network = { onLine: false };
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: network });
      // Finish loading the worker's WASM assets before supplying a tab window or replacing fetch.
      const pgwasm = await makePgwasm();
      const host = defineSyncWorker({
        registry: todosRegistry,
        controlPlaneUrl: "http://127.0.0.1:1",
        streamBaseUrl: "http://127.0.0.1:1/v1/stream",
        batchWriteUrl: "http://127.0.0.1:1/api/mutations",
        ...testStoreAcknowledgment(),
        precreatedPgwasm: Promise.resolve(pgwasm),
        syncEnabled: false,
        installGlobal: false,
        convergenceIntervalMs: 10_000_000,
        maxMutationAttempts: 1,
      });
      hosts.push(host);

      const sent = Promise.withResolvers<string>();
      const fetchMock = mock(async (_input: string, init?: RequestInit) => {
        if (!network.onLine) throw new TypeError("Network connection lost");
        const [mutation] = (JSON.parse(String(init?.body)) as { mutations: [MutationEnvelope] }).mutations;
        sent.resolve(mutation.mutationId);
        return Response.json({
          acks: [
            {
              tableName: mutation.tableName,
              entityKey: mutation.entityKey,
              mutationId: mutation.mutationId,
              mutationSeq: mutation.mutationSeq,
              status: "acked",
              serverUpdatedAtUs: "1",
            },
          ],
        });
      });
      const originalFetch = globalThis.fetch;
      const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
      const browserWindow = new EventTarget();
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      try {
        if (wakeSource === "tab") {
          // Supply a window only to the attaching tabs. The worker already bound its own event source.
          Object.defineProperty(globalThis, "window", { configurable: true, value: browserWindow });
        }
        const attach = () =>
          attachSyncClient({
            registry: todosRegistry,
            port: connectRaw(host).port2 as unknown as never,
            ...memoryStoreForTests(`worker-reconnect-${wakeSource}`),
            getToken: async () => ({ accessToken: "t", expiresAt: Date.now() + 3_600_000 }),
          });
        const first = await attach();
        const second = await attach();
        await second.ready;

        await first.mutate.create("todos", {
          id: "01963227-d4c7-72db-b858-f89f6af80007",
          title: "Keep through reconnect",
          done: false,
        });
        await first.stop();
        await second.flush();
        const [staged] = await second.readMutationDetails("todos");
        expect(staged).toMatchObject({ status: "pending", attemptCount: 0 });
        expect(fetchMock).not.toHaveBeenCalled();

        network.onLine = true;
        // The interval is hours away. Wait for the automatic pass before using flush as a settlement barrier.
        const timeout = setTimeout(() => sent.reject(new Error("The online event did not wake convergence")), 3_000);
        try {
          const target = wakeSource === "tab" ? browserWindow : (globalThis as unknown as EventTarget);
          target.dispatchEvent(new Event("online"));
          expect(await sent.promise).toBe(staged!.mutationId);
        } finally {
          clearTimeout(timeout);
        }
        await second.flush();
        expect((await second.readMutationDetails("todos"))[0]).toMatchObject({ status: "acked", attemptCount: 1 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.fetch = originalFetch;
        if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
        else Reflect.deleteProperty(globalThis, "window");
      }
    },
  );
});

describe("the DECLARED store engine (ADR-0050 addendum 2026-09-08)", () => {
  const MODULE = "/store-engine/factory.js";

  it("mints through the module the declaration names, never the built-in factory", async () => {
    const storePath = "declared-engine-provision";
    const order: string[] = [];
    installDeniedScope(new FakeAuthorityIdb(order), new FakeOpfsDir(order));

    const imported: string[] = [];
    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      // The BUILT-IN factory. Once the declaration names an engine this must not run at all: a store the
      // toolkit minted while an engine was declared is the silent-wrong-engine failure the seam exists to
      // prevent.
      createStore: async () => {
        order.push("built-in");
        return makePgwasm();
      },
      loadStoreEngineModule: async (url) => {
        imported.push(url);
        return {
          default: async (path: string) => {
            order.push(`declared:${path}`);
            return makePgwasm();
          },
        };
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    await provisionSyncWorker({
      port: port2 as unknown as never,
      storePath,
      storage: { engine: { module: MODULE } },
    });

    expect(imported).toEqual([MODULE]);
    expect(order).toEqual([`declared:${storePath}`]);
  });

  it("a declared module with no callable export fails the provision LOUDLY (no built-in fallback)", async () => {
    const order: string[] = [];
    installDeniedScope(new FakeAuthorityIdb(order), new FakeOpfsDir(order));

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      createStore: async () => {
        order.push("built-in");
        return makePgwasm();
      },
      loadStoreEngineModule: async () => ({ notAFactory: 1 }),
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    let failure: unknown;
    try {
      await provisionSyncWorker({
        port: port2 as unknown as never,
        storePath: "declared-engine-broken",
        storage: { engine: { module: MODULE } },
      });
    } catch (error) {
      failure = error;
    }
    expect((failure as Error | undefined)?.message).toMatch(/exports no store factory/);
    expect(order).toEqual([]);
  });

  it("leaves the built-in factory in charge when the declaration names no engine", async () => {
    const order: string[] = [];
    installDeniedScope(new FakeAuthorityIdb(order), new FakeOpfsDir(order));

    const host = defineSyncWorker({
      registry: todosRegistry,
      controlPlaneUrl: "http://127.0.0.1:1",
      streamBaseUrl: "http://127.0.0.1:1/v1/stream",
      batchWriteUrl: "http://127.0.0.1:1/api/mutations",
      syncEnabled: false,
      installGlobal: false,
      convergenceIntervalMs: 10_000_000,
      ...testStoreAcknowledgment(),
      createStore: async () => {
        order.push("built-in");
        return makePgwasm();
      },
      loadStoreEngineModule: async () => {
        throw new Error("the loader must not run for an undeclared engine");
      },
    });
    hosts.push(host);

    const { port2 } = connectRaw(host);
    await provisionSyncWorker({
      port: port2 as unknown as never,
      storePath: "undeclared-engine-provision",
      storage: { durability: "strict" },
    });

    expect(order).toEqual(["built-in"]);
  });
});
