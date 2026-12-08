import {
  BuildMarkerUnreadableError,
  DatabaseError,
  DataFormatMismatchError,
  PgwasmFailedError,
  StorageInUseError,
} from "@pgxsinkit/pgwasm";

import { CommittedStoreUnreachableError } from "./store-boot";
import { StoreMetaUnreadableError } from "./store-meta";

// Stable OPFS store error discriminants also survive the storage broker. Inspecting them keeps the OPFS
// factory lazy. STORE_CLOSED is ordinary teardown and deliberately has no failure classification.
const LOCAL_STORE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "CORRUPT_STORE",
  "STORE_FAILED",
  "STORE_LIMIT",
  "STORE_RECREATION_REQUIRED",
  "EXTENT_SIZE_MISMATCH",
  "STORE_OWNED",
  "UNEXPECTED_STORE_ENTRY",
  "DURABILITY_MODE_MISMATCH",
]);

/**
 * Flatten an error's `cause` chain into one message. Driver wrappers (drizzle's "Failed query: …")
 * carry the ACTUAL database error — SQLSTATE code, message, detail — on `.cause`, so surfacing only
 * `error.message` reports the query text while hiding why it failed (observed in production as a
 * degraded engine whose lastError ended at "params: [object Object]"). Every place that stringifies an
 * error into `status.lastError` or a bridge broadcast goes through this instead.
 */
export function describeErrorChain(error: unknown, maxDepth = 5): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < maxDepth && current != null; depth += 1) {
    const message =
      current instanceof Error ? current.message : typeof current === "string" ? current : JSON.stringify(current);
    const code = typeof current === "object" && "code" in current ? (current as { code?: unknown }).code : undefined;
    const detail =
      typeof current === "object" && "detail" in current ? (current as { detail?: unknown }).detail : undefined;
    const asText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));
    parts.push(
      [message, code != null ? `[${asText(code)}]` : undefined, detail != null ? `(${asText(detail)})` : undefined]
        .filter(Boolean)
        .join(" "),
    );
    current = current instanceof Error ? current.cause : undefined;
  }
  return parts.join(" ← caused by: ");
}
/** Classify only typed storage/database failures, including driver wrappers with a typed cause. */
export function isLocalDatabaseError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (
      current instanceof DatabaseError ||
      current instanceof PgwasmFailedError ||
      current instanceof BuildMarkerUnreadableError ||
      current instanceof DataFormatMismatchError ||
      current instanceof StorageInUseError ||
      current instanceof StoreMetaUnreadableError ||
      current instanceof CommittedStoreUnreachableError ||
      ("storeCode" in current &&
        typeof current.storeCode === "string" &&
        LOCAL_STORE_FAILURE_CODES.has(current.storeCode)) ||
      ("brokerCode" in current && current.brokerCode === "store")
    )
      return true;
    current = current.cause;
  }
  return false;
}
