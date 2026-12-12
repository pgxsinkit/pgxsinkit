import { describe, expect, it } from "bun:test";

import { eq, sql } from "drizzle-orm";
import { integer, pgTable } from "drizzle-orm/pg-core";

import type { MutationAck, MutationEnvelope } from "@pgxsinkit/contracts";
import {
  applyMutationsWithReceipts,
  mutationReceiptsSchema,
  mutationReceiptsTable,
  type MutationReceiptTransaction,
} from "@pgxsinkit/server";

import { createTablesFromSchema, drizzleOver } from "../support/drizzle";
import { createFreshTestPgwasm } from "../support/pgwasm-store";

const effectsTable = pgTable("receipt_result_effects", {
  id: integer("id").primaryKey(),
  count: integer("count").notNull(),
});

function receiptMutation(): MutationEnvelope {
  return {
    tableName: "receipt_result_effects",
    mutationId: crypto.randomUUID(),
    mutationSeq: 1,
    kind: "update",
    entityKey: { id: "1" },
    payload: { count: 1 },
    clientTimestampUs: "1000000",
  };
}

function receiptAck(mutation: MutationEnvelope): MutationAck {
  return {
    tableName: mutation.tableName,
    entityKey: mutation.entityKey,
    mutationId: mutation.mutationId,
    mutationSeq: mutation.mutationSeq,
    status: "acked",
    serverUpdatedAtUs: "123456789",
  };
}

describe("mutation receipt query result handling", () => {
  it("reuses a retained receipt through the pgwasm Drizzle rows wrapper", async () => {
    const pg = await createFreshTestPgwasm();
    try {
      await createTablesFromSchema(pg, { mutationReceiptsSchema, mutationReceiptsTable, effectsTable });
      const db = drizzleOver(pg);
      await db.insert(effectsTable).values({ id: 1, count: 0 });
      const mutation = receiptMutation();
      const scope = crypto.randomUUID();
      let applies = 0;
      const deliver = () =>
        db.transaction((tx) =>
          applyMutationsWithReceipts(tx, { scope, mutations: [mutation] }, async (pending) => {
            applies += 1;
            await tx
              .update(effectsTable)
              .set({ count: sql`${effectsTable.count} + 1` })
              .where(eq(effectsTable.id, 1));
            return pending.map(receiptAck);
          }),
        );
      const original = await deliver();
      expect(await deliver()).toEqual(original);
      expect(applies).toBe(1);
      expect(await db.select().from(effectsTable)).toEqual([{ id: 1, count: 1 }]);
      expect(await db.select().from(mutationReceiptsTable)).toHaveLength(1);
    } finally {
      await pg.close();
    }
  });

  for (const invalidResult of [undefined, null, {}, { rows: null }, { rows: [{}] }]) {
    it(`refuses an unrecognised receipt result ${JSON.stringify(invalidResult)} before applying`, async () => {
      const tx: MutationReceiptTransaction = {
        execute: async () => invalidResult,
        rollback: () => {
          throw new Error("Rollback");
        },
      };
      let applied = false;
      await expect(
        applyMutationsWithReceipts(
          tx,
          {
            scope: "result-shape-test",
            mutations: [receiptMutation()],
          },
          async (pending) => {
            applied = true;
            return pending.map(receiptAck);
          },
        ),
      ).rejects.toThrow(/Mutation receipt lookup returned/);
      expect(applied).toBe(false);
    });
  }
});
