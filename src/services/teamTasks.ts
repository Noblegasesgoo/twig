import { createHash, randomBytes } from "node:crypto";
import type { TeamTask, TeamTaskEvent, TeamTaskHead, TeamTaskWriteInput } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { scopeConflicts } from "./teamScopes.js";

export function validTaskCommand(input: TeamTaskWriteInput): boolean {
  const { action, title, dependsOn, lease, session, to, progress, ttlSeconds } = input;
  if (action === "create") {
    if (!title || input.expectedRevision !== 0) return false;
    if (dependsOn && (dependsOn.includes(input.key) || new Set(dependsOn).size !== dependsOn.length)) return false;
  } else if (title !== undefined || dependsOn !== undefined) return false;
  if (action !== "claim" && input.scope !== undefined) return false;
  if ((action === "claim") !== (session !== undefined)) return false;
  if ((action === "handoff") !== (to !== undefined)) return false;
  if (ttlSeconds !== undefined && action !== "claim" && action !== "renew") return false;
  const needsLease = action !== "claim" && action !== "create";
  if (needsLease !== (lease !== undefined)) return false;
  if (action === "handoff" || action === "progress") return progress !== undefined;
  return progress === undefined || action === "release" || action === "complete";
}

// 历史记录保持当时状态。列表与写入共用此视图，失权或过期即清除持有人与会话。
export function currentTask({ event, assigned, blockers }: TeamTaskHead, now: string): TeamTask {
  const { cursor, action, unblocked, owner, session, scope, expiresAt, to, ...task } = event;
  if (task.state === "done") return task;
  if (assigned && owner && expiresAt && expiresAt > now) return { ...task, owner, session, expiresAt, ...(scope && { scope }) };
  if (assigned && to) return { ...task, to };
  const blockedBy = task.dependsOn.filter(key => blockers.includes(key));
  return { ...task, blockedBy, state: blockedBy.length ? "blocked" : "todo" };
}

export function claimable(task: TeamTask, author: string) {
  return task.state === "todo" || (task.state === "handoff" && task.to === author);
}

function leaseDigest(lease: string) {
  return createHash("sha256").update(lease).digest("hex");
}

export function verifiedLease(repos: TeamRepositories, task: TeamTask, author: string, lease?: string) {
  if (task.state !== "active" || task.owner !== author || !lease) return;
  const hash = leaseDigest(lease);
  if (repos.matchesLease(task.project, task.key, hash)) return hash;
}

type Change = { event: TeamTaskEvent; lease?: string };

// 调用方持有团队库写锁，权限、依赖、租约及修订号均在同一事务内校验。
export function writeTask(repos: TeamRepositories, input: TeamTaskWriteInput, author: string,
  fileId: string): Change | "invalid" | "conflict" {
  const { project, key, action, expectedRevision, ttlSeconds = 900, progress, to } = input;
  const createdAt = new Date().toISOString();
  const [head] = repos.taskHeads({ project, key }, 0, 1);
  const prior = head && currentTask(head, createdAt);
  if ((prior?.revision ?? 0) !== expectedRevision || prior?.state === "done") return "conflict";

  const base = { project, key, author, createdAt, revision: expectedRevision + 1 };
  const expiresAt = () => new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString();
  let task: TeamTask;
  let lease: string | undefined;
  let hash: string | null = null;
  if (action === "create") {
    const { title, dependsOn = [] } = input;
    if (!title) return "invalid";
    // 仅依赖已有任务且创建后不可增边，故不会出现环。限制扇出以约束单次解除阻塞的事件大小。
    const dependencies = repos.taskDependencies(project, dependsOn);
    if (dependencies.length !== dependsOn.length || dependencies.some(row => row.dependents >= 128)) return "invalid";
    const blockedBy = dependsOn.filter(key => dependencies.some(row => row.key === key && !row.done));
    task = { ...base, title, dependsOn, blockedBy, state: blockedBy.length ? "blocked" : "todo" };
  } else {
    if (!prior) return "conflict";
    const latest = progress ?? prior.progress;
    const shared = { ...base, title: prior.title, dependsOn: prior.dependsOn, blockedBy: [],
      ...(latest && { progress: latest }) };
    if (action === "claim") {
      if (!claimable(prior, author)) return "conflict";
      if (scopeConflicts(repos, project, input.scope, createdAt, 1).length) return "conflict";
      lease = randomBytes(32).toString("base64url");
      hash = leaseDigest(lease);
      task = { ...shared, state: "active", owner: author, session: input.session,
        ...(input.scope && { scope: input.scope }), expiresAt: expiresAt() };
    } else {
      const digest = verifiedLease(repos, prior, author, input.lease);
      if (!digest || !input.lease) return "conflict";
      if (progress && (progress.includes(input.lease) || progress.includes(digest))) return "invalid";
      if (action === "renew" || action === "progress") {
        hash = digest;
        task = { ...shared, state: "active", owner: author, session: prior.session,
          ...(prior.scope && { scope: prior.scope }),
          ...(action === "progress" ? { progressRevision: base.revision } :
            prior.progressRevision && { progressRevision: prior.progressRevision }),
          expiresAt: action === "renew" ? expiresAt() : prior.expiresAt };
      } else if (action === "handoff") {
        if (!to || to === author || repos.activeRole(project, to) !== "editor") return "invalid";
        task = { ...shared, state: "handoff", to };
      } else {
        task = { ...shared, state: action === "complete" ? "done" : "todo" };
      }
    }
  }

  const unblocked = action === "complete" ? repos.unblockedBy(project, key) : [];
  const event = { ...task, cursor: repos.nextTaskCursor(project), action, unblocked };
  repos.appendTask(event, fileId, hash);
  return { event, lease };
}
