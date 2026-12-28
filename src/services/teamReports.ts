import { z } from "zod";
import type { TeamAuditAction, TeamReport, TeamReportFlow, TeamReportQuery } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { id, parse, TeamError } from "./teamAdmin.js";

// Only actions scoped to a project. Instance credentials and member administration are host-wide.
const actions = [
  "project.add", "grant", "ungrant", "invite.create", "invite.revoke", "invite.redeem",
  "delivery.confirm", "delivery.revoke",
  "run.start", "run.succeed", "run.fail", "run.cancel",
  "permissions.update", "permissions.reset", "permissions.tasks_revoked",
  "knowledge.import", "knowledge.retire", "policy.update", "spec.propose", "spec.approve", "spec.reject", "gate.review",
  "record.publish", "memory.write", "memory.invalidate",
  "task.create", "task.claim", "task.renew", "task.progress", "task.release", "task.handoff", "task.complete",
  "experience.policy", "experience.capture", "experience.skip", "experience.publish", "experience.reject",
  "experience.merge", "experience.retire", "experience.revalidate", "experience.rollback",
  "source.create", "source.rotate", "source.revoke", "source.authorize", "source.catalog", "source.read",
] as const satisfies readonly TeamAuditAction[];

// Stored times have millisecond precision. Reject finer bounds instead of silently rounding them.
const instant = z.iso.datetime({ offset: true }).max(29)
  .refine(value => !/\.\d{4}/.test(value) && Number.isFinite(Date.parse(value)))
  .transform(value => new Date(value).toISOString()).pipe(z.string().length(24));
const query = z.strictObject({
  project: id,
  actor: z.union([id, z.literal("@admin"), z.literal("@host")]).optional(),
  action: z.enum(actions).optional(),
  from: instant.optional(), until: instant.optional(),
  before: z.int().positive().optional(), limit: z.int().min(1).max(200).default(25),
}).refine(({ from, until }) => !from || !until || from < until);

function emptyFlow(): TeamReportFlow {
  return { claims: 0, completions: 0, handoffs: 0 };
}

function filtersFor(repos: TeamRepositories, input: unknown) {
  const filters = parse(query, input);
  if (!repos.projectName(filters.project)) throw new TeamError("invalid");
  return filters;
}

function auditPage(repos: TeamRepositories, filters: TeamReportQuery & { limit: number }) {
  const { limit } = filters;
  const items = repos.reportAudit(filters, limit + 1);
  const nextBefore = items.length > limit ? items[limit - 1].id : null;
  return { items: items.slice(0, limit), nextBefore };
}

// Export only the next audit page, without recomputing the project statistics.
export function teamReportAudit(repos: TeamRepositories, input: unknown): TeamReport["audit"] {
  return auditPage(repos, filtersFor(repos, input));
}

/** Caller authenticates and holds a single read transaction for the entire report. */
export function teamReports(repos: TeamRepositories, input: unknown): TeamReport {
  const filters = filtersFor(repos, input);
  const { project } = filters;
  const asOf = new Date().toISOString();
  const tasks = { todo: 0, blocked: 0, active: 0, handoff: 0, done: 0 };
  const flow = emptyFlow();
  const rows = new Map<string, TeamReport["members"][number]>();
  function memberRow(member: string) {
    let row = rows.get(member);
    if (!row) {
      row = { member, active: 0, pendingHandoffs: 0, ...emptyFlow() };
      rows.set(member, row);
    }
    return row;
  }
  for (const member of repos.reportMembers(project)) memberRow(member);
  for (const { state, assignee, count } of repos.reportTasks(project, asOf)) {
    tasks[state] += count;
    if (assignee && state === "active") memberRow(assignee).active += count;
    if (assignee && state === "handoff") memberRow(assignee).pendingHandoffs += count;
  }
  const metric = { claim: "claims", complete: "completions", handoff: "handoffs" } as const;
  for (const { author, action, count } of repos.reportFlow(filters)) {
    flow[metric[action]] += count;
    memberRow(author)[metric[action]] += count;
  }
  const members = [...rows.values()].sort((a, b) => a.member.localeCompare(b.member, "en"));
  return { project, asOf, tasks, flow, members, audit: auditPage(repos, filters), actions: [...actions] };
}
