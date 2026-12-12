import { eq } from "drizzle-orm";

import { channelTable, issueTable, messageTable, teamMemberTable } from "@pgxsinkit/board-schema";
import type { MutationAuthorizer } from "@pgxsinkit/server";

/** Match the board's current team/channel access before disclosing retained write outcomes. */
export const authorizeBoardMutations: MutationAuthorizer = async ({ claims, mutations, tx }) => {
  if (!claims.sub || claims["role"] !== "authenticated") return null;
  const admin = claims.app_metadata?.roles?.includes("admin") ?? false;
  const memberships = admin
    ? []
    : await tx
        .select({ teamId: teamMemberTable.teamId })
        .from(teamMemberTable)
        .where(eq(teamMemberTable.userId, claims.sub));
  const teamIds = new Set(memberships.map((membership) => membership.teamId));
  for (const mutation of mutations) {
    if (!["team", "team_member", "issue", "message"].includes(mutation.tableName)) return null;
    if (admin) continue;
    const id = mutation.entityKey["id"];
    if (!id) return null;
    const payload =
      typeof mutation.payload === "object" && mutation.payload !== null
        ? (mutation.payload as Record<string, unknown>)
        : {};
    if (mutation.tableName === "issue") {
      const [row] = await tx
        .select({ teamId: issueTable.teamId })
        .from(issueTable)
        .where(eq(issueTable.id, id))
        .limit(1);
      const teamId = payload["teamId"] ?? payload["team_id"] ?? row?.teamId;
      if (typeof teamId !== "string" || !teamIds.has(teamId)) return null;
      continue;
    }
    if (mutation.tableName !== "message") return null;
    const [row] = await tx
      .select({ channelId: messageTable.channelId, authorId: messageTable.authorId })
      .from(messageTable)
      .where(eq(messageTable.id, id))
      .limit(1);
    if (mutation.kind !== "create" && row?.authorId !== claims.sub) return null;
    const channelId = payload["channelId"] ?? payload["channel_id"] ?? row?.channelId;
    if (typeof channelId !== "string") return null;
    const [channel] = await tx
      .select({ kind: channelTable.kind, teamId: channelTable.teamId })
      .from(channelTable)
      .where(eq(channelTable.id, channelId))
      .limit(1);
    if (!channel || (channel.kind !== "global" && (!channel.teamId || !teamIds.has(channel.teamId)))) return null;
  }
  // A removed shared row whose request omits its container requires an administrator to recover
  // the original acknowledgement, because a member's current permission cannot then be established.
  return "board";
};
