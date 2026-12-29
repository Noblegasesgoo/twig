import { permitted, requirePermission } from "./teamPermissions.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { TeamAutoClaimInput, TeamScopeConflict } from "../domain/types.js";
import { TeamError, digest, id, key, nonblank, parse, safe } from "./teamAdmin.js";
import { TeamHandoffRequests } from "./teamHandoffRequests.js";
import { checkPrivateText } from "./teamMessages.js";
import { comparablePath, scopeMatcher, taskScope } from "./teamScopes.js";
import { claimable, currentTask, writeTask } from "./teamTasks.js";

const step = z.strictObject({
  key, title: nonblank(256), scope: taskScope, dependsOn: z.array(key).max(32).optional(),
});
const draft = {
  project: id, key, title: nonblank(256),
  scope: taskScope.optional().describe("按仓库别名拆解，与 steps 二选一"),
  steps: z.array(step).min(1).max(19).optional().describe("显式工作项，可依赖同批或同项目已有任务"),
};
type Draft = z.infer<typeof preview>;
type Step = Required<z.infer<typeof step>>;
const exclusive = (value: {scope?: unknown; steps?: unknown}) => !!value.scope !== !!value.steps;
const preview = z.strictObject(draft).refine(exclusive);
export const planInputs = {
  preview,
  apply: z.strictObject({ ...draft, planHash: z.string().regex(/^[a-f0-9]{64}$/), optIn: z.literal(true) }).refine(exclusive),
  schedule: z.strictObject({ project: id, key, session: key.optional().describe("当前会话已持有本计划任务时不再推荐领取") }),
};

function splitByRepo(input: Draft) {
  const groups = new Map<string, string[]>();
  for (const path of input.scope ?? []) {
    const alias = path.split("/")[0];
    if (!groups.has(alias)) groups.set(alias, []);
    groups.get(alias)!.push(path);
  }
  return parse(z.array(step).min(1).max(19), Array.from(groups, ([alias, scope]) =>
    ({ key: input.key + "-" + alias, title: alias + " · " + input.title, scope })));
}

// 保持可同时开工的输入顺序。根任务只依赖末端节点，经传递依赖覆盖整批。
function orderedSteps(input: Draft): Step[] {
  const pending = new Map<string, Step>();
  const paths = new Map<string, string>();
  const referenced = new Set<string>();
  for (const item of input.steps ?? splitByRepo(input)) {
    const dependsOn = item.dependsOn ?? [];
    if (item.key === input.key || pending.has(item.key) || dependsOn.includes(input.key) ||
        new Set(dependsOn).size !== dependsOn.length) throw new TeamError("invalid");
    for (const dep of dependsOn) referenced.add(dep);
    for (const path of item.scope) paths.set(comparablePath(path), path);
    pending.set(item.key, { ...item, dependsOn });
  }
  const steps: Step[] = [];
  while (pending.size) {
    const next = Array.from(pending.values()).find(item => item.dependsOn.every(dep => !pending.has(dep)));
    if (!next) throw new TeamError("invalid");
    steps.push(next);
    pending.delete(next.key);
  }
  const dependsOn = steps.map(item => item.key).filter(name => !referenced.has(name));
  steps.push({ key: input.key, title: input.title, dependsOn, scope: parse(taskScope, [...paths.values()]) });
  return steps;
}

type Plan = {
  project: string; key: string; steps: Step[]; planHash: string;
  dependencies: { key: string; revision: number; done: boolean }[];
  policyRevision: number; specStamp: string | null;
};

export abstract class TeamPlanning extends TeamHandoffRequests {
  private preparePlan(token: string, input: Draft, applying: boolean): Plan {
    const { project, key } = input;
    const member = this.member(token);
    if (applying) requirePermission(this.repos, project, member, "plans");
    else if (!this.repos.role(project, member)) throw new TeamError("forbidden");
    const steps = orderedSteps(input);
    const policy = this.policy(project);
    const keys = steps.map(item => item.key);
    const counts = new Map<string, number>();
    for (const item of steps) {
      checkPrivateText(token, item.key, item.title, ...item.scope, ...item.dependsOn);
      if (!this.allowedScope(policy, item.scope)) throw new TeamError("scope_required");
      for (const dep of item.dependsOn) {
        if (!keys.includes(dep)) counts.set(dep, (counts.get(dep) ?? 0) + 1);
      }
    }
    if (counts.size > 32 || Buffer.byteLength(JSON.stringify(steps)) > 24000) throw new TeamError("invalid");
    if (this.repos.taskDependencies(project, keys).length || this.repos.revision(project, "plan", key))
      throw new TeamError("conflict");
    const external = this.repos.taskDependencies(project, [...counts.keys()]);
    if (external.length !== counts.size || external.some(dep => dep.dependents + counts.get(dep.key)! > 128))
      throw new TeamError("invalid");
    const dependencies = [...counts.keys()].map(dep => {
      const [head] = this.repos.taskHeads({ project, key: dep }, 0, 1);
      if (!head) throw new TeamError("conflict");
      return { key: dep, revision: head.event.revision, done: head.event.state === "done" };
    });
    const snapshot = { project, key, steps, policyRevision: policy.revision, specStamp: this.specStamp(project), dependencies };
    // 拆解与拓扑排序会丢失输入方式和原始顺序。摘要同时绑定校验后的输入，排除确认字段。
    const planHash = digest(JSON.stringify([snapshot, input.scope, input.steps]));
    return { ...snapshot, planHash };
  }

  plan(token: string, input: unknown) {
    return safe(() => this.repos.read(() => this.preparePlan(token, parse(preview, input), false)));
  }

  applyPlan(token: string, input: unknown) {
    return this.privateWrite(staged => {
      const query = parse(planInputs.apply, input);
      const plan = this.preparePlan(token, query, true);
      if (plan.planHash !== query.planHash) throw new TeamError("conflict");
      const actor = this.member(token);
      const { project } = plan;
      for (const { key, title, dependsOn } of plan.steps) {
        const file = randomUUID();
        const change = writeTask(this.repos, { project, key, title, dependsOn, action: "create", expectedRevision: 0 }, actor, file);
        if (typeof change === "string") throw new TeamError(change);
        staged.add(join(this.dir, "tasks", file + ".json"), JSON.stringify(change.event) + "\n");
        this.stageAudit(staged, { actor, action: "task.create", project, target: key, revision: 1 });
      }
      this.appendLibrary(staged, project, "plan", plan.key, 0, plan, actor);
      return plan;
    });
  }

  // 由调度发起时，读取与领取可能跨请求。必须在与任务写入相同的写锁下重新检查计划。
  protected checkScheduledClaim({ project, plan, candidates }: TeamAutoClaimInput, policyRevision: number) {
    if (!plan) return;
    const [record] = this.repos.library(project, "plan", { key: plan.key });
    if (!record) throw new TeamError("conflict");
    const current: Plan = JSON.parse(record.content);
    if (plan.planHash !== current.planHash || current.policyRevision !== policyRevision ||
        current.specStamp !== this.specStamp(project) ||
        !this.repos.activeLeases(project, new Date().toISOString(), false).next().done ||
        candidates.some(item => !current.steps.some(step => step.key === item.key &&
          JSON.stringify(step.scope) === JSON.stringify(item.scope)))) throw new TeamError("conflict");
  }

  schedule(token: string, input: unknown) {
    return safe(() => this.repos.read(() => {
      const { project, key, session } = parse(planInputs.schedule, input);
      const member = this.member(token);
      const role = this.repos.role(project, member);
      if (!role) throw new TeamError("forbidden");
      const canWork = permitted(this.repos, project, member, "tasks");
      const [record] = this.repos.library(project, "plan", { key });
      if (!record) throw new TeamError("invalid");
      const { steps, planHash, policyRevision, specStamp }: Plan = JSON.parse(record.content);
      const now = new Date().toISOString();
      const policy = this.policy(project);
      const depth = new Map<string, number>();
      for (const item of [...steps].reverse()) {
        for (const dep of item.dependsOn)
          depth.set(dep, Math.max(depth.get(dep) ?? 0, 1 + (depth.get(item.key) ?? 0)));
      }
      const rows = steps.map(item => {
        const [head] = this.repos.taskHeads({ project, key: item.key }, 0, 1);
        if (!head) throw new TeamError("conflict");
        return { item, task: currentTask(head, now), match: scopeMatcher(item.scope), conflicts: [] as TeamScopeConflict[] };
      });
      const busy = !!session && rows.some(({ task }) => task.owner === member && task.session === session);
      // 单次遍历活跃范围，每项只取首个阻塞者，避免随团队规模放大响应。
      for (const lease of this.repos.activeLeases(project, now, true)) {
        const { key, owner, expiresAt } = lease;
        if (!owner || !expiresAt) continue;
        for (const row of rows) {
          if (row.conflicts.length || !claimable(row.task, member)) continue;
          const path = row.match(lease.scope);
          if (path) row.conflicts.push({ key, owner, expiresAt, path });
        }
      }
      const tasks = rows.map(({ item, task, conflicts }) => {
        const { revision, state, blockedBy, owner, to } = task;
        const advice = state === "done" ? "done" : blockedBy.length ? "wait_dependency"
          : owner ? owner === member && session && session === task.session ? "verify_lease" : "coordinate"
          : !claimable(task, member) ? "wait_recipient" : !canWork ? "read_only"
          : !this.allowedScope(policy, item.scope) ? "check_policy" : conflicts.length ? "wait_scope"
          : busy ? "session_busy" : "claim";
        return { ...item, revision, state, blockedBy, owner, to, conflicts, advice,
          ...(owner && { activeScope: task.scope ?? [] }), depth: depth.get(item.key) ?? 0 };
      });
      const candidates = tasks.filter(item => item.advice === "claim")
        .sort((a, b) => Number(!!b.to) - Number(!!a.to) || b.depth - a.depth)
        .map(({ key, scope, revision }) => ({ key, scope, expectedRevision: revision }));
      const parallel: string[] = [];
      const reserved: string[] = [];
      for (const candidate of candidates) {
        if (!scopeMatcher(candidate.scope)(reserved)) {
          parallel.push(candidate.key);
          reserved.push(...candidate.scope);
        }
      }
      const hasUnscopedLeases = !this.repos.activeLeases(project, now, false).next().done;
      const rulesChanged = policyRevision !== policy.revision || specStamp !== this.specStamp(project);
      return { project, key, planHash, tasks, candidates, parallel, hasUnscopedLeases, rulesChanged };
    }));
  }
}
