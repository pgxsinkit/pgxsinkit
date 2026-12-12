import { describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { bigint, uuid, varchar } from "drizzle-orm/pg-core";

import { getJournalTable, getSyncedLocalTable } from "@pgxsinkit/client";
import {
  defineSyncRegistry,
  defineSyncTable,
  generateReceiptedMutationId,
  isReceiptedMutationId,
  type MutationEnvelope,
  mutationEnvelopeSchema,
} from "@pgxsinkit/contracts";

import { createSyncClient } from "../../packages/client/src/index";
import { createMutationRuntime, type MutationDb } from "../../packages/client/src/mutation";
import { generateLocalSchemaSql } from "../../packages/client/src/schema";
import { drizzleOver } from "../support/drizzle";
import { createSchemaTestPgwasm } from "../support/pgwasm-store";

const records = defineSyncTable({
  tableName: "receipt_records",
  makeColumns: () => ({
    id: uuid("id").primaryKey(),
    title: varchar("title", { length: 200 }).notNull(),
    updatedAtUs: bigint("updated_at_us", { mode: "bigint" }).notNull(),
  }),
  mode: "readwrite",
  conflictPolicy: "last-write-wins",
  governance: {
    managedFields: [{ column: "updatedAtUs", applyOn: ["create", "update"], strategy: "nowMicroseconds" }],
  },
});
const registry = defineSyncRegistry({ records });
const batchWriteUrl = "https://example.invalid/functions/write/api/mutations";
const id = "01963227-d4c7-72db-b858-f89f6af80101";

function acknowledgement(mutations: MutationEnvelope[], covered = true) {
  return Response.json(
    {
      acks: mutations.map((mutation) => ({
        tableName: mutation.tableName,
        entityKey: mutation.entityKey,
        mutationId: mutation.mutationId,
        mutationSeq: mutation.mutationSeq,
        status: "acked",
        serverUpdatedAtUs: "100",
      })),
    },
    { headers: covered ? { "X-Pgxsinkit-Mutation-Receipts": "v1" } : {} },
  );
}

describe("durable mutation receipt client contract", () => {
  it("recovers a lost pessimistic response through public retry and flush after reopening", async () => {
    const storePath = path.resolve("tmp/agents/receipt-public", crypto.randomUUID());
    await mkdir(path.dirname(storePath), { recursive: true });
    const options = {
      storePath,
      registry,
      batchWriteUrl,
      controlPlaneUrl: "https://example.invalid/control",
      streamBaseUrl: "https://example.invalid/streams",
      syncEnabled: false,
    };
    let client = await createSyncClient({ ...options, mutationReceipts: "v1" });
    const originalFetch = globalThis.fetch;
    const sends: MutationEnvelope[][] = [];
    globalThis.fetch = (async (input, init) => {
      expect(String(input)).toBe(`${batchWriteUrl}/receipts/v1/unit`);
      const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
      sends.push(mutations);
      if (sends.length === 1) throw new TypeError("Failed to fetch");
      return acknowledgement(mutations);
    }) as typeof fetch;
    try {
      await expect(
        client.transaction({ mode: "pessimistic" }, (tx) => {
          tx.tables.records.create({ id, title: "First" });
          tx.tables.records.create({ id: "01963227-d4c7-72db-b858-f89f6af80102", title: "Second" });
        }),
      ).rejects.toThrow("Failed to fetch");
      await client.drizzle.update(getJournalTable(registry, "records")).set({
        nextRetryAtUs: (BigInt(Date.now()) * 1000n + 60_000_000n).toString(),
      });
      await client.flush();
      expect(sends).toHaveLength(1);
      await client.stop();
      client = await createSyncClient(options);
      await client.retryFailed();
      await client.flush();
      expect(sends).toHaveLength(2);
      expect(sends[1]!.map((mutation) => mutation.mutationId)).toEqual(
        sends[0]!.map((mutation) => mutation.mutationId),
      );
      expect((await client.mutations.summary()).ackedCount).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      await client.stop();
      await rm(storePath, { recursive: true, force: true });
    }
  });

  it("reserves valid UUIDv8 identities while preserving legacy UUID identities", () => {
    const mutationId = generateReceiptedMutationId();
    expect(isReceiptedMutationId(mutationId)).toBe(true);
    expect(isReceiptedMutationId(crypto.randomUUID())).toBe(false);
    expect(
      mutationEnvelopeSchema.safeParse({
        tableName: "records",
        entityKey: { id },
        mutationId,
        mutationSeq: 1,
        kind: "create",
        payload: { id, title: "Original" },
        clientTimestampUs: "1",
      }).success,
    ).toBe(true);
  });

  it("keeps each persisted intent's transport through opt-in and opt-out", async () => {
    const db = await createSchemaTestPgwasm(generateLocalSchemaSql(registry));
    const legacy = createMutationRuntime({ db, registry, batchWriteUrl });
    const covered = createMutationRuntime({ db, registry, batchWriteUrl, mutationReceipts: "v1" });
    const originalFetch = globalThis.fetch;
    const sends: Array<{ url: string; mutations: MutationEnvelope[] }> = [];
    globalThis.fetch = (async (input, init) => {
      const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
      sends.push({ url: String(input), mutations });
      if (sends.length === 1) throw new TypeError("Failed to fetch");
      return acknowledgement(mutations);
    }) as typeof fetch;
    try {
      await legacy.create("records", { id, title: "Old queued edit" });
      await legacy.flush();
      await covered.retryFailed();
      await covered.flush();
      await covered.create("records", { id: "01963227-d4c7-72db-b858-f89f6af80102", title: "Covered queued edit" });
      // An older configuration of the new client must retain the receipt contract encoded at enqueue.
      await legacy.flush();
      expect(sends).toHaveLength(3);
      expect(sends[0]!.url).toBe(batchWriteUrl);
      expect(sends[0]!.mutations.every((mutation) => !isReceiptedMutationId(mutation.mutationId))).toBe(true);
      expect(sends[1]!.url).toBe(batchWriteUrl);
      expect(sends[1]!.mutations[0]!.mutationId).toBe(sends[0]!.mutations[0]!.mutationId);
      expect(sends[2]!.url).toBe(`${batchWriteUrl}/receipts/v1`);
      expect(sends[2]!.mutations.every((mutation) => isReceiptedMutationId(mutation.mutationId))).toBe(true);
      expect((await covered.readMutationDetails()).every((mutation) => mutation.status === "acked")).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      await db.close();
    }
  });

  it("retains an unconfirmed intent when a 200 response omits the receipt contract", async () => {
    const db = await createSchemaTestPgwasm(generateLocalSchemaSql(registry));
    const runtime = createMutationRuntime({
      db,
      registry,
      batchWriteUrl,
      mutationReceipts: "v1",
      maxMutationAttempts: 1,
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
      return acknowledgement(mutations, false);
    }) as typeof fetch;
    try {
      await runtime.create("records", { id, title: "Awaiting proof" });
      await runtime.flush();
      const [detail] = await runtime.readMutationDetails();
      expect(detail).toMatchObject({ status: "quarantined", lastHttpStatus: null });
      expect(detail!.lastError).toContain("did not confirm durable mutation receipts");
      expect(
        await runtime.inspectQuarantinedMutationRetry({
          table: "records",
          mutationId: detail!.mutationId,
          attemptCount: detail!.attemptCount,
        }),
      ).toMatchObject({ status: "eligible" });
    } finally {
      globalThis.fetch = originalFetch;
      await db.close();
    }
  });

  it("pins an absent first-dispatch base through crash recovery and a later streamed version", async () => {
    const db = await createSchemaTestPgwasm(generateLocalSchemaSql(registry));
    const runtime = createMutationRuntime({ db, registry, batchWriteUrl, mutationReceipts: "v1" });
    const originalFetch = globalThis.fetch;
    const sends: MutationEnvelope[][] = [];
    globalThis.fetch = (async (_input, init) => {
      const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
      sends.push(mutations);
      if (sends.length === 1) throw new TypeError("Failed to fetch");
      return acknowledgement(mutations);
    }) as typeof fetch;
    try {
      await runtime.create("records", { id, title: "Original" });
      await runtime.flush();
      const journal = getJournalTable(registry, "records");
      const synced = getSyncedLocalTable(registry, "records");
      // A crash before local settlement leaves sending. A subsequent stream can already contain a later edit.
      await drizzleOver(db).update(journal).set({ status: "sending" });
      await drizzleOver(db).insert(synced).values({ id, title: "Later edit", updatedAtUs: 999n });
      await runtime.recoverSending();
      const canceled = createMutationRuntime({
        db,
        registry,
        batchWriteUrl,
        mutationReceipts: "v1",
        getAuthToken: async () => {
          canceled.abortInFlight();
          return undefined;
        },
      });
      await canceled.flush();
      await runtime.flush();
      expect(sends).toHaveLength(2);
      expect(sends[0]![0]!.mutationId).toBe(sends[1]![0]!.mutationId);
      expect(sends[0]![0]!.baseServerVersion).toBeUndefined();
      expect(sends[1]![0]!.baseServerVersion).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      await db.close();
    }
  });

  it.each([404, 409])("preserves a covered unit through an unsigned HTTP %s and explicit retry", async (httpStatus) => {
    const db = await createSchemaTestPgwasm(generateLocalSchemaSql(registry));
    const runtime = createMutationRuntime({ db, registry, batchWriteUrl, mutationReceipts: "v1" });
    const originalFetch = globalThis.fetch;
    const sends: MutationEnvelope[][] = [];
    globalThis.fetch = (async (_input, init) => {
      const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
      sends.push(mutations);
      return sends.length === 1
        ? new Response("Unconfirmed refusal", { status: httpStatus })
        : acknowledgement(mutations);
    }) as typeof fetch;
    try {
      const unitId = crypto.randomUUID();
      await runtime.batch(
        [
          { table: "records", kind: "create", input: { id, title: "First" } },
          { table: "records", kind: "create", input: { id: "01963227-d4c7-72db-b858-f89f6af80102", title: "Second" } },
        ],
        { id: unitId, mode: "pessimistic" },
      );
      await expect(runtime.flushUnit(unitId)).rejects.toThrow("Unconfirmed refusal");
      expect((await runtime.readMutationDetails()).map((mutation) => mutation.status)).toEqual(["failed", "failed"]);
      await runtime.retryFailed();
      expect((await runtime.readMutationDetails()).map((mutation) => mutation.status)).toEqual(["pending", "pending"]);
      const drainOnly = createMutationRuntime({ db, registry, batchWriteUrl, onlyUnattempted: true });
      await drainOnly.flush();
      expect(sends).toHaveLength(1);
      const journal = getJournalTable(registry, "records");
      await drizzleOver(db)
        .update(journal)
        .set({ status: "quarantined" })
        .where(eq(journal.mutationId, sends[0]![0]!.mutationId));
      await runtime.flush();
      expect(sends).toHaveLength(1);
      await drizzleOver(db)
        .update(journal)
        .set({ status: "pending" })
        .where(eq(journal.mutationId, sends[0]![0]!.mutationId));
      await runtime.flush();
      expect(sends).toHaveLength(2);
      expect(sends[1]!.map((mutation) => mutation.mutationId)).toEqual(
        sends[0]!.map((mutation) => mutation.mutationId),
      );
      expect((await runtime.readMutationDetails()).every((mutation) => mutation.status === "acked")).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      await db.close();
    }
  });

  it.each(["update", "delete"] as const)(
    "offers supervised retry of a covered %s after an ambiguous 503",
    async (kind) => {
      const db = await createSchemaTestPgwasm(generateLocalSchemaSql(registry));
      const runtime = createMutationRuntime({
        db,
        registry,
        batchWriteUrl,
        mutationReceipts: "v1",
        maxMutationAttempts: 1,
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response("Upstream unavailable", { status: 503 })) as unknown as typeof fetch;
      try {
        await drizzleOver(db)
          .insert(getSyncedLocalTable(registry, "records"))
          .values({ id, title: "Original", updatedAtUs: 1n });
        if (kind === "update") await runtime.update("records", { id }, { title: "Offline correction" });
        else await runtime.delete("records", { id });
        await runtime.flush();
        const [detail] = await runtime.readMutationDetails();
        const request = {
          table: "records" as const,
          mutationId: detail!.mutationId,
          attemptCount: detail!.attemptCount,
        };
        expect(await runtime.inspectQuarantinedMutationRetry(request)).toMatchObject({ status: "eligible" });
        globalThis.fetch = (async (input, init) => {
          expect(String(input)).toBe(`${batchWriteUrl}/receipts/v1`);
          const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
          expect(mutations[0]!.kind).toBe(kind);
          return acknowledgement(mutations);
        }) as typeof fetch;
        expect(await runtime.retryQuarantinedMutation(request)).toEqual({ status: "acked" });
        const [settled] = await drizzleOver(db)
          .select({ status: getJournalTable(registry, "records").status })
          .from(getJournalTable(registry, "records"))
          .where(eq(getJournalTable(registry, "records").mutationId, request.mutationId));
        expect(settled?.status).toBe("acked");
      } finally {
        globalThis.fetch = originalFetch;
        await db.close();
      }
    },
  );

  it("rolls back interrupted local unit settlement and retries the original complete unit", async () => {
    const db = await createSchemaTestPgwasm(generateLocalSchemaSql(registry));
    let failCommit = false;
    const interruptedDb: MutationDb = {
      query: db.query.bind(db),
      exec: async (statement) => {
        if (failCommit && statement === "COMMIT") {
          failCommit = false;
          throw new Error("Interrupted local settlement");
        }
        return db.exec(statement);
      },
    };
    const runtime = createMutationRuntime({ db: interruptedDb, registry, batchWriteUrl, mutationReceipts: "v1" });
    const originalFetch = globalThis.fetch;
    const sends: MutationEnvelope[][] = [];
    globalThis.fetch = (async (input, init) => {
      expect(String(input)).toBe(`${batchWriteUrl}/receipts/v1/unit`);
      const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
      sends.push(mutations);
      return acknowledgement(mutations);
    }) as typeof fetch;
    try {
      const unitId = crypto.randomUUID();
      await runtime.batch(
        [
          { table: "records", kind: "create", input: { id, title: "First" } },
          { table: "records", kind: "create", input: { id: "01963227-d4c7-72db-b858-f89f6af80102", title: "Second" } },
        ],
        { id: unitId, mode: "pessimistic" },
      );
      failCommit = true;
      await expect(runtime.flushUnit(unitId)).rejects.toThrow("Interrupted local settlement");
      expect((await runtime.readMutationDetails()).map((mutation) => mutation.status)).toEqual(["sending", "sending"]);
      await runtime.recoverSending();
      await runtime.flush();
      expect(sends).toHaveLength(2);
      expect(sends[1]!.map((mutation) => mutation.mutationId)).toEqual(
        sends[0]!.map((mutation) => mutation.mutationId),
      );
      expect((await runtime.readMutationDetails()).every((mutation) => mutation.status === "acked")).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      await db.close();
    }
  });

  it("keeps a concurrent enqueue outside a covered settlement that rolls back", async () => {
    const db = await createSchemaTestPgwasm(generateLocalSchemaSql(registry));
    let settlementEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      settlementEntered = resolve;
    });
    let releaseSettlement!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    const interruptedDb: MutationDb = {
      query: db.query.bind(db),
      exec: db.exec.bind(db),
      transaction: (operation) =>
        db.transaction(async (tx) => {
          await operation(tx);
          settlementEntered();
          await released;
          throw new Error("Interrupted covered settlement");
        }),
    };
    const runtime = createMutationRuntime({ db: interruptedDb, registry, batchWriteUrl, mutationReceipts: "v1" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      const { mutations } = JSON.parse(String(init?.body)) as { mutations: MutationEnvelope[] };
      return acknowledgement(mutations);
    }) as typeof fetch;
    try {
      const unitId = crypto.randomUUID();
      await runtime.batch([{ table: "records", kind: "create", input: { id, title: "Unit member" } }], {
        id: unitId,
        mode: "pessimistic",
      });
      const settling = runtime.flushUnit(unitId);
      const rejected = expect(settling).rejects.toThrow("Interrupted covered settlement");
      await entered;
      const concurrentId = "01963227-d4c7-72db-b858-f89f6af80103";
      const concurrent = runtime.create("records", { id: concurrentId, title: "Independent intent" });
      releaseSettlement();
      await rejected;
      await concurrent;
      const details = await runtime.readMutationDetails();
      expect(details.find((detail) => detail.entityKey["id"] === id)?.status).toBe("sending");
      expect(details.find((detail) => detail.entityKey["id"] === concurrentId)?.status).toBe("pending");
    } finally {
      releaseSettlement();
      globalThis.fetch = originalFetch;
      await db.close();
    }
  });
});
