import { z } from "zod";
import type { TeamCapability, TeamPermissions, TeamRole } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { id, TeamError } from "./teamAdmin.js";

const all = ["tasks", "plans", "records", "memory", "messages", "sources"] as const;
const denied = z.array(z.enum(all)).max(all.length).refine(keys => new Set(keys).size === keys.length);
const stored = z.strictObject({ denied });
export const ownPermissions = z.strictObject({ project: id });
export const permissionQuery = ownPermissions.extend({ member: id });
const revision = permissionQuery.extend({
  expectedRevision: z.int().nonnegative(), expectedRole: z.enum(["reader", "editor"]).optional(),
  expectedGrant: z.int().nonnegative().optional(),
});
export const permissionChange = z.discriminatedUnion("action", [
  revision.extend({ action: z.literal("update"), denied }),
  revision.extend({ action: z.literal("reset") }),
]);

export function forRole(role: TeamRole): readonly TeamCapability[] {
  return role === "editor" ? all : ["sources"];
}

// Stored restrictions survive grant changes. Never let a role change silently re-enable a denied action.
export function permissionView(repos: TeamRepositories, project: string, member: string, role: TeamRole): TeamPermissions {
  const [row] = repos.library(project, "permissions", { key: member });
  const blocked = row ? stored.parse(JSON.parse(row.content)).denied : [];
  const effective = forRole(role).filter(item => !blocked.includes(item) && !(item === "plans" && blocked.includes("tasks")));
  return { project, member, role, revision: row?.revision ?? 0, denied: blocked, effective };
}

// Must run inside the same storage snapshot/transaction as the protected operation.
function access(repos: TeamRepositories, project: string, member: string, capability: TeamCapability) {
  const role = repos.activeRole(project, member);
  if (!role || !forRole(role).includes(capability)) return;
  const view = permissionView(repos, project, member, role);
  return view.effective.includes(capability) ? view : undefined;
}

export function permitted(repos: TeamRepositories, project: string, member: string, capability: TeamCapability) {
  return !!access(repos, project, member, capability);
}

export function requirePermission(repos: TeamRepositories, project: string, member: string, capability: TeamCapability) {
  const view = access(repos, project, member, capability);
  if (!view) throw new TeamError("forbidden");
  return view;
}
