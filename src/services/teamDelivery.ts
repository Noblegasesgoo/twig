import { z } from "zod";
import type { TeamDeliveryDetail, TeamDeliveryRow, TeamDeliveryTask } from "../domain/types.js";
import { TeamAccessControl } from "./teamAccess.js";
import { digest, id, key, parse, safe, TeamError } from "./teamAdmin.js";
import { libraryText } from "./teamLibrary.js";
import { checkPrivateText } from "./teamMessages.js";
import { currentTask } from "./teamTasks.js";

export const deliveryQuery = z.strictObject({ project: id, key });
type Query = z.infer<typeof deliveryQuery>;
const decision = deliveryQuery.extend({
  action: z.enum(["confirm", "revoke"]), expectedRevision: z.int().nonnegative(),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/), note: libraryText(1024),
});
const historyLimit = 20;

export abstract class TeamDelivery extends TeamAccessControl {
  // A completion consumes the reviewed active revision. Renewals, edits or a different
  // completion message must not inherit an approval for another version.
  private deliveryReview(row: TeamDeliveryRow, state: TeamDeliveryTask["state"], policyRevision: number,
    stamp: string | null, admin: boolean) {
    const { event, previous, reviewRevision, reviewContent } = row;
    if (!reviewContent) return { reviewRevision, review: "none" as const };
    const gate = this.readGate({ revision: reviewRevision, content: reviewContent }, stamp);
    const reviewed = state === "done" ? previous : state === "active" ? event : undefined;
    const stale = !reviewed || reviewed.revision !== gate.taskRevision || event.progress !== reviewed.progress ||
      gate.policyRevision !== policyRevision || gate.stale;
    const review: TeamDeliveryTask["review"] = stale ? "stale" : gate.approve ? "approved" : "rejected";
    return { review, reviewRevision, ...(admin && { evidence: gate.evidence }) };
  }

  delivery(token: string, input: unknown): TeamDeliveryDetail {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const query = parse(deliveryQuery, input);
      if (!this.repos.role(query.project, member)) throw new TeamError("forbidden");
      return this.deliveryView(query, false).detail;
    }));
  }

  adminDelivery(token: string, input: unknown): TeamDeliveryDetail {
    const query = deliveryQuery.safeParse(input);
    if (query.success) return safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      return this.deliveryView(query.data, true).detail;
    }));
    return this.audited(staged => {
      this.requireAdmin(token);
      const command = parse(decision, input);
      const { project, key, action, expectedRevision, snapshot, note } = command;
      checkPrivateText(token, note);
      const { detail, basis } = this.deliveryView(command, true);
      if (detail.revision !== expectedRevision || detail.snapshot !== snapshot ||
        !(action === "confirm" ? detail.canConfirm : detail.canRevoke)) throw new TeamError("conflict");
      // Only record the decision and the revisions it covered. No task writes or external release actions.
      const revision = this.appendLibrary(staged, project, "delivery", key, expectedRevision, { action, snapshot, note, basis });
      return { result: this.deliveryView(command, true).detail,
        audit: { project, actor: "@admin", action: `delivery.${action}`, target: key, revision } };
    });
  }

  private deliveryView({ project, key }: Query, admin: boolean) {
    const asOf = new Date().toISOString();
    const [planRow] = this.repos.library(project, "plan", { key });
    const plan: ReturnType<TeamDelivery["plan"]> | undefined = planRow && JSON.parse(planRow.content);
    const steps = plan?.steps ?? [{ key }];
    const rows = this.repos.deliveryRows(project, steps.map(step => step.key));
    const byKey = new Map(rows.map(row => [row.event.key, row]));
    const root = byKey.get(key);
    if (!root) throw new TeamError("invalid");
    if (steps.length !== byKey.size || steps.some(step => !byKey.has(step.key))) throw new TeamError("conflict");

    // Derive the actual dependencies from task events, not the plan's pre-execution preview.
    const external = new Set<string>();
    for (const step of steps) {
      for (const dep of byKey.get(step.key)!.event.dependsOn) if (!byKey.has(dep)) external.add(dep);
    }
    const outside = new Map(this.repos.deliveryDependencies(project, [...external]).map(dep => [dep.key, dep]));
    if (outside.size !== external.size) throw new TeamError("conflict");
    const dependencies = [...external].map(dep => {
      const { key, revision, done } = outside.get(dep)!;
      return { key, revision, done };
    });
    const done = new Set([...rows.filter(row => row.event.state === "done").map(row => row.event.key),
      ...dependencies.filter(dep => dep.done).map(dep => dep.key)]);
    const { revision: policyRevision, requireReview } = this.policy(project);
    const specStamp = this.specStamp(project);
    const tasks = steps.map((step): TeamDeliveryTask => {
      const row = byKey.get(step.key)!;
      const { event, assigned, previous, progressRecord } = row;
      const blockers = event.dependsOn.filter(dep => !done.has(dep));
      const task = currentTask({ event, assigned, blockers }, asOf);
      const { key, title, state, dependsOn, revision, owner, to, author, createdAt, progress } = task;
      return { key, title, state, dependsOn, revision, blockedBy: task.blockedBy, author, createdAt,
        scope: task.scope ?? previous?.scope ?? [], ...(owner && { owner }), ...(to && { to }),
        ...(progress && { progress }), ...(progressRecord && { progressRecord }),
        ...this.deliveryReview(row, state, policyRevision, specStamp, admin) };
    });

    const records = this.repos.deliveryHistory(project, key, historyLimit + 1);
    const history = records.slice(0, historyLimit).map(({ revision, createdAt, content }) => {
      const { action, snapshot, note } = JSON.parse(content);
      return { revision, createdAt, action, snapshot, ...(admin && { note }) };
    });
    const latest = history[0];
    const complete = tasks.every(task => task.state === "done") && dependencies.every(dep => dep.done);
    const status = latest?.action === "confirm" ? "confirmed" : latest ? "revoked" : complete ? "ready" : "in_progress";
    // A restored copy can reuse revision numbers for different evidence. Bind immutable archive
    // identities in display order, without exposing them or hashing private notes into a public value.
    const evidenceId = digest(JSON.stringify([
      policyRevision || specStamp ? this.repos.deliveryRuleIds(project) : [],
      tasks.map(task => byKey.get(task.key)!.archiveIds),
      dependencies.map(dep => outside.get(dep.key)!.archiveId),
    ]));
    const basis = { project, key, planHash: plan?.planHash ?? null, policyRevision, specStamp, dependencies, evidenceId,
      tasks: tasks.map(({ key, revision, state, reviewRevision, progressRecord }) =>
        ({ key, revision, state, reviewRevision, progressRevision: progressRecord?.revision ?? 0 })) };
    const detail: TeamDeliveryDetail = {
      project, key, title: root.event.title, kind: plan ? "plan" : "task", asOf, status,
      revision: latest?.revision ?? 0, snapshot: digest(JSON.stringify(basis)),
      canConfirm: admin && complete && status !== "confirmed", canRevoke: admin && status === "confirmed",
      policyRevision, requireReview,
      rulesChanged: !!plan && (plan.policyRevision !== policyRevision || plan.specStamp !== specStamp),
      tasks, dependencies, history, hasMoreHistory: records.length > historyLimit,
    };
    return { detail, basis };
  }
}
