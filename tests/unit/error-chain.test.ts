import { describe, expect, it } from "bun:test";

import { BuildMarkerUnreadableError, PgwasmClosedError, PgwasmFailedError } from "@pgxsinkit/pgwasm";
import {
  CorruptStoreError,
  DurabilityModeMismatchError,
  ExtentSizeMismatchError,
  RepackedBrokerStoreError,
  RepackedBrokerTransportError,
  StoreClosedError,
  StoreFailedError,
  StoreLimitError,
  StoreOwnedError,
  StoreRecreationRequiredError,
  UnexpectedStoreEntryError,
} from "@pgxsinkit/pgwasm/opfs";

import { describeErrorChain, isLocalDatabaseError } from "../../packages/client/src/error-chain";
import { CommittedStoreUnreachableError } from "../../packages/client/src/store-boot";
import { StoreMetaUnreadableError } from "../../packages/client/src/store-meta";

// Driver wrappers (drizzle's "Failed query: …") carry the REAL database error on `.cause` — the chain
// flattener is what keeps SQLSTATE/detail visible in `status.lastError` and the worker's sync-error
// broadcast instead of dying at the wrapper text.
describe("describeErrorChain", () => {
  it("flattens a drizzle-shaped wrapper down to the database error with code and detail", () => {
    const pgError = Object.assign(new Error('invalid input syntax for type json, Token "object" is invalid'), {
      code: "22P02",
      detail: "Expected JSON value, but found object.",
    });
    const wrapper = new Error("Failed query: UPDATE ...\nparams: [object Object]", { cause: pgError });

    expect(describeErrorChain(wrapper)).toBe(
      'Failed query: UPDATE ...\nparams: [object Object] ← caused by: invalid input syntax for type json, Token "object" is invalid [22P02] (Expected JSON value, but found object.)',
    );
  });

  it("handles plain errors, string causes, and bounds the depth", () => {
    expect(describeErrorChain(new Error("plain"))).toBe("plain");
    expect(describeErrorChain(new Error("outer", { cause: "inner string" }))).toBe("outer ← caused by: inner string");
    let deep: Error = new Error("level-0");
    for (let i = 1; i < 10; i += 1) deep = new Error(`level-${i}`, { cause: deep });
    expect(describeErrorChain(deep).split("← caused by:").length).toBe(5);
  });
});

describe("isLocalDatabaseError", () => {
  it("recognizes typed storage failures through driver wrappers and leaves arbitrary failures unclassified", () => {
    expect(isLocalDatabaseError(new Error("wrapper", { cause: new PgwasmFailedError("store failed") }))).toBe(true);
    expect(isLocalDatabaseError(new BuildMarkerUnreadableError("bad marker", "invalid JSON"))).toBe(true);
    expect(isLocalDatabaseError(new Error("fetch failed"))).toBe(false);
    expect(isLocalDatabaseError(new Error("database failed"))).toBe(false);
  });

  it("recognizes confirmed OPFS store failures and inaccessible local metadata", () => {
    const failures = [
      new CorruptStoreError("integrity check failed"),
      new StoreFailedError(new Error("storage write failed")),
      new StoreLimitError("capacity exhausted"),
      new StoreRecreationRequiredError("unsupported store version"),
      new ExtentSizeMismatchError(4096, 8192),
      new StoreOwnedError(),
      new UnexpectedStoreEntryError("orphan-entry"),
      new DurabilityModeMismatchError(),
      new RepackedBrokerStoreError("store failed"),
      new StoreMetaUnreadableError("test-store"),
      new CommittedStoreUnreachableError("test-store"),
    ];
    for (const failure of failures)
      expect(isLocalDatabaseError(new Error("boot failed", { cause: failure }))).toBe(true);
  });

  it("leaves normal teardown and broker transport failures unclassified", () => {
    expect(isLocalDatabaseError(new StoreClosedError())).toBe(false);
    expect(isLocalDatabaseError(new PgwasmClosedError("closed"))).toBe(false);
    expect(isLocalDatabaseError(new RepackedBrokerTransportError("detached", "worker closed"))).toBe(false);
  });
});
