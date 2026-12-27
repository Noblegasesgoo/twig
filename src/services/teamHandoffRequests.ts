import { permitted, requirePermission } from "./teamPermissions.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type {
  TeamHandoffRequest, TeamHandoffRequestPage, TeamHandoffRequestRow, TeamTaskWriteInput,
} from "../domain/types.js";
import type { StagedFiles } from "./stagedFiles.js";
import { TeamError, digest, id, key, nonblank, parse, safe } from "./teamAdmin.js";
import { checkPrivateText } from "./teamMessages.js";
import { TeamSubscriptions } from "./teamSubscriptions.js";
import { currentTask, verifiedLease, writeTask } from "./teamTasks.js";

const requestId = z.string().regex(/^[a-f0-9]{64}$/);
const progressText = nonblank(4096).refine(value => value.length <= 4096);
const write = z.strictObject({
  project: id,
  action: z.enum(["request", "cancel", "decline", "accept"])
    .describe("编辑请求接手、请求人取消、当前持有人拒绝或同意。仅同意时生成定向交接，仍需请求人另行领取"),
  key: key.optional().describe("仅 request 必填，须为同项目另一编辑正在持有的任务"),
  expectedRevision: z.int().positive().optional().describe("仅 request 必填，传当前任务 revision。每人每任务版本只能请求一次"),
  reason: nonblank(1024).refine(value => value.length <= 1024).optional().describe("仅 request 可选，限双方可读，勿附凭证或对话"),
  id: requestId.optional().describe("除 request 外必填，传 team_handoff_requests 返回的请求 id"),
  lease: nonblank(128).optional().describe("仅 accept 必填，持有人的当前任务租约，勿写入共享字段"),
  progress: progressText.optional().describe("仅 accept 必填，交接进度对整个项目可见"),
}).refine(({ action, id, key, expectedRevision, reason, lease, progress }) => {
  if (action === "request") return id === undefined && key !== undefined && expectedRevision !== undefined &&
    lease === undefined && progress === undefined;
  return id !== undefined && key === undefined && expectedRevision === undefined && reason === undefined &&
    (action === "accept") === (lease !== undefined) && (action === "accept") === (progress !== undefined);
});
const list = z.strictObject({
  project: id, box: z.enum(["inbox", "sent"]).optional().describe("默认 inbox 查收到的请求，sent 查本人发起的请求"),
  key: key.optional().describe("精确匹配任务标识"),
  before: requestId.optional().describe("原样传上页 nextBefore，保持同一方向和任务筛选"),
  limit: z.int().min(1).max(20).optional().describe("每页条数，默认 10"),
});
const auto = z.strictObject({
  project: id, key, expectedRevision: z.int().positive(),
  session: key.describe("必须与当前领取会话一致"),
  lease: nonblank(128).describe("当前任务租约，勿写入共享字段"),
  optIn: z.literal(true).describe("仅在持有人明确同意自动交接时传 true"),
  recipients: z.array(id).min(1).max(20).refine(items => new Set(items).size === items.length)
    .describe("按优先顺序列出 1–20 位不同成员，仅同意首个有效接手申请，仍需对方另行领取"),
  progress: progressText.optional().describe("项目可见，省略时须已有可共享的任务进度"),
});
export const handoffRequestInputs = { write, list, auto };

function requestKey(project: string, requester: string, key: string, revision: number) {
  return digest(JSON.stringify([project, requester, key, revision]));
}

// 仅投影双方需要的字段，审计位置和重试签名始终留在存储层。
function requestView(project: string, row: TeamHandoffRequestRow, now: string): TeamHandoffRequest {
  const { key, taskRevision, owner, reason, expiresAt } = JSON.parse(row.content);
  const status = row.resolution ? JSON.parse(row.resolution).status
    : row.active_revision === taskRevision && expiresAt > now ? "pending" : "stale";
  return {
    project, id: row.key, key, taskRevision, owner, requester: row.author, createdAt: row.createdAt,
    expiresAt, status, ...(reason && { reason }), ...(row.resolved_at && { resolvedAt: row.resolved_at }),
    ...(status === "accepted" && { handoffRevision: taskRevision + 1 }),
  };
}

export abstract class TeamHandoffRequests extends TeamSubscriptions {
  handoffRequests(token: string, input: unknown): TeamHandoffRequestPage {
    return safe(() => this.repos.read(() => {
      const actor = this.member(token);
      const { project, box = "inbox", key, before, limit = 10 } = parse(list, input);
      requirePermission(this.repos, project, actor, "tasks");
      const rows = this.repos.handoffRequestRows(project, actor, { box, key, before, limit: limit + 1 });
      if (!rows) throw new TeamError("invalid");
      const now = new Date().toISOString();
      return { items: rows.slice(0, limit).map(row => requestView(project, row, now)),
        nextBefore: rows.length > limit ? rows[limit - 1].key : null };
    }));
  }

  handoffRequest(token: string, input: unknown): TeamHandoffRequest {
    return this.privateWrite(staged => {
      const actor = this.member(token);
      const { project, action, id, key, expectedRevision, reason, lease, progress } = parse(write, input);
      requirePermission(this.repos, project, actor, "tasks");
      checkPrivateText(token, key, reason, progress);
      const request = id ?? requestKey(project, actor, key!, expectedRevision!);
      const box = action === "request" || action === "cancel" ? "sent" : "inbox";
      const read = () => this.repos.handoffRequestRows(project, actor, { box, id: request, limit: 1 })?.[0];
      const row = read();
      if (action === "request") {
        if (row) {
          const previous = requestView(project, row, new Date().toISOString());
          if (previous.reason !== reason) throw new TeamError("conflict");
          return previous;
        }
        const [head] = this.repos.taskHeads({ project, key }, 0, 1);
        const task = head && currentTask(head, new Date().toISOString());
        if (!task || task.revision !== expectedRevision || task.state !== "active" || !task.owner ||
          !permitted(this.repos, project, task.owner, "tasks")) throw new TeamError("conflict");
        if (task.owner === actor) throw new TeamError("invalid");
        const audit = String(this.repos.audit({}, 1)[0]?.id ?? 0);
        this.appendLibrary(staged, project, "handoff_request", request, 0, {
          key, taskRevision: task.revision, owner: task.owner, reason, expiresAt: task.expiresAt, audit,
        }, actor);
      } else {
        if (!row) throw new TeamError("forbidden");
        return this.resolveRequest(staged, actor, project, row, action, lease, progress);
      }
      const saved = read();
      if (!saved) throw new TeamError("internal");
      return requestView(project, saved, new Date().toISOString());
    });
  }

  autoHandoff(token: string, input: unknown): TeamHandoffRequest {
    return this.privateWrite(staged => {
      const actor = this.member(token);
      const { project, key, expectedRevision, session, lease, recipients, progress } = parse(auto, input);
      requirePermission(this.repos, project, actor, "tasks");
      const [head] = this.repos.taskHeads({ project, key }, 0, 1);
      const now = new Date().toISOString();
      const task = head && currentTask(head, now);
      if (!task || task.revision !== expectedRevision || task.session !== session ||
        !verifiedLease(this.repos, task, actor, lease)) throw new TeamError("conflict");
      const shared = parse(progressText, progress ?? task.progress);
      checkPrivateText([token, lease], key, session, shared);

      // 按候选顺序精确查当前修订的申请，避免受收件箱分页和提交先后影响。
      for (const recipient of recipients) {
        const id = requestKey(project, recipient, key, expectedRevision);
        const [row] = this.repos.handoffRequestRows(project, actor, { box: "inbox", id, key, limit: 1 }) ?? [];
        if (!row || row.author !== recipient || requestView(project, row, now).status !== "pending" ||
          !permitted(this.repos, project, recipient, "tasks")) continue;
        const { reason, ...result } = this.resolveRequest(staged, actor, project, row, "accept", lease, shared);
        return result;
      }
      throw new TeamError("conflict");
    });
  }

  private resolveRequest(staged: StagedFiles, actor: string, project: string, row: TeamHandoffRequestRow,
    action: "accept" | "cancel" | "decline", lease?: string, progress?: string): TeamHandoffRequest {
    const current = requestView(project, row, new Date().toISOString());
    const status = action === "accept" ? "accepted" : action === "cancel" ? "cancelled" : "declined";
    const signature = action === "accept" ? digest(JSON.stringify([row.key, lease, progress])) : undefined;
    if (current.status === status && row.resolution && JSON.parse(row.resolution).signature === signature) return current;
    if (current.status !== "pending") throw new TeamError("conflict");
    if (action === "accept") {
      this.acceptHandoff(staged, actor, {
        project, action: "handoff", key: current.key, expectedRevision: current.taskRevision,
        to: current.requester, lease, progress,
      });
    }
    this.appendLibrary(staged, project, "handoff_request", row.key, 1, { status, signature }, actor);
    const box = action === "cancel" ? "sent" : "inbox";
    const [saved] = this.repos.handoffRequestRows(project, actor, { box, id: row.key, limit: 1 }) ?? [];
    if (!saved) throw new TeamError("internal");
    return requestView(project, saved, new Date().toISOString());
  }

  // 与普通交接共用校验、任务事件和审计。私有请求的处理结果与交接同事务发布。
  private acceptHandoff(staged: StagedFiles, actor: string, input: TeamTaskWriteInput) {
    if (!input.to || !permitted(this.repos, input.project, input.to, "tasks")) throw new TeamError("conflict");
    this.checkGate(input);
    this.checkCapture(input, actor);
    const fileId = randomUUID();
    const change = writeTask(this.repos, input, actor, fileId);
    if (typeof change === "string") throw new TeamError(change);
    const { project, key, revision } = change.event;
    staged.add(join(this.dir, "tasks", fileId + ".json"), JSON.stringify(change.event) + "\n");
    this.stageAudit(staged, { actor, project, action: "task.handoff", target: key, revision });
  }
}
