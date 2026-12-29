import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type {
  TeamAdminOverview, TeamAdminResult, TeamAdminTask, TeamTaskHead, TeamAuditData, TeamInvitation, TeamInvitationEvent,
  TeamInvitationState, TeamInvitationSummary, TeamInviteInput, TeamRole, TeamTaskEvent,
} from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { currentTask } from "./teamTasks.js";
import type { StagedFiles } from "./stagedFiles.js";
import type { TeamStorageIdentity } from "./teamReadiness.js";
import { writeTeamFiles } from "./teamWrites.js";

const messages = {
  not_found: "未找到该功能档案或指定修订版，请先用 team_archive_index 核对功能键与版本",
  capture_required: "项目已启用自动记忆。先用 team_memory_capture 提交当前任务的可复用经验，或用 skipReason 说明跳过，再重试交接或完成。",
  invalid: "团队参数无效或指定的成员、项目或授权不存在",
  unauthorized: "团队令牌无效或已撤销",
  forbidden: "没有该项目的操作权限",
  conflict: "项目或成员已存在，或记录版本冲突，请刷新后重试",
  upgrade_required: "外部团队库仍为 v1，请停服备份后运行 twig team db upgrade",
  scope_required: "请先读取项目规范，按约定仓库名声明任务文件范围",
  review_required: "规范需通过 team_propose 送审。任务需先提交进度并由管理员核验当前版本后完成",
  locked: "密钥库不可用，请联系管理员检查主密钥",
  unavailable: "数据源不可用，请管理员核对连接与授权",
  internal: "团队服务存储异常",
};

export class TeamError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "TeamError";
  }
}

export function safe<T>(fn: () => T): T {
  try { return fn(); }
  catch (error) {
    if (error instanceof TeamError) throw error;
    throw new TeamError("internal");
  }
}

export const id = z.string().regex(/^[a-z0-9_-]{1,64}$/);
// 空字符和孤立代理项不能无损往返 SQLite UTF-8 文本。
export const nonblank = (max: number) => z.string().min(1).max(max)
  .refine(value => /\S/.test(value) && !/[\0\uD800-\uDFFF]/u.test(value));
export const key = nonblank(128).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/);
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new TeamError("invalid");
  return result.data;
}

export function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

// 对比本次调用的真实凭据。共享内容可能是路径、散列或代码，不按普通字符串的长度猜测。
export function rejectCredential(token: string, fields: unknown) {
  const raw = JSON.stringify(fields);
  if (raw.includes(token) || raw.toLowerCase().includes(digest(token))) throw new TeamError("invalid");
}

const inviteInput = z.strictObject({
  project: id, member: id, role: z.enum(["reader", "editor"]), ttlMinutes: z.int().min(1).max(10080),
});
const secretFormat = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);

function invitationStatus(row: TeamInvitationState, now: string): TeamInvitationSummary["status"] {
  if (row.terminal === "redeem") return "redeemed";
  if (row.terminal === "revoke") return "revoked";
  if (row.invitation.expiresAt <= now) return "expired";
  return row.occupied ? "conflict" : "pending";
}

const querySchema = z.strictObject({
  project: id.optional(), actor: z.union([id, z.literal("@admin"), z.literal("@host")]).optional(),
  before: z.int().positive().optional(), taskOffset: z.int().nonnegative().optional(),
});
const grantSnapshot = {
  expectedGrant: z.int().nonnegative().nullable().optional(),
  expectedRole: z.enum(["reader", "editor"]).nullable().optional(),
};
const actionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("project.add"), project: id, name: key }),
  z.strictObject({ action: z.literal("grant"), ...grantSnapshot, project: id, member: id, role: z.enum(["reader", "editor"]) }),
  z.strictObject({ action: z.literal("ungrant"), ...grantSnapshot, project: id, member: id }),
  z.strictObject({ action: z.literal("member.revoke"), member: id }),
  inviteInput.extend({ action: z.literal("invite.create") }),
  z.strictObject({ action: z.literal("invite.revoke"), id: z.uuid() }),
]);

const secret = () => randomBytes(32).toString("base64url");
type Source = { actor: "@host" } | { actor: "@admin"; token: string };
type Mutation<T> = { result: T; audit: TeamAuditData };

/** 共享管理命令仅在这里分派，网页无法调用主机专属的令牌签发入口。 */
export abstract class TeamAdmin {
  protected abstract readonly repos: TeamRepositories;
  protected abstract readonly dir: string;
  protected abstract readonly storageIdentity: TeamStorageIdentity;

  protected privateWrite<T>(apply: (staged: StagedFiles) => T): T {
    return safe(() => writeTeamFiles(this.repos, this.dir, this.storageIdentity, apply));
  }

  protected audited<T>(apply: (staged: StagedFiles) => Mutation<T>): T {
    return this.privateWrite(staged => {
      const { result, audit } = apply(staged);
      this.stageAudit(staged, audit);
      return result;
    });
  }

  protected stageAudit(staged: StagedFiles, audit: TeamAuditData) {
    const file = randomUUID();
    const entry = this.repos.appendAudit(audit, new Date().toISOString(), file);
    staged.add(join(this.dir, "audit", file + ".json"), JSON.stringify(entry) + "\n");
  }

  protected releaseAssignments(staged: StagedFiles, actor: Source["actor"], member: string, scope?: string) {
    const createdAt = new Date().toISOString();
    const cursors = new Map<string, number>();
    const batch: { event: TeamTaskEvent; file: string; auditFile: string }[] = [];
    const flush = () => {
      if (!batch.length) return;
      for (const { file_id, ...audit } of this.repos.appendReleases(batch)) {
        staged.add(join(this.dir, "audit", file_id + ".json"), JSON.stringify(audit) + "\n");
      }
      batch.length = 0;
    };
    for (const { event, lastCursor } of this.repos.clearAssignments(member, scope)) {
      // 只有依赖已全部完成的任务才能被领取或交接。已过期的租约本来就可领取，不追加事件。
      const prior = currentTask({ event, assigned: true, blockers: [] }, createdAt);
      if (prior.state !== "active" && prior.state !== "handoff") continue;
      const { project, key, title, dependsOn, progress } = prior;
      const revision = prior.revision + 1;
      const release: TeamTaskEvent = { project, key, title, dependsOn, progress, revision, author: actor, createdAt,
        state: "todo", blockedBy: [], action: "release", unblocked: [],
        cursor: (cursors.get(project) ?? lastCursor) + 1 };
      cursors.set(project, release.cursor);
      const file = randomUUID();
      batch.push({ event: release, file, auditFile: randomUUID() });
      staged.add(join(this.dir, "tasks", file + ".json"), JSON.stringify(release) + "\n");
      // 兼容 SQLite 的参数上限及外部数据库的数据包大小，仍在同一个撤权事务内。
      if (batch.length === 64) flush();
    }
    flush();
  }

  adminRotate(): string {
    return this.audited(() => {
      const token = secret();
      this.repos.setAdminToken(digest(token));
      return { result: token, audit: { actor: "@host", action: "admin.rotate" } };
    });
  }

  adminRevoke(): void {
    this.audited(() => {
      this.repos.setAdminToken(null);
      return { result: undefined, audit: { actor: "@host", action: "admin.revoke" } };
    });
  }

  protected requireAdmin(token: string) {
    if (!secretFormat.safeParse(token).success || !this.repos.matchesAdmin(digest(token))) throw new TeamError("unauthorized");
  }

  protected adminTask(row: TeamTaskHead, asOf: string): TeamAdminTask {
    const { key, title, revision, state, author, createdAt, blockedBy, progress, owner, to, scope, expiresAt, progressRevision } = currentTask(row, asOf);
    return { key, title, revision, state, author, createdAt, blockedBy, ...(scope && { scope }),
      ...(progressRevision && { progressRevision }), ...(expiresAt && { expiresAt }), ...(progress && { progress }), ...(owner && { owner }), ...(to && { to }) };
  }

  adminOverview(token: string, input: unknown): TeamAdminOverview {
    return safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      const query = parse(querySchema, input);
      const asOf = new Date().toISOString();
      const { project, taskOffset = 0 } = query;
      const projects = this.repos.adminProjects(asOf);
      if (project && !projects.some(item => item.project === project)) throw new TeamError("invalid");
      const { members, grants } = this.repos.access(true);
      const invitations = this.listInvitations(asOf);
      const tasks = project ? this.repos.taskHeads({ project }, taskOffset, 21) : [];
      const audit = this.repos.audit(query, 26);
      return {
        asOf, projects, members, grants, invitations,
        tasks: {
          items: tasks.slice(0, 20).map(row => this.adminTask(row, asOf)),
          nextOffset: tasks.length > 20 ? taskOffset + 20 : null,
        },
        audit: { items: audit.slice(0, 25), nextBefore: audit.length > 25 ? audit[24].id : null },
      };
    }));
  }

  adminAction(token: string, input: unknown): TeamAdminResult {
    return this.manage({ actor: "@admin", token }, input);
  }

  private manage(source: Source, input: unknown): TeamAdminResult {
    return this.audited<TeamAdminResult>(staged => {
      const { actor } = source;
      if (source.actor === "@admin") this.requireAdmin(source.token);
      const cmd = parse(actionSchema, input);
      const { action } = cmd;
      // 网页按打开表单时的快照比较，首次授权要求明确声明当前无授权。主机 CLI 仍是显式命令。
      if (actor === "@admin" && (action === "grant" || action === "ungrant")) {
        const role = this.repos.role(cmd.project, cmd.member);
        const version = role ? this.repos.grantVersion(cmd.project, cmd.member) : null;
        if ((!role && action === "ungrant") || cmd.expectedRole !== (role ?? null) || cmd.expectedGrant !== version)
          throw new TeamError("conflict");
      }
      const result = { ok: true } as const;
      switch (cmd.action) {
        case "project.add":
          if (!this.repos.addProject(cmd.project, cmd.name)) throw new TeamError("conflict");
          return { result, audit: { actor, action, project: cmd.project } };
        case "member.revoke":
          if (!this.repos.setToken(cmd.member, null)) throw new TeamError("invalid");
          this.releaseAssignments(staged, actor, cmd.member);
          return { result, audit: { actor, action, target: cmd.member } };
        case "grant":
          if (!this.repos.grant(cmd.project, cmd.member, cmd.role)) throw new TeamError("invalid");
          if (cmd.role === "reader") this.releaseAssignments(staged, actor, cmd.member, cmd.project);
          return { result, audit: { actor, action, project: cmd.project, target: cmd.member, role: cmd.role } };
        case "ungrant":
          if (!this.repos.ungrant(cmd.project, cmd.member)) throw new TeamError("invalid");
          this.releaseAssignments(staged, actor, cmd.member, cmd.project);
          return { result, audit: { actor, action, project: cmd.project, target: cmd.member } };
        case "invite.create": {
          const { project, member, role, ttlMinutes } = cmd;
          const now = new Date().toISOString();
          if (!this.repos.projectName(project)) throw new TeamError("invalid");
          if (this.repos.memberExists(member) || this.repos.hasOpenInvitation(member, now)) throw new TeamError("conflict");
          const expiresAt = new Date(Date.parse(now) + ttlMinutes * 60000).toISOString();
          const invite = { id: randomUUID(), project, member, role, expiresAt };
          const code = secret();
          this.repos.addInvitation(invite, digest(code));
          const audit = this.stageInvitation(staged, invite, "create", actor, now);
          return { result: { ok: true, invite: { ...invite, code } }, audit };
        }
        case "invite.revoke": {
          const now = new Date().toISOString();
          const invite = this.pendingInvitation({ id: cmd.id }, now);
          return { result, audit: this.stageInvitation(staged, invite, "revoke", actor, now) };
        }
      }
    });
  }

  addProject(project: string, name: string) {
    this.manage({ actor: "@host" }, { action: "project.add", project, name });
  }

  addMember(member: string): string {
    return this.audited(() => {
      const token = secret();
      if (!this.repos.addMember(parse(id, member), digest(token))) throw new TeamError("conflict");
      return { result: token, audit: { actor: "@host", action: "member.add", target: member } };
    });
  }

  rotate(member: string): string {
    return this.audited(() => {
      const token = secret();
      if (!this.repos.setToken(parse(id, member), digest(token))) throw new TeamError("invalid");
      return { result: token, audit: { actor: "@host", action: "member.rotate", target: member } };
    });
  }

  revoke(member: string) {
    this.manage({ actor: "@host" }, { action: "member.revoke", member });
  }

  grant(project: string, member: string, role: TeamRole) {
    this.manage({ actor: "@host" }, { action: "grant", project, member, role });
  }

  ungrant(project: string, member: string) {
    this.manage({ actor: "@host" }, { action: "ungrant", project, member });
  }

  access() {
    return safe(() => this.repos.read(() => this.repos.access()));
  }

  inviteCreate(input: TeamInviteInput): TeamInvitation & { code: string } {
    return this.manage({ actor: "@host" }, { ...parse(inviteInput, input), action: "invite.create" }).invite!;
  }

  inviteRevoke(id: string) {
    this.manage({ actor: "@host" }, { action: "invite.revoke", id });
  }

  private listInvitations(now: string): TeamInvitationSummary[] {
    return this.repos.invitations().map(row => ({ ...row.invitation, status: invitationStatus(row, now) }));
  }

  inviteList() {
    return safe(() => this.repos.read(() => this.listInvitations(new Date().toISOString())));
  }

  private pendingInvitation(filter: { id: string } | { hash: string }, now: string) {
    const [row] = this.repos.invitations(filter);
    if (!row || invitationStatus(row, now) !== "pending") throw new TeamError("invalid");
    return row.invitation;
  }

  invitePreview(code: string): TeamInvitation {
    return safe(() => this.repos.read(() =>
      this.pendingInvitation({ hash: digest(parse(secretFormat, code)) }, new Date().toISOString())));
  }

  inviteRedeem(code: string) {
    return this.audited(staged => {
      // 不能沿用预览结果。写锁内再次验证一次性凭证，绝不轮换已有成员的令牌。
      const now = new Date().toISOString();
      const invite = this.pendingInvitation({ hash: digest(parse(secretFormat, code)) }, now);
      const { project, member, role } = invite;
      const token = secret();
      if (!this.repos.addMember(member, digest(token))) throw new TeamError("invalid");
      if (!this.repos.grant(project, member, role)) throw new TeamError("invalid");
      return { result: { project, member, role, token }, audit: this.stageInvitation(staged, invite, "redeem", member, now) };
    });
  }

  private stageInvitation(staged: StagedFiles, invite: TeamInvitation, action: TeamInvitationEvent["action"],
    actor: string, createdAt: string): TeamAuditData {
    const { id, project, member, role, expiresAt } = invite;
    const event = { id, project, member, role, expiresAt, action, createdAt };
    const fileId = randomUUID();
    this.repos.appendInvitation(event, fileId);
    staged.add(join(this.dir, "invitations", fileId + ".json"), JSON.stringify(event) + "\n");
    return { actor, action: `invite.${action}`, project, target: member, role };
  }
}
