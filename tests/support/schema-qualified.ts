import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { getTableConfig, pgSchema } from "drizzle-orm/pg-core";

import { defineSyncRegistry, defineSyncTable } from "@pgxsinkit/contracts";
import { projectionKeyRowsSyncRegistry, projectionKeyRowsTable } from "@pgxsinkit/schema";

const schema = pgSchema("schema_sync_fixture");
const { name: tableName } = getTableConfig(projectionKeyRowsTable);
const publicRows = projectionKeyRowsSyncRegistry.projection_key_rows;

export const qualifiedRowsRegistry = defineSyncRegistry({
  schema: schema.schemaName,
  tables: {
    rows: defineSyncTable({
      tableName,
      schema,
      makeColumns: publicRows.makeColumns,
      primaryKey: ["id", "owner_id"],
      mode: "readonly",
    }),
  },
});

export const qualifiedRowsTarget = `${schema.schemaName}.${tableName}`;

/** Give the isolated engine two copies of one table's schema before it starts replicating. */
export async function prepareQualifiedRowsFixture(databaseUrl: string): Promise<void> {
  const db = drizzle(databaseUrl);
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`CREATE SCHEMA ${sql.identifier(schema.schemaName)}`);
      await tx.execute(
        sql`CREATE TABLE ${qualifiedRowsRegistry.rows.table} (LIKE ${sql.identifier("public")}.${sql.identifier(tableName)} INCLUDING ALL)`,
      );
    });
  } finally {
    await db.$client.close();
  }
}
