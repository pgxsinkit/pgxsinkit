import { jsonb, pgSchema, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

import type { MutationAck } from "@pgxsinkit/contracts";

/**
 * Export this schema and table from the server's Drizzle schema before enabling mutation receipts. Receipt v1
 * retains outcomes for the lifetime of the database. Pruning a row would allow its intent to run again.
 * RLS with no client policies keeps the table private to the trusted write API, including on Supabase
 * installations whose default privileges grant table access to browser roles.
 */
export const mutationReceiptsSchema = pgSchema("pgxsinkit_private");

export const mutationReceiptsTable = mutationReceiptsSchema.table.withRLS(
  "pgxsinkit_mutation_receipts",
  {
    scopeHash: text("scope_hash").notNull(),
    mutationId: text("mutation_id").notNull(),
    intentHash: text("intent_hash").notNull(),
    acknowledgement: jsonb("acknowledgement").$type<MutationAck>().notNull(),
    recordedAt: timestamp("recorded_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.scopeHash, table.mutationId] })],
);
