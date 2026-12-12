import { expect, it } from "bun:test";

import { sql } from "drizzle-orm";

import { defineSyncRegistry, type SyncTableRegistry } from "@pgxsinkit/contracts";
import { projectionKeyRowsSyncRegistry, projectionKeyRowsTable } from "@pgxsinkit/schema";
import { createSyncServer } from "@pgxsinkit/server";
import { createServerDb, readIntegrationEnv, startNativeSyncStack, waitFor } from "@pgxsinkit/test-utils";

import { startCircuitsSync } from "../../packages/client/src/circuits/group-sync";
import { getSyncedLocalTable } from "../../packages/client/src/local-tables";
import { generateLocalSchemaSql } from "../../packages/client/src/schema";
import { DEFAULT_METADATA_SCHEMA } from "../../packages/client/src/sync/metadata-tables";
import { createCircuitsTestPgwasm } from "../support/circuits-pgwasm";
import { drizzleOver } from "../support/drizzle";
import { qualifiedRowsRegistry } from "../support/schema-qualified";

const env = readIntegrationEnv();
const publicRowsRegistry = defineSyncRegistry({ rows: projectionKeyRowsSyncRegistry.projection_key_rows });
const subject = "ce4bd7cb-b30f-40a1-9654-a7b6f200b009";
const snapshotRow = { id: "d11706e6-8470-46cf-9bc5-4d02acdf4009", ownerId: subject };
const liveRow = { id: "c5e93b9b-26dc-46f3-91ae-fc312d397009", ownerId: subject };

async function openReader(registry: SyncTableRegistry, cleanup: AsyncDisposableStack) {
  const db = createServerDb(registry, env.databaseUrl);
  cleanup.defer(db.close);
  const stack = await startNativeSyncStack({
    env,
    registry,
    createServer: (readPath) =>
      createSyncServer({
        authorizeMutations: () => "test-fixture",
        registry,
        db: db.db,
        resolveAuthClaims: () => ({ sub: subject }),
        readPath,
      }),
  });
  cleanup.defer(stack.stop);

  const pg = await createCircuitsTestPgwasm();
  cleanup.defer(() => pg.close());
  await pg.exec(generateLocalSchemaSql(registry));
  const sync = await startCircuitsSync(pg, {
    registry,
    controlPlaneUrl: stack.controlPlaneUrl,
    streamBaseUrl: stack.streamBaseUrl,
    metadataSchema: DEFAULT_METADATA_SCHEMA,
  });
  cleanup.defer(sync.unsubscribe);

  const localDb = drizzleOver(pg);
  const table = getSyncedLocalTable(registry, "rows");
  const value = sql<string>`value`;
  return () => localDb.select({ value }).from(table).orderBy(value);
}

it("keeps same-named tables isolated in both the snapshot and the live stream", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { db, close } = createServerDb(qualifiedRowsRegistry, env.databaseUrl);
  cleanup.defer(close);
  const qualifiedTable = qualifiedRowsRegistry.rows.table;

  // Use the same source key in both schemas, with a distinct value in each.
  await db.transaction(async (tx) => {
    await tx.insert(projectionKeyRowsTable).values({ ...snapshotRow, value: "public snapshot" });
    await tx.insert(qualifiedTable).values({ ...snapshotRow, value: "qualified snapshot" });
  });

  const readPublic = await openReader(publicRowsRegistry, cleanup);
  const readQualified = await openReader(qualifiedRowsRegistry, cleanup);
  await waitFor(async () => {
    expect(await readPublic()).toEqual([{ value: "public snapshot" }]);
    expect(await readQualified()).toEqual([{ value: "qualified snapshot" }]);
  });

  await db.transaction(async (tx) => {
    await tx.insert(projectionKeyRowsTable).values({ ...liveRow, value: "public live" });
    await tx.insert(qualifiedTable).values({ ...liveRow, value: "qualified live" });
  });
  await waitFor(async () => {
    expect(await readPublic()).toEqual([{ value: "public live" }, { value: "public snapshot" }]);
    expect(await readQualified()).toEqual([{ value: "qualified live" }, { value: "qualified snapshot" }]);
  });
}, 60_000);
