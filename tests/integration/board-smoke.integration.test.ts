// Board demo smoke — the ONE lane that drives the demo's real deployment topology end-to-end:
// GoTrue (password login) → Envoy → the three Deno edge functions (board-write, plus the native read
// path's board-sync control plane and board-stream edge) → the Circuits engine and durable-streams,
// with RLS + the registry read filter governing every row. The toolkit integration suites
// (tests/integration/*.integration.test.ts) exercise the client/server primitives in-process against
// the minimal postgres + engine + durable-streams harness with synthetic claims; none of them exercises
// GoTrue, the gateway, or the bundled edge functions. This does, so a wiring break in the demo's deployment
// path (auth, routing, the control plane's claim-driven `customPredicate`, the apply's RLS actor switch)
// fails here.
//
// Run via `bun run test:integration:board` (scripts/run-board-smoke.ts brings the board stack up,
// seeds it, runs this, and tears it down). The deterministic seed (scripts/seed-board.ts) is the
// contract: Alice is a member of Platform + Growth (never Design); Admin holds the workspace-wide role.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { asc, eq, sql } from "drizzle-orm";
import { decodeJwt } from "jose";

import { boardSyncRegistry, issueTable, teamTable } from "@pgxsinkit/board-schema";
import { readShapeStream, STREAM_START } from "@pgxsinkit/client";
import { mutationReceiptsTable } from "@pgxsinkit/server";
import { createServerDb } from "@pgxsinkit/test-utils";

const GATEWAY_URL = process.env["BOARD_GATEWAY_URL"] ?? "http://localhost:54331";
const SEED_PASSWORD = process.env["BOARD_SEED_PASSWORD"] ?? "board-demo-password";
// Demo defaults mirror infra/compose/board.env (throwaway local values, not secrets). The new opaque
// publishable key (board ADR-0007): the gateway validates it and leaves the session JWT in
// Authorization untouched, so it rides alongside the bearer on every request.
const PUBLISHABLE_KEY = process.env["BOARD_PUBLISHABLE_KEY"] ?? "sb_publishable_boarddemoLOCALxxxxxxxxx_demo0000";
const DATABASE_URL =
  process.env["BOARD_DATABASE_URL"] ??
  "postgresql://postgres:your-super-secret-and-long-postgres-password@localhost:54322/postgres?sslmode=disable";

// Seeded team ids (scripts/seed-board.ts) — the unit of read/write isolation.
const PLATFORM = "00000000-0000-4000-8000-0000000000a1";
const GROWTH = "00000000-0000-4000-8000-0000000000a2";
const DESIGN = "00000000-0000-4000-8000-0000000000a3";

// Seeded channel ids (scripts/seed-board.ts). Alice is in Platform + Growth, so she syncs the global
// channel plus those two; the Design channel is admin-only.
const GLOBAL_CHANNEL = "00000000-0000-4000-8000-0000000000c0";
const PLATFORM_CHANNEL = "00000000-0000-4000-8000-0000000000c1";
const GROWTH_CHANNEL = "00000000-0000-4000-8000-0000000000c2";
const DESIGN_CHANNEL = "00000000-0000-4000-8000-0000000000c3";

// Direct database access for seeding/verification reads, over the board registry's own Drizzle
// tables — `updated_at_us` (bigint mode) maps to a JS BigInt, so version comparisons stay numeric.
const serverDb = createServerDb(boardSyncRegistry, DATABASE_URL);
const db = serverDb.db;

const issueColumns = { id: issueTable.id, status: issueTable.status, updatedAtUs: issueTable.updatedAtUs };
const teamColumns = { id: teamTable.id, name: teamTable.name, updatedAtUs: teamTable.updatedAtUs };

interface IssueRow {
  id: string;
  status: string;
  updatedAtUs: bigint;
}

async function login(email: string): Promise<string> {
  const response = await fetch(`${GATEWAY_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: SEED_PASSWORD }),
  });
  if (!response.ok) {
    throw new Error(`GoTrue login failed for ${email} (${response.status}): ${await response.text()}`);
  }
  const token = ((await response.json()) as { access_token?: string }).access_token;
  if (!token) throw new Error(`GoTrue returned no access_token for ${email}`);
  return token;
}

// The two read-path surfaces behind the gateway, composed exactly as the real client composes them
// (apps/board/src/config.ts): board-sync is the CONTROL PLANE and board-stream is the EDGE. They are
// separate origins by design (ADR-0055) — the edge's responses are the ones a CDN may share between
// subscribers, and the control plane's per-subject answers must not share a cache key with them.
const CONTROL_PLANE_URL = `${GATEWAY_URL}/functions/v1/board-sync`;
const STREAM_BASE_URL = `${GATEWAY_URL}/functions/v1/board-stream/v1/stream`;

/** The shapes this smoke reads. Their shapeKeys come from the registry — see {@link shapeKeyFor}. */
type BoardShapeName = "issue" | "team" | "message";

/**
 * The shapeKey a subscription names, read off the registry rather than restated here.
 *
 * `defineSyncTable` derives it from `tableName` when a shape does not declare one, and the control
 * plane resolves a request by matching that exact string (`resolveEntryByShapeKey`). Reading it back
 * off the same registry the server compiles from is what keeps the two spellings one spelling.
 */
function shapeKeyFor(table: BoardShapeName): string {
  const shapeKey = boardSyncRegistry[table].shape?.shapeKey;
  if (shapeKey == null) throw new Error(`board registry entry "${table}" declares no shape to subscribe to`);
  return shapeKey;
}

/** One stream the control plane granted: what to read, and where to read it from. */
interface GrantedSubscription {
  shapeKey: string;
  shapeId: string;
  /** The durable-streams path, appended to the edge's stream mount. */
  streamPath: string;
}

interface SubscribeResult {
  /** The STREAM token covering every grant — a capability the edge verifies, NOT a session JWT. */
  token?: string;
  expiresAt?: number;
  granted: GrantedSubscription[];
  denied: { shapeKey: string; reason: string }[];
}

// The gateway's `apikey` rides on every request, exactly as the real client sets it
// (`requestHeaders: { apikey }`, apps/board/src/board/board-sync.worker.ts). `readShapeStream` owns the
// Authorization header — it re-resolves the stream token per request — so a wrapped `fetch` is the seam
// for a static gateway header on the byte path.
const fetchWithApiKey = ((input: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("apikey", PUBLISHABLE_KEY);
  return fetch(input, { ...init, headers });
}) as typeof fetch;

/**
 * Ask the control plane for one shape, as a given identity.
 *
 * Spelled out here rather than routed through the client's `openSubscriptionSession`, for the same
 * reason `applyMutation` below POSTs raw JSON instead of driving the client's write path: this lane
 * exists to assert the DEPLOYED wire, so the request it sends is written where a wire change breaks it.
 */
async function subscribeToShape(shapeKey: string, token: string): Promise<SubscribeResult> {
  const url = `${CONTROL_PLANE_URL}/sync/v1/subscribe`;
  // `apikey` is for the gateway; the GoTrue session JWT is the identity. The control plane's claims come
  // from the latter, and every predicate and entitlement decision is made against them. Nothing
  // shape-shaped is on the wire — a shapeKey, and the server answers what this subject may read.
  const init: RequestInit = {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ subscriptions: [{ shapeKey }] }),
  };

  let response = await fetch(url, init);
  // Cold-start tolerance: the edge worker can return a transient 502/503/504 from the gateway while
  // board-sync's bundle is (re)importing (~6s; see the header note). That is a local-compose artifact
  // — a managed BaaS keeps functions warm — so retry the transient before failing the correctness smoke.
  // The byte path needs no equivalent: `readShapeStream` retries 5xx with its own backoff, which
  // covers board-stream's separate cold start.
  for (let attempt = 0; attempt < 20 && [502, 503, 504].includes(response.status); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    response = await fetch(url, init);
  }
  if (!response.ok) {
    throw new Error(`board-sync subscribe ${shapeKey} failed (${response.status}): ${await response.text()}`);
  }

  return (await response.json()) as SubscribeResult;
}

/**
 * Read one granted stream to the tail through the edge, folding its envelopes into the row set.
 *
 * `readShapeStream` is the REAL reader — the same transport the board client runs — so the offsets,
 * cursors and up-to-date signalling of the durable-streams protocol are not re-implemented here.
 */
async function foldStreamToTail(
  grant: GrantedSubscription,
  streamToken: string,
  rows: Map<string, Record<string, unknown>>,
): Promise<void> {
  const upToDate = Promise.withResolvers<void>();
  const subscription = await readShapeStream(
    {
      // `streamBaseUrl` + `streamPath`, composed exactly as `openSubscriptionSession` composes it.
      url: `${STREAM_BASE_URL}/${grant.streamPath.replace(/^\/+/, "")}`,
      offset: STREAM_START,
      // The STREAM token minted by subscribe, NOT the GoTrue JWT: the edge verifies a capability that
      // names these paths, and a session token means nothing to it.
      token: () => streamToken,
      // Read to the tail and stop — a smoke asserts what the subject holds now, not what arrives later.
      live: false,
      fetch: fetchWithApiKey,
    },
    (batch) => {
      // Two verbs on the wire (ADR-0058): `upsert` states the row's new value, `delete` is key-only.
      for (const envelope of batch.envelopes) {
        if (envelope.headers.operation === "delete") rows.delete(envelope.key);
        else if (envelope.value) rows.set(envelope.key, envelope.value);
      }
      if (batch.upToDate) upToDate.resolve();
    },
  );

  try {
    await upToDate.promise;
  } finally {
    subscription.close();
  }
}

/**
 * Read a whole shape as a given identity, over the NATIVE read path (ADR-0055).
 *
 * Two hops, two functions, two credentials. `board-sync` is the CONTROL PLANE: it answers questions
 * ABOUT streams — compiling the shape from the registry against this identity's claims, registering it
 * with the engine, and minting a stream token naming the paths granted — and never serves a byte.
 * `board-stream` is the EDGE: it verifies that token and proxies the durable-streams bytes, which is
 * what puts the control plane out of the read path once a subscription exists.
 *
 * Returns exactly the rows the control plane's claim-driven `customPredicate` let through for this token.
 */
async function fetchShapeRows(table: BoardShapeName, token: string): Promise<Record<string, unknown>[]> {
  const shapeKey = shapeKeyFor(table);
  const result = await subscribeToShape(shapeKey, token);

  // A denial is an AUTHORIZATION answer, and it is never one this lane expects: every shape it reads is
  // private-tier and every identity it uses is seeded. Fail with the reason rather than assert over the
  // empty row set a swallowed denial would leave behind — which would pass most of these expectations.
  if (result.denied.length > 0) {
    const reasons = result.denied.map((entry) => `${entry.shapeKey}: ${entry.reason}`).join("; ");
    throw new Error(`board-sync denied ${shapeKey}: ${reasons}`);
  }
  if (result.granted.length === 0) {
    throw new Error(`board-sync granted no stream for ${shapeKey}`);
  }
  const streamToken = result.token;
  if (!streamToken) {
    throw new Error(`board-sync granted ${result.granted.length} stream(s) for ${shapeKey} but no stream token`);
  }

  // ONE row set across every grant: a shape fans out to one stream per scope the subject holds, and the
  // rows they hold are the union of those streams, keyed by the engine's own row key.
  const rows = new Map<string, Record<string, unknown>>();
  for (const grant of result.granted) {
    await foldStreamToTail(grant, streamToken, rows);
  }
  return [...rows.values()];
}

interface MutationAck {
  status: "acked" | "conflicted" | "failed" | "quarantined";
  serverUpdatedAtUs?: string | null;
  conflictReason?: string | null;
  httpStatus?: number;
}

interface MutationInput {
  tableName: string;
  entityKey: Record<string, unknown>;
  kind: "create" | "update" | "delete";
  payload?: Record<string, unknown>;
  baseServerVersion?: string | null;
}

// The Board authorizer can refuse a request before receipt lookup or database apply.
function postMutation(token: string, mutation: MutationInput, mutationId: string): Promise<Response> {
  return fetch(`${GATEWAY_URL}/functions/v1/board-write/api/mutations`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      mutations: [
        {
          tableName: mutation.tableName,
          entityKey: mutation.entityKey,
          mutationId,
          mutationSeq: 1,
          kind: mutation.kind,
          payload: mutation.payload ?? {},
          clientTimestampUs: String(BigInt(Date.now()) * 1000n),
          baseServerVersion: mutation.baseServerVersion ?? null,
        },
      ],
    }),
  });
}

async function expectForbidden(token: string, mutation: MutationInput): Promise<void> {
  const mutationId = crypto.randomUUID();
  const response = await postMutation(token, mutation, mutationId);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ message: "Current access does not permit these mutations." });
  const receipts = await db
    .select({ id: mutationReceiptsTable.mutationId })
    .from(mutationReceiptsTable)
    .where(eq(mutationReceiptsTable.mutationId, mutationId));
  expect(receipts).toHaveLength(0);
}

async function applyMutation(token: string, mutation: MutationInput): Promise<MutationAck> {
  const response = await postMutation(token, mutation, crypto.randomUUID());
  if (!response.ok) {
    throw new Error(`board-write failed (${response.status}): ${await response.text()}`);
  }
  return ((await response.json()) as { acks: MutationAck[] }).acks[0]!;
}

function changeIssueStatus(issue: IssueRow, next: string): MutationInput {
  return {
    tableName: "issue",
    entityKey: { id: issue.id },
    kind: "update",
    payload: { status: next },
    baseServerVersion: String(issue.updatedAtUs),
  };
}

const otherStatus = (status: string): "todo" | "done" => (status === "done" ? "todo" : "done");

describe("board demo smoke (real edge stack: GoTrue → Envoy → edge functions → engine + durable-streams)", () => {
  let aliceToken: string;
  let adminToken: string;

  beforeAll(async () => {
    aliceToken = await login("alice@board.local");
    adminToken = await login("admin@board.local");
  });

  afterAll(async () => {
    await serverDb.close();
  });

  it("issues GoTrue tokens for the seeded identities", () => {
    expect(aliceToken.length).toBeGreaterThan(0);
    expect(adminToken.length).toBeGreaterThan(0);
  });

  it("scopes a member's read to their own teams (board-sync customPredicate: Alice = Platform + Growth, not Design)", async () => {
    const teams = new Set((await fetchShapeRows("issue", aliceToken)).map((row) => row["team_id"]));
    expect(teams.has(PLATFORM)).toBe(true);
    expect(teams.has(GROWTH)).toBe(true);
    expect(teams.has(DESIGN)).toBe(false);
  });

  it("gives an admin every team's rows", async () => {
    const teams = new Set((await fetchShapeRows("issue", adminToken)).map((row) => row["team_id"]));
    expect(teams.has(PLATFORM)).toBe(true);
    expect(teams.has(GROWTH)).toBe(true);
    expect(teams.has(DESIGN)).toBe(true);
  });

  it("applies a governed write from a member and advances the server version", async () => {
    const [issue] = await db
      .select(issueColumns)
      .from(issueTable)
      .where(eq(issueTable.teamId, PLATFORM))
      .orderBy(asc(issueTable.id))
      .limit(1);
    expect(issue).toBeDefined();
    const next = otherStatus(issue!.status);

    const ack = await applyMutation(aliceToken, changeIssueStatus(issue!, next));
    expect(ack.status).toBe("acked");
    expect(BigInt(ack.serverUpdatedAtUs ?? "0")).toBeGreaterThan(issue!.updatedAtUs);

    const [after] = await db.select(issueColumns).from(issueTable).where(eq(issueTable.id, issue!.id));
    expect(after!.status).toBe(next);
    expect(after!.updatedAtUs).toBeGreaterThan(issue!.updatedAtUs);
  });

  it("refuses a cross-team write before apply without changing the issue or recording a receipt", async () => {
    const [issue] = await db
      .select(issueColumns)
      .from(issueTable)
      .where(eq(issueTable.teamId, DESIGN))
      .orderBy(asc(issueTable.id))
      .limit(1);
    expect(issue).toBeDefined();

    await expectForbidden(aliceToken, changeIssueStatus(issue!, otherStatus(issue!.status)));

    const [after] = await db.select(issueColumns).from(issueTable).where(eq(issueTable.id, issue!.id));
    expect(after!.status).toBe(issue!.status);
    expect(after!.updatedAtUs).toBe(issue!.updatedAtUs);
  });

  it("independently enforces cross-team isolation and admin-only team updates in Postgres", async () => {
    // Use the fixture's GoTrue claims directly to test the database policies behind the HTTP gate.
    await db.transaction(async (tx) => {
      // Session settings have no Drizzle builder. Both settings expire at the transaction boundary.
      await tx.execute(sql`select set_config('request.jwt.claims', ${JSON.stringify(decodeJwt(aliceToken))}, true)`);
      await tx.execute(sql`set local role authenticated`);
      const readable = await tx.select({ id: teamTable.id }).from(teamTable).where(eq(teamTable.id, GROWTH));
      expect(readable).toEqual([{ id: GROWTH }]);
      const issues = await tx
        .update(issueTable)
        .set({ status: "done" })
        .where(eq(issueTable.teamId, DESIGN))
        .returning({ id: issueTable.id });
      expect(issues).toHaveLength(0);
      const teams = await tx
        .update(teamTable)
        .set({ name: "Member Was Here" })
        .where(eq(teamTable.id, GROWTH))
        .returning({ id: teamTable.id });
      expect(teams).toHaveLength(0);
    });
  });

  // pgxsinkit ADR-0025 — per-client mode projection, proven at the write path. `team` is `readwrite` in
  // the authoritative registry but Admin-only by RLS (`team_update`). The Member client never even has a
  // `team` write handle (`boardMemberRegistry` projects `team` `asReadonly`), so this is the server-side
  // backstop: an Admin's rename lands and fans out; a Member's forged write cannot touch the data.
  describe("team rename (ADR-0025: Admin writes, Member is read-only)", () => {
    it("lets an Admin rename a Team — the write applies and the Server version advances", async () => {
      const [team] = await db.select(teamColumns).from(teamTable).where(eq(teamTable.id, PLATFORM));
      expect(team).toBeDefined();
      const renamed = `${team!.name} (renamed)`;

      const ack = await applyMutation(adminToken, {
        tableName: "team",
        entityKey: { id: PLATFORM },
        kind: "update",
        payload: { name: renamed },
        baseServerVersion: String(team!.updatedAtUs),
      });
      expect(ack.status).toBe("acked");
      expect(BigInt(ack.serverUpdatedAtUs ?? "0")).toBeGreaterThan(team!.updatedAtUs);

      const [after] = await db.select(teamColumns).from(teamTable).where(eq(teamTable.id, PLATFORM));
      expect(after!.name).toBe(renamed);
      expect(after!.updatedAtUs).toBeGreaterThan(team!.updatedAtUs);

      // The rename fans out on the read path: a Member of Platform syncs the Team with its new name.
      const platform = (await fetchShapeRows("team", aliceToken)).find((row) => row["id"] === PLATFORM);
      expect(platform?.["name"]).toBe(renamed);
    });

    it("refuses a member's attempt to rename a team they can read", async () => {
      const [before] = await db.select(teamColumns).from(teamTable).where(eq(teamTable.id, GROWTH));
      expect(before).toBeDefined();

      await expectForbidden(aliceToken, {
        tableName: "team",
        entityKey: { id: GROWTH },
        kind: "update",
        payload: { name: "Member Was Here" },
        baseServerVersion: String(before!.updatedAtUs),
      });

      const [after] = await db.select(teamColumns).from(teamTable).where(eq(teamTable.id, GROWTH));
      expect(after!.name).toBe(before!.name);
      expect(after!.updatedAtUs).toBe(before!.updatedAtUs);
    });
  });

  // pgxsinkit ADR-0025 read filter + ADR-0021 lazy/ephemeral chat. The `message` shape carries a Member
  // read window: a Member syncs only their visible channels AND the recent `CHAT_WINDOW_DAYS` of chat,
  // while the Admin syncs every channel and the full history. The seed spreads chat across ~30 days, so
  // older messages always fall outside the 21-day window and are visibly admin-only. (`message` is `lazy`
  // for both roles and the retention is per-client — `persistent` for the Admin, projected `ephemeral`
  // for the Member — but those are client-side subscription/retention hints, invisible to the control
  // plane: a subscribe is a subscribe, so it grants the shape on request all the same, which is what
  // this reads.)
  describe("member chat read window (ADR-0025 read filter)", () => {
    it("windows a Member to their channels and the recent history, giving the Admin everything", async () => {
      const aliceMsgs = await fetchShapeRows("message", aliceToken);
      const adminMsgs = await fetchShapeRows("message", adminToken);

      // Channel scope: Alice syncs her teams' channels + global; never the Design channel. The Admin
      // syncs every channel, Design included.
      const aliceChannels = new Set(aliceMsgs.map((row) => row["channel_id"]));
      expect(aliceChannels.has(GLOBAL_CHANNEL)).toBe(true);
      expect(aliceChannels.has(DESIGN_CHANNEL)).toBe(false);
      expect(new Set(adminMsgs.map((row) => row["channel_id"])).has(DESIGN_CHANNEL)).toBe(true);

      // Within the channels BOTH can see, the only differentiator is the time window — isolate them.
      const shared = new Set([GLOBAL_CHANNEL, PLATFORM_CHANNEL, GROWTH_CHANNEL]);
      const inShared = (rows: Record<string, unknown>[]) =>
        rows.filter((row) => shared.has(row["channel_id"] as string));
      const aliceShared = inShared(aliceMsgs);
      const aliceIds = new Set(aliceShared.map((row) => row["id"]));
      const adminOnly = inShared(adminMsgs).filter((row) => !aliceIds.has(row["id"]));

      // The Admin sees strictly more in those shared channels — the older messages the window holds back.
      expect(aliceShared.length).toBeGreaterThan(0);
      expect(adminOnly.length).toBeGreaterThan(0);

      // And it's a clean TIME cutoff, not a random difference: every message held back from the Member is
      // strictly older than every message the Member did receive.
      const createdAt = (row: Record<string, unknown>) => BigInt(row["created_at_us"] as string);
      const newestHeldBack = adminOnly.reduce((max, row) => (createdAt(row) > max ? createdAt(row) : max), 0n);
      const oldestDelivered = aliceShared.reduce(
        (min, row) => (createdAt(row) < min ? createdAt(row) : min),
        createdAt(aliceShared[0]!),
      );
      expect(newestHeldBack).toBeLessThan(oldestDelivered);
    });
  });
});
