import { z } from "zod";
import type { TeamWorkbenchPage, TeamWorkbenchStage } from "../domain/types.js";
import { id, key, parse, safe, TeamError } from "./teamAdmin.js";
import { TeamDelivery } from "./teamDelivery.js";

const query = z.strictObject({
  project: id, key: key.optional(), q: z.string().trim().pipe(key).optional(), offset: z.int().nonnegative().optional(),
  stage: z.enum(["todo", "active", "blocked", "handoff", "review", "ready", "confirmed", "revoked"]).optional(),
}).refine(input => input.key === undefined || input.q === undefined);
const pageSize = 20;

export abstract class TeamWorkbench extends TeamDelivery {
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
      const items = this.repos.taskHeads({ project }, 0, pageSize, undefined, [...page.keys()]).map(row => {
        const task = this.adminTask(row, asOf);
        return { ...task, ...page.get(task.key)!, scopeAllowed: this.allowedScope(policy, task.scope) };
      });
      return { project, asOf, policyRevision, requireReview, specStamp, counts, items, total,
        nextOffset: total > offset + pageSize ? offset + pageSize : null,
        pending: { proposals: this.repos.pendingCount(project, "proposal"), experiences: this.repos.pendingCount(project, "experience") } };
    }));
  }
}
