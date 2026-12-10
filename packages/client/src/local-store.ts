import { and, eq, like, notExists, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  attachSyncRegistrySchema,
  getSyncRegistrySchema,
  type MutationDiagnostics,
  quoteIdentifier,
  quoteSqlLiteral,
  resolveServerVersionColumnName,
  type SyncTableRegistry,
} from "@pgxsinkit/contracts";
import type { Transaction } from "@pgxsinkit/pgwasm";
import { drizzle } from "@pgxsinkit/pgwasm/drizzle";

import { syncDebug } from "./debug";
import type { PgwasmClient } from "./index";
import { getJournalTable, getLocalMetaTable } from "./local-tables";
import type { MutationDb } from "./mutation";
import {
  ALL_MUTATIONS_JOURNAL_COLUMNS,
  buildDropReadCacheSql,
  computeLocalSchemaFingerprint,
  generateLocalSchemaSql,
  getLocalCacheRelations,
  getLocalUpgradeEnums,
  getLocalUpgradeTables,
  LOCAL_SCHEMA_FINGERPRINT_KEY,
  type LocalCacheRelation,
  REGISTRY_FINGERPRINT_KEY,
} from "./schema";

// Statements are AUTHORED as Drizzle builders over the meta-table object (rename-safe, typed,
// schema-qualification handled by the table object) and rendered to text+params here, because they
// EXECUTE through the caller's raw `MutationDb` seam — the one connection the mutation runtime and
// its tests own (and mock).
const metaQueryBuilder = drizzle.mock();
const queryDialect = new PgDialect();
const CACHE_HYDRATING_KEY = "registry_cache_hydrating";
const CACHE_RELATIONS_KEY = "registry_cache_relations";

/** A boot-time registry-version reconciliation outcome (ADR-0006 drain-then-drop). */
export interface LocalStoreVersionEvent {
  status: "rebuilt" | "deferred";
  previousFingerprint: string;
  nextFingerprint: string;
  /** Persisted edits awaiting delivery or user resolution, including conflicts. */
  owedMutations: number;
}

export interface LocalStoreUpgradeRequiredDetail extends Omit<LocalStoreVersionEvent, "status"> {
  kind: "local-store-upgrade-required";
  reason: "offline" | "unresolved" | "incompatible" | "delivery" | "schema";
  /** Full local-store backup, attached only on an explicitly requested backup boot. */
  backup?: Blob;
}

export class LocalStoreUpgradeRequiredError extends Error {
  readonly detail: LocalStoreUpgradeRequiredDetail;

  constructor(detail: LocalStoreUpgradeRequiredDetail, options?: ErrorOptions) {
    super(
      "pgxsinkit could not upgrade this local store. Its data is preserved. " +
        (detail.reason === "offline"
          ? "Reconnect to deliver compatible pending edits, or download a local store backup."
          : "Download a local store backup to recover the previous store and inspect the blocked upgrade."),
      options,
    );
    this.name = "LocalStoreUpgradeRequiredError";
    this.detail = detail;
  }
}

/** @internal Revive the structured upgrade refusal at a worker bridge boundary. */
export function localStoreUpgradeRequiredFromWire(detail: unknown): LocalStoreUpgradeRequiredError | undefined {
  if (detail == null || typeof detail !== "object") return undefined;
  const value = detail as Partial<LocalStoreUpgradeRequiredDetail>;
  if (
    value.kind === "local-store-upgrade-required" &&
    (value.reason === "offline" ||
      value.reason === "unresolved" ||
      value.reason === "incompatible" ||
      value.reason === "delivery" ||
      value.reason === "schema") &&
    typeof value.previousFingerprint === "string" &&
    typeof value.nextFingerprint === "string" &&
    typeof value.owedMutations === "number" &&
    (value.backup === undefined || value.backup instanceof Blob)
  ) {
    return new LocalStoreUpgradeRequiredError({
      kind: value.kind,
      reason: value.reason,
      previousFingerprint: value.previousFingerprint,
      nextFingerprint: value.nextFingerprint,
      owedMutations: value.owedMutations,
      ...(value.backup !== undefined ? { backup: value.backup } : {}),
    });
  }
  return undefined;
}

/** The mutation-runtime surface required by registry reconciliation. */
interface VersionReconcileRuntime {
  registryVersion: string;
  readMutationStats: () => Promise<MutationDiagnostics>;
}

type UpgradeTable = ReturnType<typeof getLocalUpgradeTables>[number];
type LocalColumn = { type: string; nullable: boolean; primary: boolean };
type LocalCatalog = Map<string, Map<string, LocalColumn>>;
type StoredEdit = {
  status: string;
  attempted: boolean;
  pessimistic: boolean;
  kind: string;
  payload: string;
};

async function readLocalCatalog(db: MutationDb, localSchema: string): Promise<LocalCatalog> {
  // The old registry is unavailable. Postgres catalogs describe the physical tables, including custom
  // journal names and tables no longer declared by the new registry. Catalog joins have no Drizzle model.
  const result = await db.query<LocalColumn & { relation: string; name: string }>(
    `SELECT c.relname AS relation, a.attname AS name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable,
            EXISTS (
              SELECT 1 FROM pg_catalog.pg_index i
              WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
            ) AS "primary"
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`,
    [localSchema],
  );
  const catalog: LocalCatalog = new Map();
  for (const { relation, name, ...column } of result.rows) {
    let columns = catalog.get(relation);
    if (!columns) {
      columns = new Map();
      catalog.set(relation, columns);
    }
    columns.set(name, column);
  }
  return catalog;
}

const journalSignature = [...ALL_MUTATIONS_JOURNAL_COLUMNS, "payload_json"];

async function readUnresolvedEdits(db: MutationDb, catalog: LocalCatalog, localSchema: string) {
  const queries = [];
  for (const [name, columns] of catalog) {
    if (!journalSignature.every((column) => columns.has(column))) continue;
    // Relation identifiers come from the local catalog rather than a current Drizzle journal, so
    // this also detects removed-table journals. The name value is separate from the table identifier.
    queries.push(sql`SELECT ${name}::text AS journal, status,
                        (attempt_count <> 0 OR sent_at_us IS NOT NULL) AS attempted,
                        (write_unit IS NOT NULL OR COALESCE(write_mode, '') LIKE 'pessimistic%') AS pessimistic,
                        mutation_kind AS kind, payload_json AS payload
                   FROM ${sql.identifier(localSchema)}.${sql.identifier(name)}
                  WHERE status NOT IN ('acked', 'rejected')`);
  }
  const result = new Map<string, StoredEdit[]>();
  if (queries.length === 0) return result;
  const statement = queryDialect.sqlToQuery(sql.join(queries, sql` UNION ALL `));
  const { rows } = await db.query<StoredEdit & { journal: string }>(statement.sql, statement.params as unknown[]);
  for (const { journal, ...edit } of rows) {
    const edits = result.get(journal);
    if (edits) edits.push(edit);
    else result.set(journal, [edit]);
  }
  return result;
}

/** Normalize the SQL type spellings used by the generator and by Postgres' `format_type`. */
function comparableType(type: string) {
  return type
    .toLowerCase()
    .replaceAll('"', "")
    .replace(/^varchar\b/, "character varying")
    .replace(/^int4?\b/, "integer")
    .replace(/^int8\b/, "bigint")
    .replace(/^bool\b/, "boolean")
    .replace(/,\s+/g, ",");
}

function isAdditiveShape(
  installed: Map<string, LocalColumn>,
  intended: readonly UpgradeTable["columns"][number][],
  primaryKey: readonly string[],
) {
  const expected = new Map(intended.map((column) => [column.name, column]));
  return (
    [...installed].every(([name, column]) => {
      const target = expected.get(name);
      return (
        target !== undefined &&
        column.nullable === target.nullable &&
        column.primary === primaryKey.includes(name) &&
        comparableType(column.type) === comparableType(target.type)
      );
    }) && intended.every((column) => installed.has(column.name) || column.nullable || column.defaultSql !== undefined)
  );
}

const overlayColumns = [
  { propertyKey: "overlay_kind", name: "overlay_kind", type: "varchar(24)", nullable: false, defaultSql: undefined },
  {
    propertyKey: "local_updated_at_us",
    name: "local_updated_at_us",
    type: "bigint",
    nullable: false,
    defaultSql: undefined,
  },
];

function canDrainOnPreviousSchema(table: UpgradeTable, catalog: LocalCatalog, edits: StoredEdit[]) {
  const { entry, columns, syncedName, syncedPrimaryKey } = table;
  const overlayName = entry.clientProjection?.overlayTable;
  const overlay = overlayName === undefined ? undefined : catalog.get(overlayName);
  const synced = catalog.get(syncedName);
  const journalName = entry.clientProjection?.journalTable;
  const journal = journalName === undefined ? undefined : catalog.get(journalName);
  const versionColumn = resolveServerVersionColumnName(entry);
  if (
    entry.mode === "readonly" ||
    entry.writeMode === "pessimistic" ||
    !synced ||
    !overlay ||
    !journal ||
    versionColumn === undefined ||
    !synced.has(versionColumn) ||
    !isAdditiveShape(synced, columns, syncedPrimaryKey) ||
    !isAdditiveShape(overlay, [...columns, ...overlayColumns], entry.primaryKey.columns) ||
    journal.size !== journalSignature.length + entry.primaryKey.columns.length ||
    !entry.primaryKey.columns.every((key) => {
      const column = journal.get(key);
      const syncedColumn = synced.get(key);
      return column !== undefined && syncedColumn !== undefined && column.type === syncedColumn.type;
    })
  ) {
    return false;
  }
  // The normal flusher maps payload properties against the current registry. Reject old fields that
  // would otherwise be silently omitted, including ones made server-managed since authoring.
  const managed = new Set(entry.governance?.managedFields?.map((field) => field.column));
  const payloadColumns = new Set(
    columns
      .filter(({ propertyKey }) => !managed.has(propertyKey))
      .flatMap(({ name, propertyKey }) => [name, propertyKey]),
  );
  return edits.every((edit) => {
    if (edit.kind === "delete") return true;
    if (edit.kind !== "create" && edit.kind !== "update") return false;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(edit.payload) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (payload == null || typeof payload !== "object") return false;
    const value = edit.kind === "create" ? payload["value"] : payload["patch"];
    return value != null && typeof value === "object" && Object.keys(value).every((key) => payloadColumns.has(key));
  });
}

/** Evolve only the derived tables. The journal and Outbox, including their sequences, stay in place. */
async function rebuildDurableSchema(
  db: MutationDb,
  catalog: LocalCatalog,
  tables: ReturnType<typeof getLocalUpgradeTables>,
  previousCache: LocalCacheRelation[] | undefined,
  localSchema: string,
) {
  const known = new Set(tables.map(({ syncedName }) => syncedName));
  const owned = previousCache === undefined ? undefined : new Set(previousCache.map(({ syncedName }) => syncedName));
  const qualified = (name: string) => `${quoteIdentifier(localSchema)}.${quoteIdentifier(name)}`;
  for (const previous of previousCache ?? []) {
    for (const view of previous.derivedViews) await db.exec(`DROP VIEW IF EXISTS ${qualified(view)};`);
    if (known.has(previous.syncedName)) continue;
    await db.exec(`DROP TABLE IF EXISTS ${qualified(previous.syncedName)};`);
    if (previous.reconcileFunction)
      await db.exec(`DROP FUNCTION IF EXISTS ${qualified(previous.reconcileFunction)}();`);
  }
  for (const { entry, projection, columns, syncedName } of tables) {
    const knownCache = catalog.has(syncedName) && (owned === undefined || owned.has(syncedName));
    if (!knownCache && catalog.has(syncedName)) {
      throw new Error(`The new synced table ${syncedName} would reuse an existing application relation.`);
    }
    if (entry.mode !== "readonly") {
      if (knownCache && previousCache === undefined) {
        await db.exec(`DROP VIEW IF EXISTS ${projection.syncState}; DROP VIEW IF EXISTS ${projection.readModel};`);
      }
      const overlayName = entry.clientProjection?.overlayTable;
      const overlay = overlayName === undefined ? undefined : catalog.get(overlayName);
      if (overlay && projection.overlayTable) {
        if (isAdditiveShape(overlay, [...columns, ...overlayColumns], entry.primaryKey.columns)) {
          // Backfill additive overlay columns with literal defaults when required. This preserves
          // acknowledged edits still awaiting their read echo. Fresh overlays have no DB defaults.
          for (const column of columns.filter(({ name }) => !overlay.has(name))) {
            const name = quoteIdentifier(column.name);
            const definition = column.nullable ? column.type : `${column.type} NOT NULL DEFAULT ${column.defaultSql!}`;
            await db.exec(`ALTER TABLE ${projection.overlayTable} ADD COLUMN ${name} ${definition};`);
            if (!column.nullable)
              await db.exec(`ALTER TABLE ${projection.overlayTable} ALTER COLUMN ${name} DROP DEFAULT;`);
          }
        } else {
          const { rows } = await db.query<{ has_rows: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM ${projection.overlayTable}) AS has_rows`,
          );
          if (rows[0]?.has_rows) throw new Error("The installed overlay shape contains entries that need recovery.");
          await db.exec(`DROP TABLE ${projection.overlayTable};`);
        }
      }
    }
    if (knownCache) {
      await db.exec(`DROP TABLE ${projection.syncedTable};`);
      if (entry.mode !== "readonly" && previousCache === undefined) {
        await db.exec(`DROP FUNCTION IF EXISTS ${projection.reconcileFunction}();`);
      }
    }
  }
  for (const previous of previousCache ?? []) {
    if (known.has(previous.syncedName) && previous.reconcileFunction) {
      await db.exec(`DROP FUNCTION IF EXISTS ${qualified(previous.reconcileFunction)}();`);
    }
  }
}

async function extendLocalEnums(db: MutationDb, registry: SyncTableRegistry): Promise<void> {
  const definitions = getLocalUpgradeEnums(registry);
  if (definitions.length === 0) return;
  // Postgres has no Drizzle model for its enum catalogs or ALTER TYPE.
  const localSchema = getSyncRegistrySchema(registry);
  const { rows } = await db.query<{ name: string; labels: string[] }>(
    `SELECT t.typname AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
       FROM pg_catalog.pg_type t
       JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
       JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid
      WHERE n.nspname = $1
      GROUP BY t.typname`,
    [localSchema],
  );
  const installedEnums = new Map(rows.map(({ name, labels }) => [name, labels]));
  for (const { schemaName, enumName, enumValues } of definitions) {
    const installed = installedEnums.get(enumName);
    if (!installed) continue;
    const target = new Set(enumValues);
    const previous = new Set(installed);
    const retained = enumValues.filter((value) => previous.has(value));
    if (retained.length !== installed.length || installed.some((label, index) => label !== retained[index])) {
      throw new Error(`The installed enum ${enumName} changes or removes existing labels.`);
    }
    if (installed.length === target.size) continue;
    const type = `${quoteIdentifier(schemaName)}.${quoteIdentifier(enumName)}`;
    for (const [index, value] of enumValues.entries()) {
      if (previous.has(value)) continue;
      const next = enumValues.slice(index + 1).find((label) => previous.has(label));
      const position = next === undefined ? "" : ` BEFORE ${quoteSqlLiteral(next)}`;
      await db.exec(`ALTER TYPE ${type} ADD VALUE ${quoteSqlLiteral(value)}${position};`);
    }
  }
}

/** Reconcile on the previous physical schema before any new CREATE-style DDL can see that schema. */
export async function upgradeDurableLocalStore(args: {
  db: PgwasmClient;
  registry: SyncTableRegistry;
  nextFingerprint: string;
  nextSchemaFingerprint: string;
  previousSchemaFingerprint: string;
  online: boolean;
  backupRequested: boolean;
  drain: (registry: SyncTableRegistry) => Promise<void>;
  resetReadMetadata: (tx: Transaction) => Promise<void>;
  onSchemaChange?: (event: LocalStoreVersionEvent) => void | Promise<void>;
}): Promise<LocalStoreVersionEvent> {
  const { db, registry, nextFingerprint } = args;
  const previousFingerprint = (await readStoredRegistryFingerprint(db, registry)) ?? args.previousSchemaFingerprint;
  const localSchema = getSyncRegistrySchema(registry);
  const catalog = await readLocalCatalog(db, localSchema);
  const previousCache = await readCacheRelations(db, registry);
  const tables = getLocalUpgradeTables(registry);
  const tableByJournal = new Map(tables.map((table) => [table.entry.clientProjection?.journalTable, table]));
  let unresolved = await readUnresolvedEdits(db, catalog, localSchema);
  let owedMutations = [...unresolved.values()].reduce((count, rows) => count + rows.length, 0);
  const refuse = async (reason: LocalStoreUpgradeRequiredDetail["reason"], cause?: unknown): Promise<never> => {
    await args.onSchemaChange?.({ status: "deferred", previousFingerprint, nextFingerprint, owedMutations });
    let backup: Blob | undefined;
    if (args.backupRequested) {
      await db.exec("CHECKPOINT;");
      backup = await db.dumpDataDir();
    }
    throw new LocalStoreUpgradeRequiredError(
      {
        kind: "local-store-upgrade-required",
        reason,
        previousFingerprint,
        nextFingerprint,
        owedMutations,
        ...(backup !== undefined ? { backup } : {}),
      },
      { cause },
    );
  };

  if (owedMutations > 0) {
    const drainableTables: [string, UpgradeTable["entry"]][] = [];
    for (const [journal, edits] of unresolved) {
      const table = tableByJournal.get(journal);
      if (!table || !canDrainOnPreviousSchema(table, catalog, edits)) return refuse("incompatible");
      if (edits.some((edit) => edit.status !== "pending" || edit.attempted || edit.pessimistic)) {
        return refuse("unresolved");
      }
      drainableTables.push([table.key, table.entry]);
    }
    if (!args.online || args.backupRequested) return refuse("offline");
    let deliveryError: unknown;
    try {
      const drainRegistry = attachSyncRegistrySchema(Object.fromEntries(drainableTables), localSchema);
      await args.drain(drainRegistry);
    } catch (error) {
      deliveryError = error;
    }
    unresolved = await readUnresolvedEdits(db, catalog, localSchema);
    owedMutations = [...unresolved.values()].reduce((count, rows) => count + rows.length, 0);
    if (owedMutations > 0) return refuse("delivery", deliveryError);
  } else if (!args.online) {
    const names = previousCache ?? tables;
    for (const { syncedName } of names) {
      if (!catalog.has(syncedName)) continue;
      const { rows } = await db.query<{ has_rows: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM ${quoteIdentifier(localSchema)}.${quoteIdentifier(syncedName)}) AS has_rows`,
      );
      if (rows[0]?.has_rows) return refuse("offline");
    }
  }

  try {
    await db.transaction(async (tx) => {
      await extendLocalEnums(tx, registry);
      await rebuildDurableSchema(tx, catalog, tables, previousCache, localSchema);
      await tx.exec(generateLocalSchemaSql(registry));
      await args.resetReadMetadata(tx);
      await writeStoredRegistryFingerprint(tx, registry, nextFingerprint);
      await writeStoredLocalSchemaFingerprint(tx, registry, args.nextSchemaFingerprint);
      await writeCacheHydrating(tx, registry, true);
      await writeCacheRelations(tx, registry);
    });
  } catch (error) {
    return refuse("schema", error);
  }
  return { status: "rebuilt", previousFingerprint, nextFingerprint, owedMutations: 0 };
}

export async function readCacheHydrating(db: MutationDb, registry: SyncTableRegistry): Promise<boolean> {
  return (await readMetaValue(db, registry, CACHE_HYDRATING_KEY)) === "true";
}

async function readMetaValue(db: MutationDb, registry: SyncTableRegistry, key: string): Promise<string | undefined> {
  const meta = getLocalMetaTable(registry);
  const query = metaQueryBuilder.select({ value: meta.value }).from(meta).where(eq(meta.key, key)).toSQL();
  const result = await db.query<{ value: string }>(query.sql, query.params as unknown[]);
  return result.rows[0]?.value;
}

async function readCacheRelations(
  db: MutationDb,
  registry: SyncTableRegistry,
): Promise<LocalCacheRelation[] | undefined> {
  const stored = await readMetaValue(db, registry, CACHE_RELATIONS_KEY);
  return stored === undefined ? undefined : (JSON.parse(stored) as LocalCacheRelation[]);
}

async function writeCacheRelations(db: MutationDb, registry: SyncTableRegistry): Promise<void> {
  await upsertMetaValue(db, registry, CACHE_RELATIONS_KEY, JSON.stringify(getLocalCacheRelations(registry)));
}

export async function writeCacheHydrating(db: MutationDb, registry: SyncTableRegistry, pending: boolean) {
  await upsertMetaValue(db, registry, CACHE_HYDRATING_KEY, String(pending));
}

/** The registry fingerprint under which the local store was provisioned, or null if unstamped. */
export async function readStoredRegistryFingerprint(
  db: MutationDb,
  registry: SyncTableRegistry,
): Promise<string | null> {
  const meta = getLocalMetaTable(registry);
  const query = metaQueryBuilder
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, REGISTRY_FINGERPRINT_KEY))
    .limit(1)
    .toSQL();
  const result = await db.query<{ value: string }>(query.sql, query.params as unknown[]);

  return result.rows[0]?.value ?? null;
}

/** Meta-key prefix for a persisted `lazy + persistent` group activation (ADR-0021 §2). */
const LAZY_ACTIVATION_PREFIX = "lazy_active:";

/**
 * The consistency-group keys of `lazy + persistent` groups that were activated on a previous boot
 * (ADR-0021 §2). On boot these are promoted into the eager subscription set, so a once-activated durable
 * lazy group resumes permanently with no per-session re-evaluation. (`ephemeral` activation is never
 * persisted, so it never appears here.)
 */
export async function readActivatedLazyGroups(db: MutationDb, registry: SyncTableRegistry): Promise<Set<string>> {
  const meta = getLocalMetaTable(registry);
  const query = metaQueryBuilder
    .select({ key: meta.key })
    .from(meta)
    .where(like(meta.key, `${LAZY_ACTIVATION_PREFIX}%`))
    .toSQL();
  const result = await db.query<{ key: string }>(query.sql, query.params as unknown[]);
  return new Set(result.rows.map((row) => row.key.slice(LAZY_ACTIVATION_PREFIX.length)));
}

/** Upsert one meta key — the shared write shape for activations, schema identity, and safety markers. */
async function upsertMetaValue(db: MutationDb, registry: SyncTableRegistry, key: string, value: string): Promise<void> {
  const meta = getLocalMetaTable(registry);
  const query = metaQueryBuilder
    .insert(meta)
    .values({ key, value })
    .onConflictDoUpdate({ target: meta.key, set: { value } })
    .toSQL();
  await db.query(query.sql, query.params as unknown[]);
}

/** Persist a `lazy + persistent` group's activation, so the next boot promotes it to eager (ADR-0021 §2). */
export async function writeLazyGroupActivation(
  db: MutationDb,
  registry: SyncTableRegistry,
  groupKey: string,
): Promise<void> {
  await upsertMetaValue(db, registry, `${LAZY_ACTIVATION_PREFIX}${groupKey}`, "1");
}

/** Clear a persisted lazy activation — an explicit `desync` reverts the group to dormant next boot (ADR-0021 §2). */
export async function clearLazyGroupActivation(
  db: MutationDb,
  registry: SyncTableRegistry,
  groupKey: string,
): Promise<void> {
  const meta = getLocalMetaTable(registry);
  const query = metaQueryBuilder
    .delete(meta)
    .where(eq(meta.key, `${LAZY_ACTIVATION_PREFIX}${groupKey}`))
    .toSQL();
  await db.query(query.sql, query.params as unknown[]);
}

/** Stamp the local store with the registry fingerprint it is provisioned under. */
export async function writeStoredRegistryFingerprint(
  db: MutationDb,
  registry: SyncTableRegistry,
  fingerprint: string,
): Promise<void> {
  await upsertMetaValue(db, registry, REGISTRY_FINGERPRINT_KEY, fingerprint);
}

/**
 * The durable-schema fingerprint the local store was last provisioned under, or null
 * when initial provisioning has not completed.
 */
export async function readStoredLocalSchemaFingerprint(
  db: MutationDb,
  registry: SyncTableRegistry,
): Promise<string | null> {
  const meta = getLocalMetaTable(registry);
  const query = metaQueryBuilder
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, LOCAL_SCHEMA_FINGERPRINT_KEY))
    .limit(1)
    .toSQL();
  const result = await db.query<{ value: string }>(query.sql, query.params as unknown[]);

  return result.rows[0]?.value ?? null;
}

/**
 * Stamp the durable-schema fingerprint the store is now provisioned under (slice 3). Called ONLY after a
 * successful durable-schema exec — every full durable exec (initial provisioning,
 * `dropReadCache`) and its stamp travel together, so the fingerprint never claims a schema that was not run.
 */
export async function writeStoredLocalSchemaFingerprint(
  db: MutationDb,
  registry: SyncTableRegistry,
  fingerprint: string,
): Promise<void> {
  await upsertMetaValue(db, registry, LOCAL_SCHEMA_FINGERPRINT_KEY, fingerprint);
}

/**
 * The durable recovery-required marker. Its
 * `pgxsinkit_local_meta` value is `"true"` while a `sending` journal row MAY have been committed since the
 * last clean settle, and `"false"` once pgxsinkit has PROVEN no `sending` row remains. Absent means the
 * store has not initialized the marker yet: run one conservative recovery pass, then initialize it.
 *
 * The invariant the whole slice protects: **the marker is never `"false"` while a committed `sending`
 * journal row exists.** It is upheld by marker-first ordering — {@link writeMutationRecoveryRequired}(true)
 * is awaited (and auto-commits) strictly BEFORE the first pending→sending transition of a dirty epoch — and
 * by the self-verifying clear ({@link clearMutationRecoveryMarkerIfSettled}), which only writes `"false"`
 * when NOT EXISTS any `sending` row across every writable journal.
 */
export const MUTATION_RECOVERY_REQUIRED_KEY = "mutation_recovery_required";

/**
 * Read the durable recovery-required marker: `true`/`false` for the stored value, or `null` when the key is
 * absent (the marker has not been initialized).
 *
 * FIX 4 (fail closed): the marker is a SAFETY marker — `false` is the ONLY value that skips recovery, so any
 * present value that is not exactly `"true"` or `"false"` (corruption, a future encoding, stray whitespace, a
 * partial/manual edit) must NOT be decoded as clean. It is logged on the debug rail and treated as `true`
 * (recovery required); the recovery pass then rewrites a well-formed value.
 */
export async function readMutationRecoveryRequired(
  db: MutationDb,
  registry: SyncTableRegistry,
): Promise<boolean | null> {
  const meta = getLocalMetaTable(registry);
  const query = metaQueryBuilder
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, MUTATION_RECOVERY_REQUIRED_KEY))
    .limit(1)
    .toSQL();
  const result = await db.query<{ value: string }>(query.sql, query.params as unknown[]);
  const value = result.rows[0]?.value;
  if (value == null) {
    return null;
  }
  if (value === "true") return true;
  if (value === "false") return false;
  // Unexpected durable value → fail CLOSED: run recovery (which rewrites a well-formed marker afterward).
  syncDebug("mutation recovery marker has an unexpected value — treating as recovery-required (fail closed)", {
    value,
  });
  return true;
}

/**
 * Upsert the durable recovery-required marker to `"true"`/`"false"` unconditionally. The `true` write is the
 * marker-first SET (awaited before the first `sending` transition of a dirty epoch); the `false` write
 * initializes an absent marker AFTER a conservative recovery pass has guaranteed no `sending` row remains.
 */
export async function writeMutationRecoveryRequired(
  db: MutationDb,
  registry: SyncTableRegistry,
  required: boolean,
): Promise<void> {
  await upsertMetaValue(db, registry, MUTATION_RECOVERY_REQUIRED_KEY, required ? "true" : "false");
}

/** The writable (non-`readonly`) table keys of a registry — the journals a recovery/clear pass spans. */
function writableTableKeys(registry: SyncTableRegistry): string[] {
  return Object.keys(registry).filter((key) => registry[key]?.mode !== "readonly");
}

/**
 * Self-verifying clear: set the marker to `"false"` in ONE guarded, Drizzle-composed
 * statement — but only where NOT EXISTS any `sending` row in ANY writable journal (the EXISTS-union is built
 * from the registry's journal Drizzle objects via {@link getJournalTable}). Correct regardless of JS
 * bookkeeping: a concurrent enqueue that committed a `sending` row makes the guard fail, so the marker stays
 * `"true"`. Returns `{ cleared }` from the statement's affected-row count (pgwasm reports `affectedRows`) —
 * `true` when the guard passed (an existing marker row flipped/held at `"false"`), `false` when a `sending`
 * row blocked it OR no marker row exists yet. Off the boot path AND at the end of a boot recovery pass.
 *
 * The marker row must already exist for this UPDATE to take effect; the absent-store INIT is a distinct
 * unconditional {@link writeMutationRecoveryRequired}(false) after the initialization pass (a pure guarded UPDATE
 * cannot create the row, and drizzle-rc.4 cannot render a from-less guarded insert-select).
 */
export async function clearMutationRecoveryMarkerIfSettled(
  db: MutationDb,
  registry: SyncTableRegistry,
): Promise<{ cleared: boolean }> {
  const meta = getLocalMetaTable(registry);
  const noSendingConditions = writableTableKeys(registry).map((key) => {
    const journal = getJournalTable(registry, key);
    return notExists(
      metaQueryBuilder
        .select({ one: sql`1` })
        .from(journal)
        .where(eq(journal.status, "sending")),
    );
  });
  const query = metaQueryBuilder
    .update(meta)
    .set({ value: "false" })
    .where(and(eq(meta.key, MUTATION_RECOVERY_REQUIRED_KEY), ...noSendingConditions))
    .toSQL();
  const result = (await db.query(query.sql, query.params as unknown[])) as { affectedRows?: number };
  return { cleared: (result.affectedRows ?? 0) > 0 };
}

/**
 * Reconcile a store created by a supported release against the current registry fingerprint. An unstamped
 * store is stamped; an unchanged fingerprint is a no-op. On a change, the read cache is rebuilt only when
 * no mutations are owed. Otherwise the rebuild is deferred until a later boot, preserving local writes.
 */
export async function reconcileLocalStoreVersion<TRegistry extends SyncTableRegistry>(args: {
  db: MutationDb & Pick<PgwasmClient, "transaction">;
  registry: TRegistry;
  runtime: VersionReconcileRuntime;
  resetReadMetadata?: (tx: Transaction) => Promise<void>;
  onSchemaChange?: (event: LocalStoreVersionEvent) => void | Promise<void>;
}): Promise<LocalStoreVersionEvent | null> {
  const { db, registry, runtime } = args;
  const stored = await readStoredRegistryFingerprint(db, registry);
  const current = runtime.registryVersion;

  if (stored === current) {
    // A legacy store booted successfully with its matching registry; its ownership can now be recorded.
    if ((await readCacheRelations(db, registry)) === undefined) await writeCacheRelations(db, registry);
    return null;
  }

  if (stored === null) {
    await writeStoredRegistryFingerprint(db, registry, current);
    await writeCacheRelations(db, registry);
    return null;
  }

  return rebuildReadCacheOrDefer(args, stored);
}

/** Rebuild the read cache after a clean drain, or defer while mutations remain owed. */
async function rebuildReadCacheOrDefer<TRegistry extends SyncTableRegistry>(
  args: {
    db: MutationDb & Pick<PgwasmClient, "transaction">;
    registry: TRegistry;
    runtime: VersionReconcileRuntime;
    resetReadMetadata?: (tx: Transaction) => Promise<void>;
    onSchemaChange?: (event: LocalStoreVersionEvent) => void | Promise<void>;
  },
  previousFingerprint: string,
): Promise<LocalStoreVersionEvent> {
  const { db, registry, runtime, onSchemaChange } = args;
  const current = runtime.registryVersion;
  const stats = await runtime.readMutationStats();
  const owedMutations =
    stats.pendingCount + stats.sendingCount + stats.failedCount + stats.quarantinedCount + stats.conflictedCount;

  if (owedMutations > 0) {
    const event: LocalStoreVersionEvent = {
      status: "deferred",
      previousFingerprint,
      nextFingerprint: current,
      owedMutations,
    };
    await onSchemaChange?.(event);
    return event;
  }

  await db.transaction(async (tx) => {
    await tx.exec(buildDropReadCacheSql(registry, { restrict: true }));
    await tx.exec(generateLocalSchemaSql(registry));
    await args.resetReadMetadata?.(tx);
    await writeStoredRegistryFingerprint(tx, registry, current);
    await writeStoredLocalSchemaFingerprint(tx, registry, computeLocalSchemaFingerprint(registry));
    await writeCacheHydrating(tx, registry, true);
    await writeCacheRelations(tx, registry);
  });
  const event: LocalStoreVersionEvent = {
    status: "rebuilt",
    previousFingerprint,
    nextFingerprint: current,
    owedMutations: 0,
  };
  await onSchemaChange?.(event);
  return event;
}
