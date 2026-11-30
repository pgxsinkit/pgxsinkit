import { describe, expect, it } from "bun:test";

import { boolean, pgSchema, text, uuid } from "drizzle-orm/pg-core";

import {
  defineReadProjection,
  defineSyncRegistry,
  defineSyncTable,
  DENY_ALL_PREDICATE,
  p,
  readShapeTier,
} from "@pgxsinkit/contracts";
import { compileShapeRequest, createCircuitsEngineClient } from "@pgxsinkit/server";

// The control plane's shape-creation path (ADR-0055): a declared shape plus its tier's inputs
// compile to the engine's `POST /shapes` body. What is pinned here is the part that has to be right
// for the two tiers to mean what the ADR says they mean — that a shared shape's predicate is
// GENERATED from scope values (so two subscribers in one scope produce identical bytes and Circuits
// can collapse them), and that a private shape's subject never leaks into a shape declared shared.

const offering = defineSyncTable({
  tableName: "offering_content",
  makeColumns: () => ({
    id: uuid("id").primaryKey(),
    offeringId: uuid("offering_id").notNull(),
    groupId: uuid("group_id"),
    published: boolean("published").notNull(),
    body: text("body").notNull(),
  }),
  primaryKey: ["id"],
  mode: "readonly",
  shape: {
    scope: (c) => [c.offeringId, c.groupId],
    where: (c) => p.eq(c.published, true),
  },
});

const notes = defineSyncTable({
  tableName: "notes",
  makeColumns: () => ({
    id: uuid("id").primaryKey(),
    ownerId: uuid("owner_id").notNull(),
    body: text("body").notNull(),
  }),
  primaryKey: ["id"],
  mode: "readonly",
  shape: {
    rowFilter: (c) => ({
      customPredicate: (claims) => (typeof claims.sub === "string" ? p.eq(c.ownerId, claims.sub) : DENY_ALL_PREDICATE),
    }),
  },
});

const registry = defineSyncRegistry({ tables: { offering, notes } });

describe("shared tier", () => {
  it("generates an AND of scope equalities, conjoined with the static where", () => {
    const compiled = compileShapeRequest(registry, {
      shapeKey: "offering_content",
      claims: null,
      scope: ["off-1", "grp-1"],
    });

    expect(compiled).toEqual({
      outcome: "create",
      tier: "shared",
      request: {
        table: "offering_content",
        where: {
          and: [
            {
              and: [
                { col: "offering_id", op: "eq", value: "off-1" },
                { col: "group_id", op: "eq", value: "grp-1" },
              ],
            },
            { col: "published", op: "eq", value: true },
          ],
        },
      },
    });
  });

  // A null scope value is a scope like any other — the offering-wide `(O, null)` family. `= NULL` is
  // UNKNOWN for every row, so getting this wrong yields a shape that silently matches nothing rather
  // than one that errors.
  it("compiles a null scope value to IS NULL, not to equality", () => {
    const compiled = compileShapeRequest(registry, {
      shapeKey: "offering_content",
      claims: null,
      scope: ["off-1", null],
    });

    expect(compiled.outcome).toBe("create");
    const where = compiled.outcome === "create" ? compiled.request.where : undefined;
    expect(where).toEqual({
      and: [
        {
          and: [
            { col: "offering_id", op: "eq", value: "off-1" },
            { col: "group_id", isNull: true },
          ],
        },
        { col: "published", op: "eq", value: true },
      ],
    });
  });

  // Padding a short tuple would silently widen the shape to every group of the offering.
  it("refuses a scope tuple of the wrong arity", () => {
    const compiled = compileShapeRequest(registry, {
      shapeKey: "offering_content",
      claims: null,
      scope: ["off-1"],
    });
    expect(compiled.outcome).toBe("deny");
  });

  it("ignores claims entirely, so one scope yields one request for every subject", () => {
    const forA = compileShapeRequest(registry, {
      shapeKey: "offering_content",
      claims: { sub: "person-a" },
      scope: ["off-1", "grp-1"],
    });
    const forB = compileShapeRequest(registry, {
      shapeKey: "offering_content",
      claims: { sub: "person-b" },
      scope: ["off-1", "grp-1"],
    });
    expect(forA).toEqual(forB);
  });
});

describe("private tier", () => {
  it("fuses the subject into the predicate", () => {
    const compiled = compileShapeRequest(registry, {
      shapeKey: "notes",
      claims: { sub: "person-a" },
    });

    expect(compiled).toEqual({
      outcome: "create",
      tier: "private",
      request: { table: "notes", where: { col: "owner_id", op: "eq", value: "person-a" } },
    });
  });

  // A denied caller gets no handle and no shape — not an empty one that would then need retention.
  it("denies rather than creating an empty shape", () => {
    const compiled = compileShapeRequest(registry, { shapeKey: "notes", claims: null });
    expect(compiled.outcome).toBe("deny");
  });
});

it("fails closed on a shapeKey nothing declares", () => {
  const compiled = compileShapeRequest(registry, { shapeKey: "notes_admin", claims: { sub: "a" } });
  expect(compiled.outcome).toBe("deny");
});

it("compiles both a schema-bound shape and its read projection against the qualified physical table", () => {
  const docs = defineSyncTable({
    schema: pgSchema("app"),
    tableName: "documents",
    makeColumns: () => ({ id: uuid("id").primaryKey(), body: text("body").notNull() }),
    mode: "readonly",
  });
  const unbound = defineSyncRegistry({ docs });
  const claims = { sub: "reader" };
  expect(compileShapeRequest(unbound, { shapeKey: "documents", claims })).toEqual({
    outcome: "create",
    tier: "private",
    request: { table: "app.documents" },
  });

  const projection = defineReadProjection(docs, { as: "document_ids", columns: ["id"] });
  const bound = defineSyncRegistry({ schema: "app", tables: { docs, projection } });
  expect(compileShapeRequest(bound, { shapeKey: "app.documents", claims })).toEqual({
    outcome: "create",
    tier: "private",
    request: { table: "app.documents" },
  });
  expect(compileShapeRequest(bound, { shapeKey: "app.document_ids", claims })).toEqual({
    outcome: "create",
    tier: "private",
    request: { table: "app.documents", columns: ["id"] },
  });
});

it("keeps the legacy request spelling for a public-qualified table", () => {
  const publicNotes = defineSyncTable({
    tableName: "public_notes",
    makeColumns: () => ({ id: uuid("id").primaryKey() }),
    mode: "readonly",
    shape: { tableName: "public.public_notes" },
  });
  const registry = defineSyncRegistry({ publicNotes });
  expect(compileShapeRequest(registry, { shapeKey: "public.public_notes", claims: { sub: "reader" } })).toEqual({
    outcome: "create",
    tier: "private",
    request: { table: "public_notes" },
  });
});

it("accepts an explicit shape table prefix matching the registry schema", () => {
  const documents = defineSyncTable({
    schema: pgSchema("app"),
    tableName: "documents",
    makeColumns: () => ({ id: uuid("id").primaryKey() }),
    mode: "readonly",
    shape: { tableName: "app.documents" },
  });
  const registry = defineSyncRegistry({ schema: "app", tables: { documents } });
  expect(compileShapeRequest(registry, { shapeKey: "app.documents", claims: { sub: "reader" } })).toEqual({
    outcome: "create",
    tier: "private",
    request: { table: "app.documents" },
  });
});

it("rejects an explicit shape table prefix conflicting with the registry schema", () => {
  const documents = defineSyncTable({
    schema: pgSchema("app"),
    tableName: "documents",
    makeColumns: () => ({ id: uuid("id").primaryKey() }),
    mode: "readonly",
    shape: { tableName: "other.documents" },
  });
  expect(() => defineSyncRegistry({ schema: "app", tables: { documents } })).toThrow(
    /Registry schema app does not match shape table other.documents/,
  );
});

it("passes an explicitly qualified physical table override through to Circuits", () => {
  const projection = {
    ...notes,
    shape: { ...notes.shape!, shapeKey: "qualified_notes", physicalTable: "app.notes" },
  };
  expect(compileShapeRequest({ projection }, { shapeKey: "qualified_notes", claims: { sub: "reader" } })).toEqual({
    outcome: "create",
    tier: "private",
    request: { table: "app.notes", where: { col: "owner_id", op: "eq", value: "reader" } },
  });
});

it("rejects a literal dot in a table identifier instead of reading the other schema", () => {
  const entry = defineSyncTable({
    tableName: "app.documents",
    makeColumns: () => ({ id: uuid("id").primaryKey() }),
    mode: "readonly",
  });
  expect(() => compileShapeRequest({ entry }, { shapeKey: "app.documents", claims: { sub: "reader" } })).toThrow(
    /dot in a Postgres schema or table identifier/,
  );
});

// Both-declared is contradictory by construction: a rowFilter makes the bytes subject-dependent,
// which is exactly what a scope-keyed shared stream cannot carry.
it("refuses a shape declaring both scope and rowFilter", () => {
  expect(() =>
    readShapeTier({
      tableName: "t",
      shapeKey: "t",
      scope: ["offering_id"],
      rowFilter: { customPredicate: () => null },
    }),
  ).toThrow(/both scope and rowFilter/);
});

it("posts the compiled body to the engine and returns its handle", async () => {
  let seen: { url: string; body: unknown } | undefined;
  const client = createCircuitsEngineClient({
    baseUrl: "http://engine:4000/",
    fetch: (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(init.body as string) };
      return new Response(
        JSON.stringify({
          shapeId: "s1",
          table: "offering_content",
          streamPath: "shape/s1",
          streamUrl: "http://ds:8080/v1/stream/shape/s1",
          // Every create is recorded under a named, leased subscription (fork ADR-0008), and the
          // client refuses an answer that omits either — see the create-validation test below.
          subscription: "claim-1",
          leaseSeconds: 1800,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch,
  });

  const handle = await client.createShape({ table: "offering_content", subscription: "claim-1" });

  expect(seen?.url).toBe("http://engine:4000/shapes");
  // The subscription id travels in the BODY, beside the definition: it names the claim this create
  // takes, and repeating the same pair is a renewal rather than a second join.
  expect(seen?.body).toEqual({ table: "offering_content", subscription: "claim-1" });
  expect(handle.streamPath).toBe("shape/s1");
  expect(handle.subscription).toBe("claim-1");
  expect(handle.leaseSeconds).toBe(1800);
});

// A release names the claim it is giving back, in the query string, url-encoded — that is what makes
// it idempotent, and what keeps two joins on one deduplicated shape distinguishable. There is no
// anonymous `DELETE /shapes/{id}` left in this client: the engine still accepts one, but it carries
// no claim identity and is not retry-safe.
it("releases by claim, encoding both the shape id and the subscription", async () => {
  let seen: { url: string; method: string | undefined } | undefined;
  const client = createCircuitsEngineClient({
    baseUrl: "http://engine:4000",
    fetch: (async (url: string, init: RequestInit) => {
      seen = { url, method: init.method };
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch,
  });

  await client.releaseShape("shape/s 1", "claim/one");

  expect(seen?.method).toBe("DELETE");
  expect(seen?.url).toBe("http://engine:4000/shapes/shape%2Fs%201?subscription=claim%2Fone");
});

// The barrier is readable only WHOLE (ADR-0056 decision 3). An engine that omits `flipFailures`
// cannot say whether membership effects were lost, and defaulting the missing term to zero would
// turn "cannot report a loss" into "reports none" — a gate term with nothing behind it. So the
// answer is rejected outright, naming the field and the fact that this is the wrong engine.
it("refuses a replication state missing a barrier term", async () => {
  const client = createCircuitsEngineClient({
    baseUrl: "http://engine:4000",
    fetch: (async () =>
      new Response(JSON.stringify({ lsn: "0/0", pendingFlips: 0 }), {
        status: 200,
      })) as unknown as typeof fetch,
  });

  // oxlint-disable-next-line typescript/await-thenable -- .rejects returns a real promise typed as void
  await expect(client.replicationState()).rejects.toThrow(/flipFailures/);
});

// ── localPrimaryKey narrowing (the ADR-0014 replacement check) ────────────────────────────────
// A `clientProjection.localPrimaryKey` narrower than the server key collapses every server row that
// differs only in a dropped column onto one local row. That is the ONE primary-key collision that is
// not machinery — it is a registry design error — and it used to surface only indirectly, as a plain
// INSERT failing. The wire has no plain INSERT any more, so the narrowing is checked where it can
// actually be decided: against the predicate this caller's subscription compiles to.
const cards = defineSyncTable({
  tableName: "card",
  makeColumns: () => ({
    ownerId: uuid("owner_id").notNull(),
    cardId: uuid("card_id").notNull(),
    grade: text("grade").notNull(),
  }),
  primaryKey: ["owner_id", "card_id"],
  mode: "readonly",
  clientProjection: { localPrimaryKey: { columns: ["card_id"] } },
  shape: {
    rowFilter: (c) => ({
      customPredicate: (claims) => (typeof claims.sub === "string" ? p.eq(c.ownerId, claims.sub) : DENY_ALL_PREDICATE),
    }),
  },
});

const looseCards = defineSyncTable({
  tableName: "loose_card",
  makeColumns: () => ({
    ownerId: uuid("owner_id").notNull(),
    cardId: uuid("card_id").notNull(),
    grade: text("grade").notNull(),
  }),
  primaryKey: ["owner_id", "card_id"],
  mode: "readonly",
  clientProjection: { localPrimaryKey: { columns: ["card_id"] } },
  shape: {
    // A membership subquery, not an equality: this caller may own rows under MANY owner_ids, so two
    // server rows sharing a card_id can both be in the shape.
    rowFilter: (c) => ({
      customPredicate: (claims) =>
        typeof claims.sub === "string"
          ? p.in(c.ownerId, p.subquery(cards.table.ownerId, p.eq(cards.table.cardId, claims.sub)))
          : DENY_ALL_PREDICATE,
    }),
  },
});

const narrowingRegistry = defineSyncRegistry({ tables: { cards, looseCards } });

describe("localPrimaryKey narrowing", () => {
  it("compiles when the predicate pins every dropped primary-key column to one value", () => {
    const compiled = compileShapeRequest(narrowingRegistry, {
      shapeKey: "card",
      claims: { sub: "11111111-1111-1111-1111-111111111111" },
    });

    expect(compiled.outcome).toBe("create");
  });

  it("denies when a dropped column is only constrained by a subquery, which admits many values", () => {
    const compiled = compileShapeRequest(narrowingRegistry, {
      shapeKey: "loose_card",
      claims: { sub: "11111111-1111-1111-1111-111111111111" },
    });

    expect(compiled).toEqual({
      outcome: "deny",
      reason: expect.stringContaining("does not pin"),
    });
    expect(compiled.outcome === "deny" && compiled.reason).toContain("owner_id");
  });
});
