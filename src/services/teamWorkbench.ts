import { z } from "zod";
import { FEATURE_STATUSES, type TeamAdminArchives, type TeamWorkbenchPage, type TeamWorkbenchStage } from "../domain/types.js";
import { archiveInputs, readArchive, readArchiveIndex, revisionPage } from "./teamArchive.js";
import { id, key, parse, safe, TeamError } from "./teamAdmin.js";
import { TeamDelivery } from "./teamDelivery.js";
import { latestRuns } from "./teamRuns.js";

const query = z.strictObject({
  project: id, key: key.optional(), q: z.string().trim().pipe(key).optional(), offset: z.int().nonnegative().optional(),
  stage: z.enum(["todo", "active", "blocked", "handoff", "review", "ready", "confirmed", "revoked"]).optional(),
}).refine(input => input.key === undefined || input.q === undefined);
const pageSize = 20;
const monitor = z.strictObject({ project: id, keys: z.array(key).min(1).max(pageSize) });
const archives = z.discriminatedUnion("action", [
  archiveInputs.index.omit({ limit: true }).extend({
    action: z.literal("index"), q: z.string().trim().pipe(key).optional(), status: z.enum(FEATURE_STATUSES).optional(),
  }),
  archiveInputs.read.extend({
    action: z.literal("detail"), compareRevision: z.int().positive().optional(), before: z.int().positive().optional(),
  }),
]);

export abstract class TeamWorkbench extends TeamDelivery {
  adminArchives(token: string, input: unknown): TeamAdminArchives {
    return safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      const query = parse(archives, input);
      const { project } = query;
      if (this.repos.projectName(project) === undefined) throw new TeamError("invalid");
      const asOf = new Date().toISOString();
      if (query.action === "index") {
        return { asOf, ...readArchiveIndex(this.repos, project, query.offset ?? 0, pageSize, query.q, query.status) };
      }
      const { key, revision, compareRevision, before } = query;
      const archive = readArchive(this.repos, project, key, revision);
      if (compareRevision === archive.revision) throw new TeamError("invalid");
      const compare = compareRevision === undefined ? null : readArchive(this.repos, project, key, compareRevision);
      const latestRevision = revision === undefined ? archive.revision : this.repos.revision(project, "archive", key);
      const history = revisionPage(this.repos, { project, key, before });
      return { project, asOf, archive, compare, latestRevision, history };
    }));
  }

  private workbenchRuns(project: string, asOf: string, keys: string[]) {
    // Keep session identifiers out of the admin projection, just like adminTask.
    return latestRuns(this.repos, project, asOf, 0, pageSize, keys).map(({ session, runId, ...summary }) => summary);
  }

  adminRuns(token: string, input: unknown) {
    return safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      const { project, keys } = parse(monitor, input);
      if (this.repos.projectName(project) === undefined) throw new TeamError("invalid");
      const asOf = new Date().toISOString();
      return { project, asOf, items: this.workbenchRuns(project, asOf, keys) };
    }));
  }

  adminWorkbench(token: string, input: unknown): TeamWorkbenchPage {
    return safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      const { project, stage: filter, key: exactKey, q, offset = 0 } = parse(query, input);
      if (this.repos.projectName(project) === undefined) throw new TeamError("invalid");
      const asOf = new Date().toISOString();
      const policy = this.policy(project), specStamp = this.specStamp(project);
      const { revision: policyRevision, requireReview } = policy;
      const counts = { todo: 0, active: 0, blocked: 0, handoff: 0, review: 0, ready: 0, confirmed: 0, revoked: 0 };
      const search = q?.toLowerCase();
      const page = new Map<string, Pick<TeamWorkbenchPage["items"][number], "stage" | "kind" | "gate">>();
      let total = 0;
      for (const row of this.repos.workbenchRows(project, asOf, !!search)) {
        const gate = row.state === "active" ? this.readGate(row.gate
          ? { revision: row.gate_revision, content: row.gate } : undefined, specStamp) : undefined;
        const reviewed = gate?.approve && !gate.stale && gate.taskRevision === row.revision && gate.policyRevision === policyRevision;
        const stage: TeamWorkbenchStage = row.state === "done"
          ? row.decision === "confirm" ? "confirmed" : row.decision === "revoke" ? "revoked" : "ready"
          : row.state === "active" && requireReview && row.progress && !reviewed ? "review" : row.state;
        counts[stage]++;
        if (filter && filter !== stage) continue;
        if (exactKey !== undefined && row.key !== exactKey) continue;
        if (search && !row.key.toLowerCase().includes(search) && !row.title?.toLowerCase().includes(search)) continue;
        if (++total > offset && page.size < pageSize) page.set(row.key, { stage, kind: row.plan ? "plan" : "task", gate });
      }
      const keys = [...page.keys()];
      const runs = new Map(this.workbenchRuns(project, asOf, keys).map(run => [run.key, run]));
      const items = this.repos.taskHeads({ project }, 0, pageSize, undefined, keys).map(row => {
        const task = this.adminTask(row, asOf);
        return { ...task, ...page.get(task.key)!, run: runs.get(task.key) ?? null, scopeAllowed: this.allowedScope(policy, task.scope) };
      });
      return { project, asOf, policyRevision, requireReview, specStamp, counts, items, total,
        nextOffset: total > offset + pageSize ? offset + pageSize : null,
        pending: { proposals: this.repos.pendingCount(project, "proposal"), experiences: this.repos.pendingCount(project, "experience") } };
    }));
  }
}
