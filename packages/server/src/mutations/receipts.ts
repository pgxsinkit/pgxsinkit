import { sql } from "drizzle-orm";

import { type MutationAck, mutationAckSchema, type MutationEnvelope } from "@pgxsinkit/contracts";

import { mutationReceiptsTable } from "./receipt-schema";
import type { TransactionClient } from "./types";

/** A live transaction, as provided by Drizzle's transaction callback. */
export interface MutationReceiptTransaction extends TransactionClient {
  rollback: () => never;
}

export interface MutationReceiptOptions {
  /**
   * A stable, server-authenticated actor/tenant identity. Authorize every requested mutation under
   * current permissions before calling this helper, including when the intent already has a receipt.
   * Never take the scope from untrusted request data.
   */
  scope: string;
  mutations: MutationEnvelope[];
  /** Atomic units retain their entire ordered membership and write-unit identity across retries. */
  atomic?: boolean;
  writeUnit?: string;
  /**
   * Optional current-permission check for submitted intents that already have a receipt. Called
   * before returning their outcomes, disclosing an intent mismatch, or applying unseen siblings.
   * Throw to abort the transaction when replay access has been withdrawn.
   */
  authorizeReplay?: (mutations: readonly MutationEnvelope[]) => Promise<void>;
}

export class MutationReceiptMismatchError extends Error {
  readonly mutationId: string;

  constructor(mutationId: string, message = "was reused with different content or atomic unit membership") {
    super(`Mutation ${mutationId} ${message}`);
    this.name = "MutationReceiptMismatchError";
    this.mutationId = mutationId;
  }
}

interface ReceiptRow {
  mutationId: string;
  intentHash: string;
  acknowledgement: unknown;
}

function readReceiptRows(result: unknown): ReceiptRow[] {
  let rows: unknown = result;
  if (typeof result === "object" && result !== null && "rows" in result) rows = result.rows;
  if (!Array.isArray(rows)) {
    throw new Error("Mutation receipt lookup returned an unsupported query result");
  }
  return rows.map((row: unknown) => {
    if (
      typeof row !== "object" ||
      row === null ||
      !("mutationId" in row) ||
      typeof row.mutationId !== "string" ||
      !("intentHash" in row) ||
      typeof row.intentHash !== "string" ||
      !("acknowledgement" in row)
    ) {
      throw new Error("Mutation receipt lookup returned a malformed receipt row");
    }
    return { mutationId: row.mutationId, intentHash: row.intentHash, acknowledgement: row.acknowledgement };
  });
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
    const object = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, object[key]]),
    );
  });
}

async function hashIntent(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function semanticMutation(mutation: MutationEnvelope) {
  // The existing client regenerates clientTimestampUs on dispatch. That transport timestamp is
  // excluded, while payload observation times and the base version remain part of the original intent.
  return {
    mutationId: mutation.mutationId,
    mutationSeq: mutation.mutationSeq,
    tableName: mutation.tableName,
    kind: mutation.kind,
    entityKey: mutation.entityKey,
    payload: mutation.payload,
    ...(mutation.baseServerVersion !== undefined ? { baseServerVersion: mutation.baseServerVersion } : {}),
  };
}

/**
 * Run inside the SAME database transaction as the domain write and all database side effects. The
 * caller owns BEGIN/COMMIT/ROLLBACK and must let errors roll that transaction back. The callback's
 * second argument is this same transaction and must execute all database effects. External effects
 * belong in a transactional outbox. Pass the live handle supplied by db.transaction().
 *
 * Acquire overlapping mutation locks in a stable order, then return retained outcomes and apply only
 * unseen intents. Acknowledgements are retained with their original server versions, even if a row
 * has subsequently changed or disappeared. Transient failures are never recorded. A callback throw
 * rolls back its effects and receipts together, allowing a later delivery to try again.
 */
export async function applyMutationsWithReceipts(
  tx: MutationReceiptTransaction,
  options: MutationReceiptOptions,
  apply: (pending: MutationEnvelope[], tx: MutationReceiptTransaction) => Promise<MutationAck[]>,
): Promise<MutationAck[]> {
  if (typeof tx.rollback !== "function") {
    throw new Error("Mutation receipts require a live transaction from db.transaction()");
  }
  if (!options.scope.trim()) throw new Error("Mutation receipts require an authenticated scope");
  if (options.mutations.length === 0) throw new Error("Mutation receipts require at least one mutation");

  const mutationIds = options.mutations.map((mutation) => mutation.mutationId);
  const nonCanonicalId = mutationIds.find((id) => id !== id.toLowerCase());
  if (nonCanonicalId) {
    throw new MutationReceiptMismatchError(nonCanonicalId, "must use a lowercase UUID for receipt identity");
  }
  const uniqueIds = new Set(mutationIds);
  if (uniqueIds.size !== mutationIds.length) {
    const duplicate = mutationIds.find((id, index) => mutationIds.indexOf(id) !== index)!;
    throw new MutationReceiptMismatchError(duplicate);
  }

  const scopeHash = await hashIntent(options.scope);
  const semantics = options.mutations.map(semanticMutation);
  const unitHash = options.atomic
    ? await hashIntent({ version: 1, atomic: true, writeUnit: options.writeUnit ?? null, mutations: semantics })
    : null;
  const intentHashes = await Promise.all(semantics.map((mutation) => hashIntent({ version: 1, unitHash, mutation })));
  const hashById = new Map(mutationIds.map((id, index) => [id, intentHashes[index]!]));

  // Advisory locks are transaction-scoped and work before a receipt exists. OFFSET 0 preserves the
  // ordered subquery boundary so the volatile lock function consumes IDs in a deterministic order.
  // One statement acquires the batch's locks without a separate database round trip per mutation.
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${scopeHash} || '/' || locks.id, 0))
    FROM (
      SELECT value AS id FROM jsonb_array_elements_text(${JSON.stringify(mutationIds)}::text::jsonb)
      ORDER BY value COLLATE "C" OFFSET 0
    ) AS locks
  `);

  // TransactionClient intentionally exposes only execute. Typed SQL interpolation preserves the real
  // schema objects and bound values for callers using that existing public transaction adapter.
  const result = await tx.execute(sql`
    SELECT ${mutationReceiptsTable.mutationId} AS "mutationId",
      ${mutationReceiptsTable.intentHash} AS "intentHash",
      ${mutationReceiptsTable.acknowledgement} AS "acknowledgement"
    FROM ${mutationReceiptsTable}
    WHERE ${mutationReceiptsTable.scopeHash} = ${scopeHash}
      AND ${mutationReceiptsTable.mutationId} IN (${sql.join(
        mutationIds.map((id) => sql`${id}`),
        sql`, `,
      )})
  `);
  const receipts = readReceiptRows(result);
  if (receipts.length > 0 && options.authorizeReplay) {
    const retainedIds = new Set(receipts.map((receipt) => receipt.mutationId));
    await options.authorizeReplay(options.mutations.filter((mutation) => retainedIds.has(mutation.mutationId)));
  }
  const acknowledgements = new Map<string, MutationAck>();
  for (const receipt of receipts) {
    if (receipt.intentHash !== hashById.get(receipt.mutationId)) {
      throw new MutationReceiptMismatchError(receipt.mutationId);
    }
    acknowledgements.set(receipt.mutationId, mutationAckSchema.parse(receipt.acknowledgement));
  }

  const pending = options.mutations.filter((mutation) => !acknowledgements.has(mutation.mutationId));
  if (options.atomic && pending.length > 0 && receipts.length > 0) {
    throw new MutationReceiptMismatchError(pending[0]!.mutationId);
  }
  if (pending.length === 0) return mutationIds.map((id) => acknowledgements.get(id)!);

  const applied = await apply(pending, tx);
  const pendingById = new Map(pending.map((mutation) => [mutation.mutationId, mutation]));
  const appliedById = new Map<string, MutationAck>();
  for (const acknowledgement of applied) {
    const ack = mutationAckSchema.parse(acknowledgement);
    const mutation = pendingById.get(ack.mutationId);
    if (
      !mutation ||
      appliedById.has(ack.mutationId) ||
      ack.status === "failed" ||
      ack.tableName !== mutation.tableName ||
      ack.mutationSeq !== mutation.mutationSeq ||
      canonicalJson(ack.entityKey) !== canonicalJson(mutation.entityKey)
    ) {
      throw new Error("Mutation receipt callback returned an invalid or transient acknowledgement");
    }
    appliedById.set(ack.mutationId, ack);
  }
  if (appliedById.size !== pending.length) {
    throw new Error("Mutation receipt callback must acknowledge every pending mutation exactly once");
  }

  const values = pending.map(
    (mutation) => sql`(
    ${scopeHash}, ${mutation.mutationId}, ${hashById.get(mutation.mutationId)!},
    ${JSON.stringify(appliedById.get(mutation.mutationId)!)}::text::jsonb
  )`,
  );
  await tx.execute(sql`
    INSERT INTO ${mutationReceiptsTable} (
      ${sql.identifier(mutationReceiptsTable.scopeHash.name)},
      ${sql.identifier(mutationReceiptsTable.mutationId.name)},
      ${sql.identifier(mutationReceiptsTable.intentHash.name)},
      ${sql.identifier(mutationReceiptsTable.acknowledgement.name)}
    ) VALUES ${sql.join(values, sql`, `)}
  `);
  for (const [id, acknowledgement] of appliedById) acknowledgements.set(id, acknowledgement);
  return mutationIds.map((id) => acknowledgements.get(id)!);
}
