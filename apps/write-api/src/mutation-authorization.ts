import { and, eq } from "drizzle-orm";

import { authorsTable, todosTable, workItemsTable, workspaceMembersTable, workspacesTable } from "@pgxsinkit/schema";
import type { MutationAuthorizer } from "@pgxsinkit/server";

/** Recheck current ownership/membership before returning any actor-bound receipt. */
export const authorizeDemoMutations: MutationAuthorizer = async ({ claims, mutations, tx }) => {
  if (!claims.sub || claims["role"] !== "authenticated") return null;
  const admin = claims.app_metadata?.roles?.includes("admin") ?? false;
  for (const mutation of mutations) {
    const id = mutation.entityKey["id"];
    if (!id) return null;
    if (mutation.tableName === "authors" || mutation.tableName === "todos") {
      const table = mutation.tableName === "authors" ? authorsTable : todosTable;
      const [row] = await tx.select({ ownerId: table.ownerId }).from(table).where(eq(table.id, id)).limit(1);
      if (row && row.ownerId !== claims.sub && !admin) return null;
      // A removed user-owned row needs no current shared-container permission. The receipt is still
      // restricted to its original subject, while a new write passes through ownership RLS.
      continue;
    }
    if (mutation.tableName !== "work_items") return null;
    const [row] = await tx
      .select({ workspaceId: workItemsTable.workspaceId, ownerId: workItemsTable.ownerId })
      .from(workItemsTable)
      .where(eq(workItemsTable.id, id))
      .limit(1);
    const payload =
      typeof mutation.payload === "object" && mutation.payload !== null
        ? (mutation.payload as Record<string, unknown>)
        : {};
    const workspaceId = payload["workspaceId"] ?? payload["workspace_id"] ?? row?.workspaceId;
    // Shared-row deletion can remove the only container reference. Recovery requires a retained
    // request carrying that container and current membership.
    if (typeof workspaceId !== "string") return null;
    const [member] = await tx
      .select({ role: workspaceMembersTable.role, muted: workspaceMembersTable.muted, locked: workspacesTable.locked })
      .from(workspaceMembersTable)
      .innerJoin(workspacesTable, eq(workspacesTable.id, workspaceMembersTable.workspaceId))
      .where(and(eq(workspaceMembersTable.workspaceId, workspaceId), eq(workspaceMembersTable.memberId, claims.sub)))
      .limit(1);
    if (!member) return null;
    const manager = member.role === "manager";
    if (mutation.kind !== "delete" && (member.muted || (member.locked && !manager))) return null;
    if (mutation.kind !== "create" && row?.ownerId !== claims.sub && !manager) return null;
  }
  return "demo";
};
