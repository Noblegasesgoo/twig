/** 领域模型：twig 各层共用的纯类型定义。 */

/**
 * 规范升级决策记录的保留功能标识：项目级升级决策统一归档在 features/规范升级/决策记录.md。
 * 保留 key——不建六件套、不进入功能队列/看板（rebuildFromArchive/listFeatures 均排除）。
 */
export const SPEC_UPGRADE_FEATURE_KEY = "规范升级";

/**
 * 档案存储位置：project = 档案随仓库走（默认，存 rootPath/archiveRoot）；
 * twig = 由 twig 集中托管（存 ~/.twig/archives/<id>-<slug>/archiveRoot，不进仓库）。
 * 两种形态下 archiveRoot/specFile 的相对结构与同步基线键完全一致，仅根目录不同。
 */
export type ArchiveLocation = "project" | "twig";

export const ARCHIVE_LOCATIONS = ["project", "twig"] as const;

/** 校验存储位置配置：非法值直接抛错并列出合法值，防笔误静默落回默认 */
export function assertArchiveLocation(location: string): ArchiveLocation {
  if (!(ARCHIVE_LOCATIONS as readonly string[]).includes(location)) {
    throw new Error(`非法档案存储位置：「${location}」；合法值：${ARCHIVE_LOCATIONS.join("/")}`);
  }
  return location as ArchiveLocation;
}

export interface Project {
  id: number;
  name: string;
  /** 仓库根目录绝对路径 */
  rootPath: string;
  /** 档案根目录（相对档案根），如 doc/development */
  archiveRoot: string;
  /** 规范文件相对档案根的路径 */
  specFile: string;
  /** 档案存储位置（缺省 project = 随仓库走） */
  archiveLocation: ArchiveLocation;
  createdAt: string;
}

/** 从当前功能到阻塞原因的依赖链。达到展示上限时显式标记。 */
export interface DependencyPath {
  kind: "missing" | "unfinished" | "cycle" | "limit";
  path: string[];
  status?: string;
}

export type NextAction = "continue" | "review" | "restart" | "clarify" | "blocked" | "held" | "done";

export interface Feature {
  id: number;
  projectId: number;
  key: string;
  title: string;
  status: string;
  mainSession: string;
  /** 任务类型：新需求/延续/变更/缺陷/重构/验证续作（见 TaskType） */
  taskType: string;
  /** 新需求临时分支名（<源分支>-<key>，分隔符见 branchService.FEATURE_BRANCH_SEPARATOR）；其他类型为当前分支记录 */
  branch: string;
  /** 依赖的功能 key 列表；任一依赖未「已完成」则本功能排队等待 */
  dependsOn: string[];
  updatedAt: string;
}

/** 任务类型常量（规范 §7）：新需求走临时分支规则，其余复用当前分支 */
export const TASK_TYPES = ["新需求", "延续", "变更", "缺陷", "重构", "验证续作"] as const;

/**
 * 功能状态机（写入侧合法值）：update-status 与 start-feature 排队登记只允许这些值。
 * 「未建档」只是列表展示的派生值，不允许写入。「排队中」由 start-feature 自动写入，
 * 也允许 update-status 显式恢复。
 */
export const FEATURE_STATUSES = ["待澄清", "待确认", "排队中", "开发中", "验证中", "阻塞", "已完成"] as const;

/** 校验任务类型：非法值（错字/任意值）直接抛错并列出合法值，防止静默落入"复用当前分支"绕过新需求临时分支规则 */
export function assertTaskType(type: string): void {
  if (!(TASK_TYPES as readonly string[]).includes(type)) {
    throw new Error(`非法任务类型：「${type}」；合法值：${TASK_TYPES.join("/")}`);
  }
}

/** 校验功能状态：非法值（错字/任意值）直接抛错并列出合法值，防止依赖判定按「已完成」精确匹配时被笔误卡死 */
export function assertFeatureStatus(status: string): void {
  if (!(FEATURE_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`非法状态值：「${status}」；合法值：${FEATURE_STATUSES.join("/")}`);
  }
}

/**
 * 校验功能 key（所有以 key 拼 features/<key> 路径的写入入口统一调用）：
 * 允许各文字体系的字母/数字（含中文官方场景）、连字符与下划线；
 * 拒绝空值、路径分隔符、点号、空白与控制字符——阻断 ../ 路径穿越写与绝对路径。
 */
export function assertFeatureKey(key: string): void {
  if (typeof key !== "string" || !/^[\p{L}\p{N}_-]+$/u.test(key)) {
    throw new Error(`功能 key 不合法：「${key}」；只允许中英文、数字、连字符与下划线（不允许路径分隔符、点号与空白）`);
  }
}

export function assertWorkKey(key: string): void {
  assertFeatureKey(key);
  if (key === SPEC_UPGRADE_FEATURE_KEY) throw new Error("规范升级是项目决策保留键，不可用作功能 key");
}

export interface SessionEntry {
  id: number;
  projectId: number;
  featureKey: string;
  seq: number;
  title: string;
  content: string;
  startedAt: string;
  endedAt: string | null;
}

export interface DecisionEntry {
  id: number;
  projectId: number;
  featureKey: string;
  seq: number;
  title: string;
  body: string;
  createdAt: string;
}

export interface SpecVersion {
  template: string | null;
  id: number;
  projectId: number;
  version: string;
  content: string;
  createdAt: string;
}

export interface UpgradeOptions {
  to?: string;
  template?: string;
  force?: boolean;
  dryRun?: boolean;
  plan?: string;
}

/** upgrade_spec 单项目升级结果 */
export interface SpecUpgradeResult {
  dryRun?: boolean;
  wouldUpgrade?: boolean;
  wouldSeed?: boolean;
  revive?: boolean;
  plan?: string;
  /** false = 模板未变或有未决冲突，未产生升级写入 */
  upgraded: boolean;
  /** 人类可读状态：已升级 / 已是最新 / 待人工裁决 / 已跳过 */
  status: string;
  fromVersion: string;
  /** 升级后的新版本号（upgraded=false 时为当前版本） */
  version: string;
  /** 物化的规范文件绝对路径（仅升级时） */
  specPath?: string;
  /** 自动追加的决策记录载体（仅升级时） */
  decisionPath?: string;
  decisionSeq?: number;
  /** 段落/条目级变更摘要（仅升级时） */
  summary?: string;
  /** true = 本次以 --force 覆盖了对规范文件的本地修改（决策记录正文已留痕） */
  localEditsOverridden?: boolean;
  /** 三方合并产生的冲突块数：0 = 全自动合并；>0 时规范文件含 <<<<<<< / >>>>>>> 标记、决策记录已留痕，需人工裁决 */
  conflictCount?: number;
  /** true = 规范文件曾被物化（有同步基线）后被本地删除，本次按「死文件不复活」不重建文件，仅库内版本递增 */
  deadFileSkipped?: boolean;
}

/** upgrade_spec 批量（--all）结果：逐项目独立成败，互不影响 */
export interface SpecUpgradeProjectResult {
  name: string;
  rootPath: string;
  ok: boolean;
  error?: string;
  result?: SpecUpgradeResult;
}

export type IssueLevel = "error" | "warn";

export interface HandoffIssue {
  level: IssueLevel;
  check: string;
  message: string;
}

export interface HandoffNote {
  progress: string;
  blockers: string;
  next: string;
  session?: string;
}

export interface DirtyFile {
  path: string;
  staged: string | null;
  unstaged: string | null;
  untracked: boolean;
  deleted: boolean;
  fingerprint: string;
}

export interface GitSnapshot {
  branch: string | null;
  head: string | null;
  dirty: DirtyFile[];
  problem?: string;
}

export interface HandoffFacts {
  spec: { version: string | null; path: string; digest: string | null };
  feature: {
    key: string; status: string; branch: string; mainSession: string;
    lock: { sessionId: string; acquiredAt: string; stale: boolean } | null;
    dependsOn: string[]; blockedBy: string[]; onDisk: boolean;
  };
  git: GitSnapshot;
  checklist: { text: string; checked: boolean; line: number }[] | null;
  decisions: { seq: number; title: string; line: number }[] | null;
  quality: {
    configured: boolean | null;
    ok: boolean | null;
    createdAt: string | null;
    evidence: QualityEvidence | null;
  };
}

export interface HandoffReport {
  evidence?: QualityEvidence;
  project: string;
  checkedAt: string;
  ok: boolean;
  errors: number;
  warnings: number;
  issues: HandoffIssue[];
}

/** 僵尸锁阈值默认值（小时）：主处理锁持有超过该时长即视为疑似持有者失联 */
export const STALE_LOCK_HOURS_DEFAULT = 24;

/** 解析僵尸锁阈值：配置缺失/非正数回退默认值 */
export function resolveStaleLockHours(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : STALE_LOCK_HOURS_DEFAULT;
}

/** 仓库内 .twig.json 的项目配置（随仓库走，便于多人/多机共享路径映射；旧文件名 .devguard.json 仍兼容读取） */
export interface ProjectFile {
  name: string;
  archiveRoot: string;
  specFile: string;
  /** 档案存储位置（可选，默认 project = 随仓库走；twig = 集中托管在 ~/.twig/archives/） */
  archiveLocation?: ArchiveLocation;
  /** 质量命令（可选），如 { "test": "mvn test", "build": "mvn package" }；值为完整 shell 命令行，在仓库根执行 */
  qualityCommands?: Record<string, string>;
  /** 单条质量命令超时秒数（可选，默认 600 = 10 分钟） */
  qualityTimeoutSeconds?: number;
  /** 僵尸锁阈值（小时，可选）：主处理锁持有超过该时长，check/status/看板给出持有者失联提示；缺省 24 */
  staleLockHours?: number;
}

/** 单条质量命令的执行结果（run_quality 产物，JSON 存 quality_runs.summary） */
export interface QualityEvidence {
  state: "current" | "stale" | "unknown";
  message: string;
}

export interface QualityFingerprint {
  config: string;
  source?: string;
  problem?: string;
}

export interface QualityCommandResult {
  fingerprint?: QualityFingerprint;
  name: string;
  command: string;
  /** 进程退出码；超时/启动失败为 null */
  exitCode: number | null;
  /** 是否触发超时保护被强杀 */
  timedOut: boolean;
  durationMs: number;
  /** 输出尾部摘要（最后若干行，作为证据留痕） */
  outputTail: string;
}

/** run_quality 一次执行的完整报告 */
export interface QualityRunReport {
  evidence?: QualityEvidence;
  configured: boolean;
  ok: boolean;
  results: QualityCommandResult[];
  startedAt: string;
  finishedAt: string;
}

export const SIX_FILES = [
  "功能契约.md",
  "当前进度.md",
  "需求与方案.md",
  "决策记录.md",
  "会话记录.md",
  "验收清单.md",
] as const;

export type SixFile = (typeof SIX_FILES)[number];

/** 单项目可移植记录。项目 id 由目标库分配，交接按功能与会话序号关联。 */
export type ProjectRecords = {
  features: { key: string; title: string; status: string; main_session: string; updated_at: string;
    task_type: string; branch: string; depends_on: string }[];
  sessions: { feature_key: string; seq: number; title: string; content: string; started_at: string; ended_at: string | null }[];
  decisions: { feature_key: string; seq: number; title: string; body: string; created_at: string }[];
  spec_versions: { version: string; content: string; created_at: string; template_content: string | null }[];
  file_sync: { path: string; hash: string; updated_at: string }[];
  archive_copies: { path: string; hash: string }[];
  handoff_runs: { ok: number; report: string; created_at: string }[];
  quality_runs: { ok: number; summary: string; created_at: string }[];
  handoffs: { feature_key: string; seq: number; note: string; facts: string }[];
};

export type DecisionQuery = { key?: string; id?: string; search?: string };

export function checkSession(key: string, session: string) {
  assertWorkKey(key);
  assertSessionId(session);
}

export function assertSessionId(session: string) {
  if (typeof session !== "string" || !session || session !== session.trim() || /[\x00-\x1f\x7f]/.test(session)) {
    throw new Error("请填写有效会话 ID，不能含首尾空格或控制字符");
  }
}

/** 团队服务独立部署。只共享显式发布的记录，不携带本机路径和会话。 */
export type TeamKind = "spec" | "decision" | "progress" | "handoff";
export type TeamCapability = "tasks" | "plans" | "records" | "memory" | "messages" | "sources";
export interface TeamPermissions {
  project: string;
  member: string;
  role: TeamRole;
  revision: number;
  denied: TeamCapability[];
  effective: TeamCapability[];
}

export type TeamRole = "reader" | "editor";
export interface TeamProject {
  project: string;
  name: string;
}

export interface TeamAccess {
  projects: TeamProject[];
  members: { member: string; active: boolean }[];
  grants: { project: string; member: string; role: TeamRole }[];
}

export interface TeamContextInput {
  project: string;
  kind?: TeamKind;
  key?: string;
  offset?: number;
  limit?: number;
}

export interface TeamHistoryInput extends TeamContextInput {
  kind: TeamKind;
  key: string;
}

export interface TeamPublishInput {
  project: string;
  kind: TeamKind;
  key: string;
  content: string;
  expectedRevision: number;
}

export interface TeamRecord extends Omit<TeamPublishInput, "expectedRevision"> {
  revision: number;
  author: string;
  createdAt: string;
}

/** Reserved record types. Only reviewed knowledge and effective policy reach readers. */
export type TeamLibraryKind = "knowledge" | "policy" | "proposal" | "gate" | "experience" | "governance" | "capture"
  | "message" | "receipt" | "unread" | "subscription" | "handoff_request" | "plan" | "permissions" | "delivery"
  | "archive" | "run";
export type TeamStoredRecord = Omit<TeamRecord, "kind"> & { kind: TeamKind | TeamLibraryKind };

export interface TeamRun {
  project: string;
  key: string;
  revision: number;
  runId: string;
  member: string;
  session: string;
  step: "plan" | "code" | "test" | "build" | "review" | "other";
  state: "running" | "succeeded" | "failed" | "cancelled" | "stale";
  startedAt: string;
  updatedAt: string;
  exitCode?: number;
}

export interface TeamRunPage {
  project: string;
  asOf: string;
  items: TeamRun[];
  nextOffset: number | null;
}

export interface TeamArchiveEntry {
  key: string;
  title: string;
  status: typeof FEATURE_STATUSES[number];
  revision: number;
  author: string;
  createdAt: string;
}
export interface TeamArchive extends TeamArchiveEntry {
  project: string;
  documents: Record<"requirements" | "contract" | "progress" | "decisions" | "checklist" | "sessions", string>;
}
export interface TeamArchivePage {
  items: TeamArchiveEntry[];
  nextOffset: number | null;
}
export interface TeamArchiveIndex extends TeamArchivePage {
  project: string;
  spec: TeamRecord | null;
}

export type ArchiveField = "title" | "status" | keyof TeamArchive["documents"];
export interface TeamArchiveHistory {
  items: (TeamArchiveEntry & { changed: ArchiveField[] })[];
  nextBefore: number | null;
}

/** Admin reads one project snapshot. Document bodies are fetched only on drill-down. */
export type TeamAdminArchives = { asOf: string } & (TeamArchiveIndex | {
  project: string;
  archive: TeamArchive;
  compare: TeamArchive | null;
  latestRevision: number;
  history: TeamArchiveHistory;
});

/** A single read snapshot. The write hint never grants a task lease or permission to edit code. */
export interface TeamFeatureContext extends Pick<TeamStart, "project" | "role" | "member" | "asOf" |
  "memories" | "featureMemories" | "changeCursor"> {
  key: string;
  permissions: TeamPermissions;
  policy: TeamPolicy;
  spec: TeamRecord | null;
  archive: TeamArchive | null;
  run: TeamRun | null;
  task: TeamTask | null;
  progress: TeamRecord | null;
  handoff: TeamRecord | null;
  write: {
    mode: "read_only" | "create" | "update" | "lease_required" | "claim_required" | "blocked";
    expectedRevision: number;
  };
}
export interface TeamKnowledge {
  kind: "stack" | "rule" | "archive" | "api" | "table" | "impact";
  repo: string;
  source: string;
  title: string;
  summary: string;
}
export interface TeamPolicy {
  revision: number;
  requireScope: boolean;
  requireReview: boolean;
  repositories: string[];
  standard: string;
  overrides: { repo: string; standard: string }[];
}
export interface TeamKnowledgePage {
  items: (TeamKnowledge & Pick<TeamRecord, "key" | "revision" | "createdAt">)[];
  nextOffset: number | null;
  policy: TeamPolicy;
}

export interface TeamPage {
  items: TeamRecord[];
  nextOffset: number | null;
}

/** 个人记忆也属于项目，归属成员只能从令牌推导。 */
export type TeamMemoryScope = "project" | "feature" | "personal";

export interface TeamMemoryKey {
  project: string;
  scope: TeamMemoryScope;
  feature?: string;
  key: string;
}

export interface TeamMemoryWriteInput extends TeamMemoryKey {
  content?: string;
  source?: string;
  expectedRevision: number;
  expiresAt?: string;
  reason?: string;
  invalidate?: boolean;
}

export interface TeamMemorySearchInput {
  project: string;
  scope?: TeamMemoryScope;
  feature?: string;
  query?: string;
  includeInactive?: boolean;
  before?: { key: string; revision: number };
  offset?: number;
  limit?: number;
}

export interface TeamMemoryHistoryInput extends TeamMemoryKey {
  offset?: number;
  limit?: number;
}

export interface TeamMemoryRecord extends TeamMemoryKey {
  content: string;
  source: string;
  expiresAt?: string;
  reason?: string;
  revision: number;
  author: string;
  createdAt: string;
  status: "active" | "expired" | "invalidated";
}

export interface TeamMemoryPage {
  items: TeamMemoryRecord[];
  nextOffset: number | null;
}

/** 作废是永久事件，过期则按每次读取的时间计算。 */
export type TeamMemoryEvent = Omit<TeamMemoryRecord, "status"> & { invalidated: boolean };

export type TeamTaskAction = "create" | "claim" | "renew" | "progress" | "release" | "handoff" | "complete";

export interface TeamTaskWriteInput {
  project: string;
  key: string;
  action: TeamTaskAction;
  expectedRevision: number;
  title?: string;
  dependsOn?: string[];
  scope?: string[];
  session?: string;
  lease?: string;
  ttlSeconds?: number;
  progress?: string;
  to?: string;
}

export interface TeamTaskCheckInput {
  project: string;
  key: string;
  scope?: string[];
}

export interface TeamScopeConflict {
  key: string;
  owner: string;
  expiresAt: string;
  path: string;
}

export interface TeamTaskCheck {
  key: string;
  revision: number;
  state: TeamTask["state"];
  scope: string[];
  blockedBy: string[];
  conflicts: TeamScopeConflict[];
  hasMoreConflicts: boolean;
  scopeAllowed?: boolean;
  review?: "pending" | "approved" | "rejected" | "stale";
  canClaim: boolean;
}

export interface TeamEditCheckInput {
  project: string;
  key: string;
  scope: string[];
  session: string;
  lease?: string;
}

export interface TeamEditCheck extends TeamTaskCheck {
  canEdit: boolean;
  scopeAllowed: boolean;
  uncovered: string[];
  hasUnscopedLeases: boolean;
  owner?: string;
  expiresAt?: string;
  leaseValid: boolean;
}

export interface TeamAutoClaimInput {
  project: string;
  session: string;
  optIn: true;
  plan?: { key: string; planHash: string };
  candidates: { key: string; expectedRevision: number; scope: string[] }[];
  ttlSeconds?: number;
}

export interface TeamTaskListInput {
  project: string;
  key?: string;
  mine?: boolean;
  before?: number;
  offset?: number;
  limit?: number;
}

export interface TeamTaskEventsInput {
  project: string;
  after?: number;
  limit?: number;
}

export interface TeamTask {
  project: string;
  key: string;
  title: string;
  revision: number;
  state: "todo" | "blocked" | "active" | "handoff" | "done";
  dependsOn: string[];
  blockedBy: string[];
  author: string;
  createdAt: string;
  owner?: string;
  scope?: string[];
  session?: string;
  expiresAt?: string;
  progressRevision?: number;
  progress?: string;
  to?: string;
}

export interface TeamTaskEvent extends TeamTask {
  cursor: number;
  action: TeamTaskAction;
  unblocked: string[];
}

export type TeamTaskResult = TeamTask & { lease?: string };
export type TeamTaskPage = { items: TeamTask[]; nextOffset: number | null };
export type TeamMyTasksPage = { items: TeamTask[]; nextBefore: number | null };
export type TeamTaskEvents = { items: TeamTaskEvent[]; nextCursor: number; hasMore: boolean };
export type TeamTaskHead = { event: TeamTaskEvent; assigned: boolean; blockers: string[] };
export type TeamTaskDependency = { key: string; done: boolean; dependents: number };

export interface TeamInviteInput {
  project: string;
  member: string;
  role: TeamRole;
  ttlMinutes: number;
}

export interface TeamInvitation {
  id: string;
  project: string;
  member: string;
  role: TeamRole;
  expiresAt: string;
}

export interface TeamInvitationEvent extends TeamInvitation {
  action: "create" | "redeem" | "revoke";
  createdAt: string;
}

export interface TeamInvitationState {
  invitation: TeamInvitation;
  terminal: "redeem" | "revoke" | null;
  occupied: boolean;
}

export type TeamInvitationSummary = TeamInvitation & {
  status: "pending" | "redeemed" | "revoked" | "expired" | "conflict";
};

export interface TeamStartInput {
  project: string;
  feature?: string;
}

export interface TeamChangesInput {
  project: string;
  after?: string | null;
  limit?: number;
}

/** 仅返回事件的定位信息。正文、有效性和当前指派需按键重新查询。 */
export type TeamChange = Pick<TeamRecord, "key" | "author" | "revision" | "createdAt"> & {
  cursor: string;
} & (
  | { type: "record"; kind: TeamKind | TeamLibraryKind }
  | { type: "memory"; scope: "project" | "feature"; feature?: string; action: "write" | "invalidate"; expiresAt?: string }
  | { type: "task"; action: TeamTaskAction; taskCursor: number; to?: string; unblocked: string[] }
);

export interface TeamChanges {
  items: TeamChange[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface TeamExperience {
  key: string;
  revision: number;
  category: "pitfall" | "practice" | "decision";
  title: string;
  content: string;
  source: string;
  task: string;
  taskRevision: number;
  author: string;
  expiresAt: string;
  score: number;
  breakdown: string[];
}

export interface TeamExperiencePage {
  items: TeamExperience[];
  nextOffset: number | null;
}

export interface TeamMessage {
  id: string;
  from: string;
  to: string;
  content: string;
  createdAt: string;
  readAt: string | null;
  feature?: string;
  agent?: string;
  replyTo?: string;
}

export interface TeamMessagePage {
  items: TeamMessage[];
  nextBefore: string | null;
}

export interface TeamHandoffRequest {
  id: string;
  project: string;
  key: string;
  taskRevision: number;
  requester: string;
  owner: string;
  reason?: string;
  createdAt: string;
  expiresAt: string;
  status: "pending" | "cancelled" | "declined" | "accepted" | "stale";
  resolvedAt?: string;
  handoffRevision?: number;
}

export interface TeamHandoffRequestPage {
  items: TeamHandoffRequest[];
  nextBefore: string | null;
}

export interface TeamHandoffRequestRow {
  key: string;
  author: string;
  content: string;
  createdAt: string;
  resolution: string | null;
  resolved_at: string | null;
  active_revision: number | null;
}

export interface TeamSubscription {
  name: string;
  types: TeamChange["type"][];
  feature?: string;
  revision: number;
  after: string | null;
}

export interface TeamSubscriptionEvents extends TeamChanges {
  name: string;
  revision: number;
  after: string | null;
}

export interface TeamStart extends TeamProject {
  archives?: TeamArchivePage;
  permissions?: TeamPermissions;
  messageCenter?: { unread: number; subscriptions: number };
  experiences?: TeamExperiencePage & { ttlDays: number; guidance: string };
  knowledge: TeamKnowledgePage;
  member: string;
  role: TeamRole;
  asOf: string;
  specs: TeamPage;
  decisions: TeamPage;
  progress: TeamPage;
  handoffs: TeamPage;
  memories: TeamMemoryPage;
  featureMemories: TeamMemoryPage;
  tasks: TeamTaskPage;
  myTasks: TeamMyTasksPage;
  changeCursor: string | null;
  cursor: number;
}

export type TeamAuditAction = "delivery.confirm" | "delivery.revoke"
  | "run.start" | "run.succeed" | "run.fail" | "run.cancel"
  | "permissions.update" | "permissions.reset" | "permissions.tasks_revoked"
  | "admin.rotate" | "admin.revoke" | "project.add" | "member.add" | "member.rotate"
  | "member.revoke" | "grant" | "ungrant" | "invite.create" | "invite.revoke" | "invite.redeem"
  | "knowledge.import" | "knowledge.retire" | "policy.update" | "spec.propose" | "spec.approve" | "spec.reject" | "gate.review"
  | "record.publish" | "memory.write" | "memory.invalidate" | `task.${TeamTaskAction}`
  | `experience.${"policy" | "capture" | "skip" | "publish" | "reject" | "merge" | "retire" | "revalidate" | "rollback"}`
  | `${"source" | "secret"}.${"create" | "rotate" | "revoke"}`
  | "source.authorize" | "source.catalog" | "source.read";

export interface TeamAuditEntry {
  id: number;
  createdAt: string;
  actor: string;
  action: TeamAuditAction;
  project?: string;
  target?: string;
  role?: TeamRole;
  revision?: number;
}

export type TeamAuditData = Omit<TeamAuditEntry, "id" | "createdAt">;
export interface TeamAdminQuery {
  project?: string;
  actor?: string;
  before?: number;
  taskOffset?: number;
}

export interface TeamAdminProject extends TeamProject {
  memberCount: number;
  recordCount: number;
  memoryCount: number;
  tasks: Record<TeamTask["state"], number>;
}

export type TeamAdminTask = Pick<TeamTask,
  "key" | "title" | "revision" | "state" | "owner" | "scope" | "expiresAt" | "progressRevision" | "to" | "blockedBy" | "progress" | "author" | "createdAt">;

export interface TeamAdminOverview extends Omit<TeamAccess, "projects" | "grants"> {
  grants: (TeamAccess["grants"][number] & { grantVersion: number })[];
  asOf: string;
  projects: TeamAdminProject[];
  invitations: TeamInvitationSummary[];
  tasks: { items: TeamAdminTask[]; nextOffset: number | null };
  audit: { items: TeamAuditEntry[]; nextBefore: number | null };
}

export type TeamAdminResult = { ok: true; invite?: TeamInvitation & { code: string } };

export interface TeamReportQuery {
  project: string;
  actor?: string;
  action?: TeamAuditAction;
  from?: string;
  until?: string;
  before?: number;
  limit?: number;
}

export interface TeamReportFlow {
  claims: number;
  completions: number;
  handoffs: number;
}

export interface TeamReport {
  project: string;
  asOf: string;
  tasks: TeamAdminProject["tasks"];
  flow: TeamReportFlow;
  members: (TeamReportFlow & { member: string; active: number; pendingHandoffs: number })[];
  audit: TeamAdminOverview["audit"];
  actions: TeamAuditAction[];
}

export interface TeamDeliveryTask extends Pick<TeamTask,
  "key" | "title" | "state" | "revision" | "dependsOn" | "blockedBy" | "owner" | "to" | "author" | "createdAt" | "progress"> {
  scope: string[];
  review: "none" | "approved" | "rejected" | "stale";
  reviewRevision: number;
  evidence?: string;
  progressRecord?: Pick<TeamRecord, "revision" | "author" | "createdAt" | "content">;
}

export interface TeamDeliveryEvent {
  revision: number;
  action: "confirm" | "revoke";
  createdAt: string;
  snapshot: string;
  note?: string;
}

export interface TeamDeliveryDetail {
  project: string;
  key: string;
  title: string;
  kind: "plan" | "task";
  asOf: string;
  status: "in_progress" | "ready" | "confirmed" | "revoked";
  revision: number;
  snapshot: string;
  canConfirm: boolean;
  canRevoke: boolean;
  policyRevision: number;
  requireReview: boolean;
  rulesChanged: boolean;
  tasks: TeamDeliveryTask[];
  dependencies: { key: string; revision: number; done: boolean }[];
  history: TeamDeliveryEvent[];
  hasMoreHistory: boolean;
}

export interface TeamDeliveryRow {
  event: TeamTaskEvent;
  assigned: boolean;
  previous?: TeamTaskEvent;
  reviewRevision: number;
  reviewContent: string | null;
  progressRecord?: TeamDeliveryTask["progressRecord"];
}

export type TeamWorkbenchStage = Exclude<TeamTask["state"], "done"> | "review" | "ready" | "confirmed" | "revoked";
export interface TeamWorkbenchPage {
  project: string;
  asOf: string;
  policyRevision: number;
  requireReview: boolean;
  specStamp: string | null;
  counts: Record<TeamWorkbenchStage, number>;
  pending: { proposals: number; experiences: number };
  items: (TeamAdminTask & {
    run: Omit<TeamRun, "session" | "runId"> | null;
    stage: TeamWorkbenchStage;
    kind: "plan" | "task";
    scopeAllowed: boolean;
    gate?: { revision: number; approve: boolean; stale: boolean; taskRevision: number; policyRevision: number; evidence: string };
  })[];
  nextOffset: number | null;
  total: number;
}
