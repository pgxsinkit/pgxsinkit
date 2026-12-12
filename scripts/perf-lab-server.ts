import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import type { AnyPgTable } from "drizzle-orm/pg-core";
import { getColumns } from "drizzle-orm/utils";
import { createSchemaFactory } from "drizzle-orm/zod";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";

import {
  type BatchMutationRequest,
  batchMutationRequestSchema,
  type MutationAck,
  quoteIdentifier as quoteIdent,
  type SyncTableEntry,
  type SyncTableRegistry,
} from "@pgxsinkit/contracts";
import {
  buildSyntheticCreatePayload,
  buildSyntheticGovernanceSql,
  buildSyntheticRegistry,
  buildSyntheticRegistrySchemaName,
  buildSyntheticServerSchemaSql,
  buildSyntheticTruncateSql,
  countSyntheticWorkloadRows,
  defaultSyntheticPerfLabScenario,
  type DemoJwtClaims,
  findSyntheticPerfLabScenarioDefinition,
  syntheticPerfLabScenarioDefinitions,
} from "@pgxsinkit/schema";

import { parseDemoAuthClaimsFromRequest } from "../apps/write-api/src/demo-auth";
import {
  barrierPath,
  createBarrierHandler,
  createCircuitsEngineClient,
  createRefreshHandler,
  createReleaseHandler,
  createStreamGate,
  createSubscribeHandler,
  importStreamTokenKey,
  refreshPath,
  releasePath,
  STREAM_READ_EXPOSED_HEADERS,
  subscribePath,
} from "../packages/server/src/circuits/index";
import {
  buildPlpgsqlBatchFunctionDdl,
  executePlpgsqlBatch,
  expectedApplyFingerprint,
} from "../packages/server/src/mutations/plpgsql-apply";
import { applyMutationsWithReceipts } from "../packages/server/src/mutations/receipts";
import {
  PERF_LAB_CIRCUITS_ENGINE_URL,
  PERF_LAB_DATABASE_URL,
  PERF_LAB_DURABLE_STREAMS_URL,
  PERF_LAB_HOST,
  PERF_LAB_STREAM_MOUNT_PATH,
  PERF_LAB_WRITE_API_PORT,
} from "./perf-lab-config";

const { createInsertSchema: createMutationInsertSchema } = createSchemaFactory({
  coerce: { date: true },
});

type PerfLabReadQueryClient = Pick<typeof adminDb, "select">;

const allowedOrigins = ["http://localhost:5174", "http://127.0.0.1:5174"];

const provisionSchema = z.object({
  tableCount: z.number().int().min(1),
  extraColumnCount: z.number().int().min(1),
});

const seedSchema = z.object({
  rowCount: z.number().int().min(1),
});

type PreparedPerfRegistry = {
  schemaName: string;
  tableCount: number;
  extraColumnCount: number;
  tableNames: string[];
  registry: SyncTableRegistry;
};

type BunServerHandle = {
  stop: () => void;
};

declare const Bun: {
  serve: (options: {
    hostname?: string;
    port: number;
    idleTimeout?: number;
    fetch: (request: Request) => Response | Promise<Response>;
  }) => BunServerHandle;
};

const databaseUrl = process.env["DATABASE_URL"] ?? PERF_LAB_DATABASE_URL;
const circuitsEngineUrl = process.env["CIRCUITS_ENGINE_URL"] ?? PERF_LAB_CIRCUITS_ENGINE_URL;
const durableStreamsUrl = process.env["DURABLE_STREAMS_URL"] ?? PERF_LAB_DURABLE_STREAMS_URL;
const host = process.env["WRITE_API_HOST"] ?? PERF_LAB_HOST;
const port = readPort(process.env["WRITE_API_PORT"], PERF_LAB_WRITE_API_PORT);

const adminDb = drizzle({ connection: { url: databaseUrl, bigint: true } });
const app = new Hono();

const preparedRegistries = new Map<string, PreparedPerfRegistry>();

let activeRegistry: PreparedPerfRegistry | null = null;
let provisionQueue = Promise.resolve();
let shuttingDown = false;

app.use(
  "*",
  cors({
    origin: allowedOrigins,
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    // The edge is mounted on this app (`PERF_LAB_STREAM_MOUNT_PATH`) and the lab UI reads it from a
    // browser on another origin. None of the ds protocol's response headers is CORS-safelisted, so
    // without this the stream reader sees no offset and fails every read — which would present as a
    // perf result rather than as the misconfiguration it is.
    exposeHeaders: [...STREAM_READ_EXPOSED_HEADERS],
  }),
);

app.get("/health", (context) => {
  return context.json({ ok: true });
});

app.get("/api/perf-lab/status", (context) => {
  if (!activeRegistry) {
    return context.json({ ready: false, scenario: null });
  }

  return context.json({
    ready: true,
    scenario: {
      schemaName: activeRegistry.schemaName,
      tableCount: activeRegistry.tableCount,
      extraColumnCount: activeRegistry.extraColumnCount,
      activeTable: activeRegistry.tableNames[0] ?? null,
    },
  });
});

app.post("/api/perf-lab/provision", async (context) => {
  const body = provisionSchema.parse(await context.req.json());

  await enqueueProvision(async () => {
    activeRegistry = await activateRegistry(body.tableCount, body.extraColumnCount);
  });

  return context.json({
    ok: true,
    schemaName: activeRegistry?.schemaName ?? null,
    activeTable: activeRegistry?.tableNames[0] ?? null,
  });
});

app.post("/api/perf-lab/seed", async (context) => {
  const body = seedSchema.parse(await context.req.json());
  const claims = parseDemoAuthClaimsFromRequest(context.req.raw);

  if (!claims?.sub) {
    return context.json({ message: "Perf-lab remote seeding requires a demo auth token." }, 401);
  }

  if (!activeRegistry) {
    return context.json({ message: "Perf-lab registry is not provisioned yet." }, 409);
  }

  await seedRegistryRows(activeRegistry, body.rowCount, claims);

  return context.json({
    ok: true,
    schemaName: activeRegistry.schemaName,
    activeTable: activeRegistry.tableNames[0] ?? null,
    rowCount: body.rowCount,
  });
});

app.post("/api/mutations", async (context) => {
  if (!activeRegistry) {
    return context.json({ message: "Perf-lab registry is not ready yet." }, 503);
  }

  const currentRegistry = activeRegistry;

  let rawBody: unknown;

  try {
    rawBody = await context.req.json();
  } catch {
    return context.json({ message: "Invalid batch mutation request", issues: [] }, 400);
  }

  let body: BatchMutationRequest;

  try {
    body = batchMutationRequestSchema.parse(rawBody);
  } catch (error) {
    return context.json(
      {
        message: "Invalid batch mutation request",
        issues: isValidationError(error) ? error.issues : [],
      },
      400,
    );
  }

  const validationErrors: string[] = [];

  for (const mutation of body.mutations) {
    const entry = currentRegistry.registry[mutation.tableName];

    if (!entry) {
      validationErrors.push(`Unknown table: ${mutation.tableName}`);
      continue;
    }

    const syncEntry = entry as SyncTableEntry;
    const normalizedPayload = toSchemaPayload(syncEntry, mutation.payload);
    const managedFieldViolations = findManagedFieldViolations(syncEntry, mutation.kind, normalizedPayload);

    if (managedFieldViolations.length > 0) {
      validationErrors.push(
        `${mutation.tableName}/${mutation.mutationId} includes server-managed fields: ${managedFieldViolations.join(", ")}`,
      );
      continue;
    }

    try {
      if (mutation.kind === "update") {
        const payloadKeys =
          typeof normalizedPayload === "object" && normalizedPayload !== null
            ? Object.keys(normalizedPayload as object)
            : [];
        if (payloadKeys.length === 0) {
          throw new Error("At least one field must be provided");
        }
        createMutationInsertSchema(syncEntry.table as AnyPgTable)
          .partial()
          .parse(normalizedPayload);
      } else if (mutation.kind === "create") {
        createMutationInsertSchema(syncEntry.table as AnyPgTable).parse(normalizedPayload);
      }
      // delete has no payload to validate
    } catch (error) {
      const suffix = isValidationError(error) ? ` (${JSON.stringify(error.issues)})` : "";
      validationErrors.push(`${mutation.tableName}/${mutation.mutationId}${suffix}`);
    }
  }

  if (validationErrors.length > 0) {
    return context.json({ message: `Payload validation failed: ${validationErrors.join("; ")}` }, 400);
  }

  const claims = parseDemoAuthClaimsFromRequest(context.req.raw);

  if (!claims?.sub) {
    return context.json({ message: "Perf-lab mutations require a demo auth token." }, 401);
  }

  const sanitizedBatch = sanitizeManagedFields(body, currentRegistry.registry);

  try {
    const acks = await adminDb.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL search_path TO ${quoteIdent(currentRegistry.schemaName)}, public`));
      for (const mutation of body.mutations) {
        const entry = currentRegistry.registry[mutation.tableName] as SyncTableEntry;
        const columns = getColumns(entry.table as AnyPgTable);
        const [existing] = await tx
          .select({ ownerId: columns["ownerId"]! })
          .from(entry.table as AnyPgTable)
          .where(eq(columns["id"]!, mutation.entityKey["id"]))
          .limit(1);
        if (existing && existing.ownerId !== claims.sub && !claims.app_metadata.roles.includes("admin")) {
          throw new Error("Current ownership does not permit this mutation.");
        }
      }
      let appliedPending = false;
      const apply = async (batch: BatchMutationRequest) => {
        await tx.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
        await executePlpgsqlBatch(
          tx,
          batch,
          context.req.path,
          false,
          true,
          { ...claims },
          expectedApplyFingerprint(currentRegistry.registry, { functionSchema: currentRegistry.schemaName }),
          { functionSchema: currentRegistry.schemaName },
        );
      };
      const responseAcks = await applyMutationsWithReceipts(
        tx,
        { scope: JSON.stringify(["perf-lab", currentRegistry.schemaName, claims.sub]), mutations: body.mutations },
        async (pending) => {
          appliedPending = true;
          const batch = sanitizeManagedFields({ mutations: pending }, currentRegistry.registry);
          await apply(batch);
          const outcomes: MutationAck[] = [];
          for (const mutation of batch.mutations) {
            const entry = currentRegistry.registry[mutation.tableName] as SyncTableEntry;
            const serverUpdatedAtUs = await readServerUpdatedAtUs(tx, entry, mutation.entityKey);
            outcomes.push({
              tableName: mutation.tableName,
              entityKey: mutation.entityKey,
              mutationId: mutation.mutationId,
              mutationSeq: mutation.mutationSeq,
              status: "acked",
              ...(serverUpdatedAtUs ? { serverUpdatedAtUs } : {}),
            });
          }
          return outcomes;
        },
      );
      if (!appliedPending) await apply({ mutations: [] });
      return responseAcks;
    });

    return context.json({ acks });
  } catch (error) {
    const message = formatBatchExecutionError(error);

    console.error("[perf-lab-server] /api/mutations failed", {
      schemaName: currentRegistry.schemaName,
      mutationCount: sanitizedBatch.mutations.length,
      sample: sanitizedBatch.mutations.slice(0, 3).map((mutation) => ({
        tableName: mutation.tableName,
        kind: mutation.kind,
        mutationId: mutation.mutationId,
        mutationSeq: mutation.mutationSeq,
        entityKey: mutation.entityKey,
      })),
      message,
    });
    console.error(error);

    return context.json({ message }, 500);
  }
});

// ── The native read path (ADR-0055) ───────────────────────────────────────────────────────────────
//
// The perf lab provisions its registry at RUNTIME (`/api/perf-lab/provision` picks a table/column
// count), so the subscribe handler is built per request over whichever registry is active rather than
// once at startup. Everything else is the shipped code path: the predicate comes from the registry's
// own `shape.rowFilter`, so the ownership filter this file used to splice onto a shape URL by hand is
// now compiled by the same code a production deployment runs.
const engine = createCircuitsEngineClient({ baseUrl: circuitsEngineUrl });
const streamTokenKey = await importStreamTokenKey("perf-lab-stream-token-secret");
const resolveAuthClaims = (request: Request) => parseDemoAuthClaimsFromRequest(request);

function requireActiveRegistry(): PreparedPerfRegistry | null {
  return activeRegistry;
}

app.post(subscribePath, async (context) => {
  const registry = requireActiveRegistry();
  if (!registry) return context.json({ message: "Perf-lab registry is not ready yet." }, 503);
  return createSubscribeHandler({ registry: registry.registry, engine, key: streamTokenKey, resolveAuthClaims })(
    context.req.raw,
  );
});

// Built per request over the active registry for the same reason subscribe is, and now for a second:
// the re-mint recompiles every grant — to re-authorize the private tier, and to RENEW every grant's
// engine claim by repeating its create (fork ADR-0008) — so it needs both the registry the grant was
// compiled from and the engine holding the claim.
app.post(refreshPath, async (context) => {
  const registry = requireActiveRegistry();
  if (!registry) return context.json({ message: "Perf-lab registry is not ready yet." }, 503);
  return createRefreshHandler({ registry: registry.registry, engine, key: streamTokenKey, resolveAuthClaims })(
    context.req.raw,
  );
});

// The close half of subscribe: every grant is a named claim on an engine shape, and a live claim
// blocks dormancy and eviction, so a lab that only ever subscribed would hold every shape it ever
// touched for a full lease window. No registry needed — the token carries the claims to give back.
app.post(releasePath, (context) =>
  createReleaseHandler({ engine, key: streamTokenKey, resolveAuthClaims })(context.req.raw),
);

app.get(barrierPath, (context) => createBarrierHandler({ engine, resolveAuthClaims })(context.req.raw));

// Built per request over the active registry for the same reason subscribe and re-mint are: the edge
// resolves each granted shapeKey in the registry to learn whether it must rewrite the stream's bytes
// (ADR-0055 decision 5), so a gate captured before provisioning would be reading a registry that does
// not yet describe the shapes it is serving. 503 before provisioning, mirroring the other two routes.
app.get(`${PERF_LAB_STREAM_MOUNT_PATH}/*`, async (context) => {
  const registry = requireActiveRegistry();
  if (!registry) return context.json({ message: "Perf-lab registry is not ready yet." }, 503);
  const { pathname } = new URL(context.req.url);
  return createStreamGate({ key: streamTokenKey, registry: registry.registry, durableStreamsUrl })(
    context.req.raw,
    pathname.slice(PERF_LAB_STREAM_MOUNT_PATH.length + 1),
    Math.floor(Date.now() / 1000),
  );
});

app.onError((error, context) => {
  const message = error instanceof Error ? error.message : "Unexpected perf-lab server error";
  console.error(message);
  return context.json({ message }, 500);
});

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

await installSharedAuthHelpers();
await prebuildKnownScenarioSchemas();
activeRegistry = await activateRegistry(
  defaultSyntheticPerfLabScenario.tableCount,
  defaultSyntheticPerfLabScenario.extraColumnCount,
);

const server = Bun.serve({
  hostname: host,
  port,
  idleTimeout: 120,
  fetch: app.fetch,
});

console.log(`Perf-lab write server ready on http://${host}:${port}`);

async function installSharedAuthHelpers() {
  await adminDb.execute(sql.raw(buildSyntheticGovernanceSql({} as SyncTableRegistry)));
}

async function prebuildKnownScenarioSchemas() {
  for (const definition of syntheticPerfLabScenarioDefinitions) {
    await ensurePreparedRegistry({
      tableCount: definition.scenario.tableCount,
      extraColumnCount: definition.scenario.extraColumnCount,
      schemaName: definition.schemaName,
    });
  }
}

async function activateRegistry(tableCount: number, extraColumnCount: number) {
  const preparedRegistry = await ensurePreparedRegistry({ tableCount, extraColumnCount });
  const truncateSql = buildSyntheticTruncateSql(preparedRegistry.registry);

  if (truncateSql.length > 0) {
    await adminDb.execute(sql.raw(truncateSql));
  }

  console.log(
    `Activated perf-lab schema ${preparedRegistry.schemaName} (${tableCount} tables, ${extraColumnCount} extra columns)`,
  );

  return preparedRegistry;
}

async function ensurePreparedRegistry(options: { tableCount: number; extraColumnCount: number; schemaName?: string }) {
  const matchingScenario = findSyntheticPerfLabScenarioDefinition({
    tableCount: options.tableCount,
    extraColumnCount: options.extraColumnCount,
  });
  const schemaName =
    options.schemaName ??
    matchingScenario?.schemaName ??
    buildSyntheticRegistrySchemaName({
      tableCount: options.tableCount,
      extraColumnCount: options.extraColumnCount,
    });
  const cachedRegistry = preparedRegistries.get(schemaName);

  if (cachedRegistry) {
    return cachedRegistry;
  }

  const bundle = buildSyntheticRegistry({
    tableCount: options.tableCount,
    extraColumnCount: options.extraColumnCount,
    schemaName,
  });

  console.log(
    `Preparing perf-lab schema ${schemaName} (${options.tableCount} tables, ${options.extraColumnCount} extra columns)`,
  );

  await adminDb.execute(sql.raw(buildSyntheticServerSchemaSql(bundle.registry)));
  await adminDb.execute(sql.raw(buildSyntheticGovernanceSql(bundle.registry)));
  await adminDb.execute(
    sql.raw(
      buildPlpgsqlBatchFunctionDdl(bundle.registry, {
        functionSchema: schemaName,
      }),
    ),
  );

  const preparedRegistry: PreparedPerfRegistry = {
    schemaName,
    tableCount: options.tableCount,
    extraColumnCount: options.extraColumnCount,
    tableNames: bundle.tableNames,
    registry: bundle.registry,
  };

  preparedRegistries.set(schemaName, preparedRegistry);
  return preparedRegistry;
}

async function seedRegistryRows(preparedRegistry: PreparedPerfRegistry, rowCount: number, claims: DemoJwtClaims) {
  const batchSize = 250;
  const tableCount = preparedRegistry.tableNames.length;

  if (tableCount === 0) {
    throw new Error("Perf-lab registry has no active table.");
  }

  for (const [tableIndex, tableName] of preparedRegistry.tableNames.entries()) {
    const entry = preparedRegistry.registry[tableName] as SyncTableEntry;

    for (let start = 0; start < rowCount; start += batchSize) {
      const batchEnd = Math.min(rowCount, start + batchSize);
      const rows = buildSeedInsertRows(tableIndex, start, batchEnd, preparedRegistry.extraColumnCount, claims.sub);

      await adminDb.insert(entry.table as AnyPgTable).values(rows);
    }
  }

  console.log(
    `Seeded ${countSyntheticWorkloadRows(tableCount, rowCount)} total rows across ${tableCount} tables in ${preparedRegistry.schemaName} for ${claims.sub}`,
  );
}

function buildSeedInsertRows(
  tableIndex: number,
  start: number,
  end: number,
  extraColumnCount: number,
  ownerId: string,
) {
  const rows: Array<Record<string, string | bigint>> = [];

  for (let rowIndex = start; rowIndex < end; rowIndex += 1) {
    const payload = buildSyntheticCreatePayload(tableIndex, rowIndex, extraColumnCount);
    const timestampUs = 1_700_000_000_000_000n + BigInt(rowIndex);
    const row: Record<string, string | bigint> = {
      id: payload.id,
      ownerId,
      modifiedBy: ownerId,
      status: payload.status,
      priority: payload.priority,
      createdAtUs: timestampUs,
      updatedAtUs: timestampUs,
    };

    for (let columnIndex = 0; columnIndex < extraColumnCount; columnIndex += 1) {
      const fieldKey = `field${columnIndex.toString().padStart(2, "0")}`;
      row[fieldKey] = payload[fieldKey] ?? "";
    }

    rows.push(row);
  }

  return rows;
}

function findManagedFieldViolations(
  entry: SyncTableEntry,
  mutationKind: BatchMutationRequest["mutations"][number]["kind"],
  payload: unknown,
): string[] {
  if (mutationKind === "delete" || !isPlainObject(payload)) {
    return [];
  }

  const managedFields = getManagedFieldsForOperation(entry, mutationKind);
  if (managedFields.length === 0) {
    return [];
  }

  const payloadKeys = new Set(Object.keys(payload));
  return managedFields.filter((field) => payloadKeys.has(field.propertyKey)).map((field) => field.propertyKey);
}

function sanitizeManagedFields(batch: BatchMutationRequest, registry: SyncTableRegistry): BatchMutationRequest {
  return {
    mutations: batch.mutations.map((mutation) => {
      if (mutation.kind === "delete") {
        return mutation;
      }

      const entry = registry[mutation.tableName];

      if (!entry) {
        return mutation;
      }

      const managedFields = getManagedFieldsForOperation(entry as SyncTableEntry, mutation.kind);
      if (managedFields.length === 0) {
        return mutation;
      }

      const payload = isPlainObject(mutation.payload) ? { ...mutation.payload } : {};

      for (const field of managedFields) {
        delete payload[field.propertyKey];
        delete payload[field.columnName];
      }

      return {
        ...mutation,
        payload,
      };
    }),
  };
}

function getManagedFieldsForOperation(
  entry: SyncTableEntry,
  mutationKind: BatchMutationRequest["mutations"][number]["kind"],
) {
  if (mutationKind === "delete") {
    return [];
  }

  const columns = getColumns(entry.table as AnyPgTable);
  const columnMap = new Map(Object.entries(columns).map(([propertyKey, column]) => [propertyKey, column.name]));

  return (entry.governance?.managedFields ?? [])
    .filter((field) => field.applyOn.includes(mutationKind))
    .map((field) => ({
      propertyKey: field.column,
      columnName: columnMap.get(field.column) ?? field.column,
      strategy: field.strategy,
    }));
}

function toSchemaPayload(entry: SyncTableEntry, payload: unknown): unknown {
  if (!isPlainObject(payload)) {
    return payload;
  }

  const columns = getColumns(entry.table as AnyPgTable);
  const keyMap = new Map<string, string>();

  for (const [propertyKey, column] of Object.entries(columns)) {
    keyMap.set(propertyKey, propertyKey);
    keyMap.set(column.name, propertyKey);
  }

  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [keyMap.get(key) ?? key, value]));
}

async function readServerUpdatedAtUs(
  tx: PerfLabReadQueryClient,
  entry: SyncTableEntry,
  entityKey: Record<string, string>,
): Promise<string | undefined> {
  const columns = getColumns(entry.table as AnyPgTable);
  const updatedAtColumn = Object.values(columns).find((column) => column.name === "updated_at_us");

  if (!updatedAtColumn) {
    return undefined;
  }

  const conditions = entry.primaryKey.columns.map((primaryKeyColumn) => {
    const rawValue = entityKey[primaryKeyColumn];

    if (rawValue === undefined) {
      throw new Error(`Missing entity key value for primary key column ${primaryKeyColumn}`);
    }

    const primaryKeyTableColumn = Object.values(columns).find((column) => column.name === primaryKeyColumn);

    if (!primaryKeyTableColumn) {
      throw new Error(`Missing table column metadata for primary key column ${primaryKeyColumn}`);
    }

    return eq(primaryKeyTableColumn, rawValue);
  });

  const whereClause = conditions.length === 1 ? conditions[0]! : and(...conditions);
  const rows = await tx
    .select({ updatedAtUs: updatedAtColumn })
    .from(entry.table as AnyPgTable)
    .where(whereClause)
    .limit(1);

  // The column is bigint `mode: "bigint"`, so drizzle maps the driver value to a BigInt (the generic
  // column object erases that type, hence the assertion); `String(...)` renders the same digits the
  // old `::text` projection produced (no suffix), keeping the JSON-safe string form callers expect.
  const updatedAtUs = rows[0]?.updatedAtUs as bigint | string | undefined;
  return updatedAtUs == null ? undefined : String(updatedAtUs);
}

function formatBatchExecutionError(error: unknown): string {
  const rootCause = getRootCauseError(error);

  if (!rootCause) {
    return "Batch mutation failed";
  }

  const details = [rootCause.message];
  const errorCode = getErrorStringProperty(rootCause, "code");
  const errorDetail = getErrorStringProperty(rootCause, "detail");
  const errorHint = getErrorStringProperty(rootCause, "hint");

  if (errorCode) {
    details.push(`code: ${errorCode}`);
  }

  if (errorDetail) {
    details.push(`detail: ${errorDetail}`);
  }

  if (errorHint) {
    details.push(`hint: ${errorHint}`);
  }

  return details.join(" | ");
}

function getRootCauseError(error: unknown): Error | null {
  let current = error;
  let lastError: Error | null = null;
  const seen = new Set<unknown>();

  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    lastError = current;
    current = current.cause;
  }

  return lastError;
}

function getErrorStringProperty(error: Error, key: string): string | null {
  if (!(key in error)) {
    return null;
  }

  const value = Reflect.get(error, key);
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isValidationError(error: unknown): error is { issues: unknown[] } {
  return typeof error === "object" && error !== null && "issues" in error && Array.isArray(error.issues);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function enqueueProvision(task: () => Promise<void>) {
  const nextTask = provisionQueue.then(task);
  provisionQueue = nextTask.catch(() => undefined);
  return nextTask;
}

function readPort(rawValue: string | undefined, fallback: number) {
  const parsed = Number.parseInt(rawValue ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function shutdown() {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  server.stop();
  await adminDb.$client.close();
  process.exit(0);
}
