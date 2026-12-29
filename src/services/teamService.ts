import { permissionView, permitted, requirePermission } from "./teamPermissions.js";
import type { BriefItem } from "../domain/brief.js";
import { briefTerm, packBrief } from "./brief.js";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { archiveInputs, archivePage, archiveWriteMode, readArchive, readArchiveIndex, readSnapshot, revisionPage, saveArchive } from "./teamArchive.js";
import type {
  TeamArchive, TeamArchiveIndex, TeamArchiveHistory, TeamFeatureContext, TeamStoredRecord,
  TeamAutoClaimInput, TeamEditCheck, TeamEditCheckInput,
  TeamContextInput, TeamHistoryInput, TeamPage, TeamPublishInput, TeamRecord, TeamTaskEvent,
  TeamMemoryEvent, TeamMemoryHistoryInput, TeamMemoryPage, TeamMemoryRecord, TeamMemorySearchInput,
  TeamMemoryWriteInput, TeamTaskEvents, TeamTaskEventsInput, TeamTaskListInput, TeamTaskPage, TeamMyTasksPage,
  TeamTaskCheck, TeamTaskCheckInput, TeamTaskResult, TeamTaskWriteInput, TeamStart, TeamStartInput, TeamChanges, TeamChangesInput,
} from "../domain/types.js";
import { editInputs, selectClaim } from "./teamEdit.js";
import { checkPrivateText } from "./teamMessages.js";
import { scopeConflicts, taskScope, uncoveredPaths } from "./teamScopes.js";
import { claimable, currentTask, validTaskCommand, verifiedLease, writeTask } from "./teamTasks.js";
import { teamDatabaseConfig } from "../storage/teamConnection.js";
import { TeamRepositories, TeamUpgradeRequired } from "../storage/repositories.js";
import { checkedPath } from "./dataPaths.js";
import { TeamError, safe, parse, id, key, nonblank, digest, rejectCredential } from "./teamAdmin.js";
import { TeamWorkbench } from "./teamWorkbench.js";
import { latestRuns, reportRun, runInputs } from "./teamRuns.js";
import type { TeamRun, TeamRunPage } from "../domain/types.js";
import { recoverTeamFiles } from "./teamWrites.js";
import { teamReadiness, type TeamStorageIdentity } from "./teamReadiness.js";

export { TeamError };
const kind = z.enum(["spec", "decision", "progress", "handoff"]);
const index = z.int().nonnegative();
const page = {
  offset: index.optional().describe("从 0 开始，翻页传上次的 nextOffset"),
  limit: z.int().min(1).max(20).optional().describe("每页条数，默认 10"),
};
const scope = z.enum(["project", "feature", "personal"]);
const feature = key.optional().describe("功能标识，与任务、进度和交接的 key 一致，仅在 feature 层使用");
const memoryKey = { project: id, scope, feature, key };
const validScope = (value: { scope: string; feature?: string }) =>
  (value.scope === "feature") === (value.feature !== undefined);
// 入库统一为四位年份、毫秒精度的 UTC 时间，保证 SQL 与服务按同一顺序比较。
const expiry = z.iso.datetime({ offset: true }).max(40).refine(value =>
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().length === 24);

export const teamInputs = {
  brief: z.strictObject({ project: id, task: key, budget: z.int().min(1024).max(32768).optional(),
    query: briefTerm.optional() }),
  start: z.strictObject({ project: id, feature: feature.describe("可选，按 key 限定进度、交接、任务和对应的功能记忆") }),
  context: z.strictObject({ project: id, kind: kind.optional(), key: key.optional(), ...page }),
  history: z.strictObject({ project: id, kind, key, ...page }),
  publish: z.strictObject({
    project: id, kind, key, content: nonblank(16384),
    expectedRevision: index.describe("新建传 0，更新传 team_context 返回的当前 revision"),
  }),
  memoryWrite: z.strictObject({
    ...memoryKey,
    content: nonblank(16384).optional().describe("正文，作废时可省略"),
    source: nonblank(2048).optional().describe("出处或引用，作废时可省略"),
    expectedRevision: index.describe("新建传 0，修改或作废传当前版本号"),
    expiresAt: expiry.optional().describe("含时区的 ISO 时间，正常写入省略表示长期有效"),
    reason: nonblank(2048).optional().describe("变更原因，作废时必填"),
    invalidate: z.boolean().optional(),
  }).refine(validScope).refine(value => value.invalidate
    ? value.reason !== undefined
    : value.content !== undefined && value.source !== undefined),
  memorySearch: z.strictObject({
    project: id, scope: scope.optional(), feature, query: nonblank(256).optional(),
    before: z.strictObject({ key, revision: z.int().positive() }).optional()
      .describe("同一项目或功能范围内从上一页末条的 key 和 revision 继续，不能与 offset 同用"),
    includeInactive: z.boolean().optional().describe("同时返回已过期和已作废的最新版本"), ...page,
  }).refine(value => !value.feature || !value.scope || value.scope === "feature")
    .refine(value => !value.before || (value.offset === undefined &&
      (value.scope === "project" || (value.scope === "feature" && !!value.feature)))),
  memoryHistory: z.strictObject({ ...memoryKey, ...page }).refine(validScope),
  ...editInputs,
  taskCheck: z.strictObject({ project: id, key, scope: taskScope.optional() }),
  taskWrite: z.strictObject({
    project: id, key, action: z.enum(["create", "claim", "renew", "progress", "release", "handoff", "complete"]),
    expectedRevision: index.describe("创建传 0，其他动作传最新版本号"),
    title: nonblank(256).optional().describe("创建必填"),
    dependsOn: z.array(key).max(32).optional().describe("仅创建时可指定同项目的已有任务"),
    scope: taskScope.optional(),
    session: key.optional().describe("领取时必填，须使用可共享的会话标识"),
    lease: nonblank(128).optional().describe("除创建、领取外必填。不得写入进度或其他共享字段"),
    ttlSeconds: z.int().min(30).max(3600).optional().describe("领取或续租时可设，默认 900 秒"),
    progress: nonblank(4096).optional().describe("更新进度和交接必填，释放或完成时可选"),
    to: id.optional().describe("交接必填，须为同项目另一位编辑"),
  }).refine(validTaskCommand),
  taskList: z.strictObject({
    project: id, key: key.optional(), limit: page.limit,
    mine: z.boolean().optional().describe("仅返回本人有效领取及交给本人的待接手任务"),
    before: z.int().positive().optional().describe("仅 mine=true 使用，续查传上页 nextBefore"),
    offset: index.optional().describe("仅普通任务列表使用，续查传上页 nextOffset"),
  }).refine(value => value.mine ? value.offset === undefined : value.before === undefined),
  taskEvents: z.strictObject({ project: id, after: index.optional(), limit: page.limit }),
  changes: z.strictObject({
    project: id,
    after: z.string().regex(/^[0-9a-f]{32}$/).nullish()
      .describe("上次处理完的 nextCursor 或初次快照的 changeCursor。省略或传 null 从启用变更记录时开始"),
    limit: page.limit,
  }),
};

function memoryRecord({ invalidated, ...event }: TeamMemoryEvent, now: string): TeamMemoryRecord {
  const expired = event.expiresAt !== undefined && event.expiresAt <= now;
  return { ...event, status: invalidated ? "invalidated" : expired ? "expired" : "active" };
}

export class TeamService extends TeamWorkbench {
  protected readonly storageIdentity: TeamStorageIdentity;

  readiness() { return teamReadiness(this.repos, this.dir, this.storageIdentity); }

  adminReadiness(token: string, input: unknown) {
    safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      parse(z.strictObject({}), input);
    }));
    return this.readiness();
  }

  protected readonly repos: TeamRepositories;
  protected readonly dir: string;

  constructor(dataDir: string) {
    super();
    if (!dataDir?.trim()) throw new TeamError("invalid");
    this.dir = safe(() => checkedPath(dataDir));
    const config = teamDatabaseConfig();
    this.storageIdentity = safe(() => {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      return { directory: lstatSync(this.dir, { bigint: true }) };
    });
    this.repos = safe(() => {
      if (config) {
        try {
          const repos = new TeamRepositories(config);
          try { recoverTeamFiles(repos, this.dir, this.storageIdentity); }
          catch (error) { repos.close(); throw error; }
          return repos;
        }
        catch (error) {
          if (error instanceof TeamUpgradeRequired) throw new TeamError("upgrade_required");
          throw error;
        }
      }
      const file = checkedPath(join(this.dir, "team.db"));
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (st && (!st.isFile() || st.nlink !== 1)) throw new TeamError("internal");
      closeSync(openSync(file, "a", 0o600));
      this.storageIdentity.database = lstatSync(file, { bigint: true });
      return new TeamRepositories(file);
    });
  }

  close() {
    safe(() => this.repos.close());
  }

  authenticate(token: string): string | null {
    if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
    return safe(() => this.repos.authenticate(digest(token)));
  }

  protected member(token: string) {
    const member = this.authenticate(token);
    if (!member) throw new TeamError("unauthorized");
    return member;
  }

  projects(token: string) {
    return safe(() => this.repos.read(() => this.repos.projects(this.member(token))));
  }

  brief(token: string, input: unknown) {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, task: key, budget, query } = parse(teamInputs.brief, input);
      const { task, role, policy, now, check, access } = this.inspectTask(member, { project, key });
      if (query) checkPrivateText(token, query);
      const items: BriefItem[] = [];
      let truncated = check.hasMoreConflicts, incompleteRules = false;
      const limit = 20;
      const page = <T>(rows: T[], rules = false) => {
        if (rows.length > limit) {
          truncated = true;
          if (rules) incompleteRules = true;
        }
        return rows.slice(0, limit);
      };
      const { state, title, owner, dependsOn, blockedBy, scope, to } = task;
      const { scopeAllowed, review, conflicts } = check;
      items.push({ kind: "task", key, source: "team_task_check", revision: task.revision,
        text: [state + " " + title, owner && "负责人 " + owner, to && "交给 " + to,
          blockedBy.length && "阻塞 " + blockedBy.join(", "), scopeAllowed === false && "范围不合规",
          review && "审核 " + review, conflicts.length && "存在范围冲突，请复查 team_task_check",
          dependsOn.length && "依赖 " + dependsOn.join(", "), scope?.length && "范围 " + scope.join(", ")]
          .filter(Boolean).join("\n") });
      if (task.progress) items.push({ kind: "progress", key, source: "team_task_list",
        revision: task.progressRevision ?? task.revision, text: task.progress });

      if (policy.revision) {
        const aliases = new Set(scope?.map(path => path.split("/")[0]));
        const { requireScope, requireReview, repositories, standard, revision } = policy;
        items.push({ kind: "policy", key: "settings", source: "team_knowledge", revision, required: true,
          text: JSON.stringify({ requireScope, requireReview, repositories }) + "\n" + standard });
        for (const rule of policy.overrides) {
          if (!aliases.size || aliases.has(rule.repo)) items.push({ kind: "policy", key: rule.repo,
            source: "team_knowledge", revision, required: true, text: rule.standard });
        }
      }
      const records = (kind: TeamRecord["kind"], id?: string) => {
        const rows = this.repos.records({ project, kind, key: id }, true, 0, limit + 1);
        for (const row of page(rows, kind === "spec")) items.push({ kind, key: row.key,
          source: "team_context", revision: row.revision, text: row.content, required: kind === "spec" });
        return rows.length;
      };
      if (!records("spec") && !policy.revision) incompleteRules = true;
      records("progress", key);
      records("handoff", key);
      records("decision", key);
      records("decision");

      // Keep the normal candidates even for a query. A targeted second page can recover older hits.
      for (const term of [query?.trim() || key, undefined]) {
        for (const level of ["feature", "project"] as const) {
          const rows = this.repos.memories({ project, scope: level, feature: level === "feature" ? key : undefined,
            query: term }, member, now, 0, limit + 1);
          for (const row of page(rows)) items.push({ kind: level === "feature" ? "featureMemory" : "memory",
            key: row.key, source: row.source, revision: row.revision, text: row.content });
        }
        const knowledge = this.knowledgePage({ project, query: term, limit });
        if (knowledge.nextOffset !== null) truncated = true;
        for (const row of knowledge.items) items.push({ kind: "knowledge", key: row.key, revision: row.revision,
          source: row.repo + "/" + row.source, text: row.title + "\n" + row.summary });
      }
      const { experiences } = this.experienceContext(project, access.effective.includes("tasks") ? role : "reader", now, access.effective.includes("memory"));
      if (experiences) {
        const relevant = experiences.nextOffset === null ? [] :
          this.published({ project, ...(query ? { query: query.trim() } : { task: key }), limit: 5 }, now).items;
        if (experiences.nextOffset !== null) truncated = true;
        for (const row of [...relevant, ...experiences.items]) items.push({ kind: "experience", key: row.key, revision: row.revision,
          source: row.source, text: row.title + "\n" + row.content });
      }
      const brief = packBrief({ project, task: key, items, query, budget, incompleteRules, truncated });
      if (JSON.stringify(brief).includes(token)) throw new TeamError("invalid");
      return brief;
    }));
  }

  start(token: string, input: TeamStartInput): TeamStart {
    // 一次权限检查、一个读取快照与同一个时间点。事件轮询从该快照末尾接续。
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, feature } = parse(teamInputs.start, input);
      const role = this.repos.role(project, member);
      if (!role) throw new TeamError("forbidden");
      const name = this.repos.projectName(project);
      if (!name) throw new TeamError("internal");
      const asOf = new Date().toISOString();
      const limit = 5;
      const page = <T>(rows: T[]) => ({ items: rows.slice(0, limit), nextOffset: rows.length > limit ? limit : null });
      const records = (kind: TeamRecord["kind"], key?: string) =>
        page(this.repos.records({ project, kind, key }, true, 0, limit + 1));
      const memories = (key?: string) => this.sharedMemoryPage(project, member, asOf, limit, key);
      const access = permissionView(this.repos, project, member, role);
      const unread = this.unreadMessages(project, member);
      const subscriptions = this.subscriptionCount(project, member);
      return {
        project, name, member, role, asOf,
        archives: archivePage(this.repos, project, 0, limit, feature),
        ...(access.revision && { permissions: access }),
        ...(unread || subscriptions ? { messageCenter: { unread, subscriptions } } : {}),
        ...this.experienceContext(project, access.effective.includes("tasks") ? role : "reader", asOf, access.effective.includes("memory")),
        knowledge: this.knowledgePage({ project, limit }),
        specs: records("spec"), decisions: records("decision"),
        progress: records("progress", feature), handoffs: records("handoff", feature),
        memories: memories(), featureMemories: feature ? memories(feature) : { items: [], nextOffset: null },
        tasks: page(this.repos.taskHeads({ project, key: feature }, 0, limit + 1).map(row => currentTask(row, asOf))),
        myTasks: this.myTaskPage({ project, limit }, member, asOf),
        cursor: this.repos.nextTaskCursor(project) - 1,
        changeCursor: this.repos.changeCursor(project),
      };
    }));
  }

  private sharedMemoryPage(project: string, member: string, asOf: string, limit: number, feature?: string): TeamMemoryPage {
    const rows = this.repos.memories({
      project, scope: feature ? "feature" : "project", feature,
    }, member, asOf, 0, limit + 1);
    return { items: rows.slice(0, limit).map(row => memoryRecord(row, asOf)), nextOffset: rows.length > limit ? limit : null };
  }

  runs(token: string, input: unknown): TeamRunPage {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, key, offset = 0, limit = 10 } = parse(runInputs.list, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      const asOf = new Date().toISOString();
      const rows = latestRuns(this.repos, project, asOf, offset, limit + 1, key === undefined ? undefined : [key]);
      return { project, asOf, items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
    }));
  }

  runReport(token: string, input: unknown): TeamRun {
    return this.privateWrite(staged => {
      const actor = this.member(token);
      const cmd = parse(runInputs.report, input);
      const { project, key, action } = cmd;
      return reportRun(this.repos, actor, token, cmd, (expected, data) => {
        const revision = this.appendLibrary(staged, project, "run", key, expected, data, actor);
        if (action !== "heartbeat") this.stageAudit(staged, { actor, project, action: `run.${action}`, target: key, revision });
        return revision;
      });
    });
  }

  featureContext(token: string, input: z.infer<typeof archiveInputs.feature>): TeamFeatureContext {
    // 同一个读取快照取指定功能、项目规范、任务与事件游标，避免把跨次更新拼成一次交接。
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, key } = parse(archiveInputs.feature, input);
      const role = this.repos.role(project, member);
      if (!role) throw new TeamError("forbidden");
      const asOf = new Date().toISOString();
      const permissions = permissionView(this.repos, project, member, role);
      const record = (kind: TeamRecord["kind"], name = key) =>
        this.repos.records({ project, kind, key: name }, true, 0, 1)[0] ?? null;
      const row = this.repos.archiveRecord(project, key);
      const archive = row ? readSnapshot(row) : null;
      const [head] = this.repos.taskHeads({ project, key }, 0, 1);
      const task = head ? currentTask(head, asOf) : null;
      return {
        project, key, member, role, asOf, permissions, policy: this.policy(project),
        spec: record("spec", "workflow"), archive, task, progress: record("progress"), handoff: record("handoff"),
        run: latestRuns(this.repos, project, asOf, 0, 1, [key])[0] ?? null,
        memories: this.sharedMemoryPage(project, member, asOf, 5),
        featureMemories: this.sharedMemoryPage(project, member, asOf, 5, key),
        changeCursor: this.repos.changeCursor(project),
        write: { mode: archiveWriteMode(permissions, task, !!archive), expectedRevision: archive?.revision ?? 0 },
      };
    }));
  }

  archiveHistory(token: string, input: z.infer<typeof archiveInputs.history>): TeamArchiveHistory {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const query = parse(archiveInputs.history, input);
      if (!this.repos.role(query.project, member)) throw new TeamError("forbidden");
      return revisionPage(this.repos, query);
    }));
  }

  archivePatch(token: string, input: z.infer<typeof archiveInputs.patch>): TeamArchive {
    const row = this.appendFile(token, "records", (author, fileId) =>
      saveArchive(this.repos, author, token, fileId, parse(archiveInputs.patch, input)));
    return readSnapshot(row);
  }

  archiveIndex(token: string, input: z.infer<typeof archiveInputs.index>): TeamArchiveIndex {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, offset = 0, limit = 10 } = parse(archiveInputs.index, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      return readArchiveIndex(this.repos, project, offset, limit);
    }));
  }

  archiveRead(token: string, input: z.infer<typeof archiveInputs.read>): TeamArchive {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, key, revision } = parse(archiveInputs.read, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      return readArchive(this.repos, project, key, revision);
    }));
  }

  archiveWrite(token: string, input: z.infer<typeof archiveInputs.write>): TeamArchive {
    const row = this.appendFile(token, "records", (author, fileId) =>
      saveArchive(this.repos, author, token, fileId, parse(archiveInputs.write, input)));
    return readSnapshot(row);
  }

  context(token: string, input: TeamContextInput): TeamPage {
    return this.list(token, input, true);
  }

  history(token: string, input: TeamHistoryInput): TeamPage {
    return this.list(token, input, false);
  }

  private list(token: string, input: TeamContextInput, latest: boolean): TeamPage {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const query = latest ? parse(teamInputs.context, input) : parse(teamInputs.history, input);
      if (!this.repos.role(query.project, member)) throw new TeamError("forbidden");
      const { offset = 0, limit = 10 } = query;
      const rows = this.repos.records(query, latest, offset, limit + 1);
      return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
    }));
  }

  publish(token: string, input: TeamPublishInput): TeamRecord {
    return this.appendFile(token, "records", (author, fileId) => {
      const value = parse(teamInputs.publish, input);
      rejectCredential(token, value);
      const { project, kind, key, content, expectedRevision } = value;
      requirePermission(this.repos, project, author, "records");
      if (kind === "spec" && this.policy(project).requireReview) throw new TeamError("review_required");
      if (this.repos.revision(project, kind, key) !== expectedRevision) throw new TeamError("conflict");
      const record = { project, kind, key, content, revision: expectedRevision + 1, author, createdAt: new Date().toISOString() };
      this.repos.append(record, fileId);
      return record;
    });
  }

  memorySearch(token: string, input: TeamMemorySearchInput): TeamMemoryPage {
    return this.listMemory(token, () => parse(teamInputs.memorySearch, input));
  }

  memoryHistory(token: string, input: TeamMemoryHistoryInput): TeamMemoryPage {
    return this.listMemory(token, () => parse(teamInputs.memoryHistory, input));
  }

  private listMemory(token: string, validate: () => TeamMemorySearchInput | TeamMemoryHistoryInput): TeamMemoryPage {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const query = validate();
      if (!this.repos.role(query.project, member)) throw new TeamError("forbidden");
      const { offset = 0, limit = 10 } = query;
      const now = new Date().toISOString();
      const rows = this.repos.memories(query, member, now, offset, limit + 1);
      return {
        items: rows.slice(0, limit).map(row => memoryRecord(row, now)),
        nextOffset: rows.length > limit ? offset + limit : null,
      };
    }));
  }

  memoryWrite(token: string, input: TeamMemoryWriteInput): TeamMemoryRecord {
    return this.appendFile(token, "memories", (author, fileId) => {
      const value = parse(teamInputs.memoryWrite, input);
      rejectCredential(token, value);
      const { project, scope, feature, key, expectedRevision, reason, invalidate = false } = value;
      requirePermission(this.repos, project, author, "memory");
      const createdAt = new Date().toISOString();
      const identity = { project, scope, ...(feature && { feature }), key };
      const [previous] = this.repos.memories(identity, author, createdAt, 0, 1);
      if ((previous?.revision ?? 0) !== expectedRevision) throw new TeamError("conflict");
      if (invalidate && !previous) throw new TeamError("invalid");
      const content = value.content ?? previous?.content;
      const source = value.source ?? previous?.source;
      if (!content || !source) throw new TeamError("invalid");
      const expiresAt = value.expiresAt ? new Date(value.expiresAt).toISOString()
        : invalidate ? previous.expiresAt : undefined;
      const event = {
        ...identity, content, source, ...(expiresAt && { expiresAt }), ...(reason && { reason }),
        revision: expectedRevision + 1, author, createdAt, invalidated: invalidate,
      };
      rejectCredential(token, event);
      this.repos.appendMemory(event, fileId);
      return memoryRecord(event, createdAt);
    });
  }

  taskCheck(token: string, input: TeamTaskCheckInput): TeamTaskCheck {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      return this.inspectTask(member, parse(teamInputs.taskCheck, input)).check;
    }));
  }

  editCheck(token: string, input: TeamEditCheckInput): TeamEditCheck {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const query = parse(teamInputs.editCheck, input);
      const { check, task, access, policy, now } = this.inspectTask(member, query);
      // 范围会原样返回。凭证嵌在文件名中时也不能随 scope 或 uncovered 回显。
      const credentials = query.lease?.length === 43 ? [token, query.lease] : [token];
      checkPrivateText(credentials, query.session, query.key, ...query.scope);
      const uncovered = uncoveredPaths(task.scope, query.scope);
      const scopeAllowed = check.scopeAllowed !== false &&
        (task.state !== "active" || this.allowedScope(policy, task.scope));
      const leaseValid = task.session === query.session && !!verifiedLease(this.repos, task, member, query.lease);
      const hasUnscopedLeases = !this.repos.activeLeases(query.project, now, false).next().done;
      return {
        ...check, scopeAllowed, uncovered, leaseValid, hasUnscopedLeases,
        ...(task.owner && { owner: task.owner, expiresAt: task.expiresAt }),
        canEdit: access.effective.includes("tasks") && leaseValid && scopeAllowed && !uncovered.length &&
          !check.conflicts.length && !check.blockedBy.length,
      };
    }));
  }

  private inspectTask(member: string, { project, key, scope: proposed }: TeamTaskCheckInput) {
    const role = this.repos.role(project, member);
    if (!role) throw new TeamError("forbidden");
    const [head] = this.repos.taskHeads({ project, key }, 0, 1);
    if (!head) throw new TeamError("invalid");
    const now = new Date().toISOString();
    const access = permissionView(this.repos, project, member, role);
    const task = currentTask(head, now);
    const limit = 20;
    const scope = proposed ?? task.scope ?? [];
    const conflicts = scopeConflicts(this.repos, project, scope, now, limit + 1, key);
    const policy = this.policy(project);
    const scopeAllowed = this.allowedScope(policy, scope);
    const gate = policy.requireReview && task.state === "active" ? this.taskGate(project, key) : undefined;
    const check: TeamTaskCheck = {
      key, revision: task.revision, state: task.state, blockedBy: task.blockedBy, scope,
      conflicts: conflicts.slice(0, limit), hasMoreConflicts: conflicts.length > limit,
      ...(policy.revision && { scopeAllowed }),
      ...(gate && { review: !gate.revision ? "pending" as const
        : gate.stale || gate.taskRevision !== task.revision || gate.policyRevision !== policy.revision ? "stale" as const
        : gate.approve ? "approved" as const : "rejected" as const }),
      canClaim: scopeAllowed && access.effective.includes("tasks") && claimable(task, member) && !conflicts.length,
    };
    return { check, task, role, policy, now, access };
  }

  taskWrite(token: string, input: TeamTaskWriteInput): TeamTaskResult {
    return this.saveTask(token, () => parse(teamInputs.taskWrite, input));
  }

  autoClaim(token: string, input: TeamAutoClaimInput): TeamTaskResult {
    return this.saveTask(token, () => parse(teamInputs.autoClaim, input));
  }

  private saveTask(token: string, validate: () => TeamTaskWriteInput | TeamAutoClaimInput): TeamTaskResult {
    let lease: string | undefined;
    const event = this.appendFile(token, "tasks", (author, fileId) => {
      const input = validate();
      requirePermission(this.repos, input.project, author, "tasks");
      let query: TeamTaskWriteInput;
      if ("candidates" in input) {
        const policy = this.policy(input.project);
        this.checkScheduledClaim(input, policy.revision);
        query = selectClaim(this.repos, input, token, author, scope => this.allowedScope(policy, scope));
      } else {
        rejectCredential(token, input);
        query = input;
      }
      if (query.to && !permitted(this.repos, input.project, query.to, "tasks")) throw new TeamError("invalid");
      this.checkGate(query);
      this.checkCapture(query, author);
      const change = writeTask(this.repos, query, author, fileId);
      if (typeof change === "string") throw new TeamError(change);
      rejectCredential(token, change.event);
      lease = change.lease;
      return change.event;
    });
    const { cursor, action, unblocked, ...task } = event;
    return lease ? { ...task, lease } : task;
  }

  taskList(token: string, input: TeamTaskListInput): TeamTaskPage | TeamMyTasksPage {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const query = parse(teamInputs.taskList, input);
      if (!this.repos.role(query.project, member)) throw new TeamError("forbidden");
      const now = new Date().toISOString();
      if (query.mine) return this.myTaskPage(query, member, now);
      const { offset = 0, limit = 10 } = query;
      const rows = this.repos.taskHeads(query, offset, limit + 1);
      return { items: rows.slice(0, limit).map(row => currentTask(row, now)),
        nextOffset: rows.length > limit ? offset + limit : null };
    }));
  }

  private myTaskPage(query: TeamTaskListInput, member: string, now: string): TeamMyTasksPage {
    // 租约可能在两次读取间到期。用上页末项的项目任务序号定位，避免按行数跳过仍然有效的指派。
    const { limit = 10, before } = query;
    const rows = this.repos.taskHeads(query, 0, limit + 1, { member, now, before });
    return { items: rows.slice(0, limit).map(row => currentTask(row, now)),
      nextBefore: rows.length > limit ? rows[limit - 1].event.cursor : null };
  }

  changes(token: string, input: TeamChangesInput): TeamChanges {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, after = null, limit = 10 } = parse(teamInputs.changes, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      const rows = this.repos.changes(project, after, limit + 1);
      if (rows === null) throw new TeamError("invalid");
      const items = rows.slice(0, limit);
      return { items, nextCursor: items.at(-1)?.cursor ?? after, hasMore: rows.length > limit };
    }));
  }

  taskEvents(token: string, input: TeamTaskEventsInput): TeamTaskEvents {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, after = 0, limit = 10 } = parse(teamInputs.taskEvents, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      const rows = this.repos.taskEvents(project, after, limit + 1);
      const items = rows.slice(0, limit);
      return { items, nextCursor: items.at(-1)?.cursor ?? after, hasMore: rows.length > limit };
    }));
  }

  private appendFile<T extends TeamStoredRecord | TeamMemoryRecord | TeamTaskEvent>(
    token: string, directory: "records" | "memories" | "tasks", save: (author: string, fileId: string) => T,
  ): T {
    return this.audited(staged => {
      const actor = this.member(token);
      const fileId = randomUUID();
      const record = save(actor, fileId);
      staged.add(join(this.dir, directory, fileId + ".json"), JSON.stringify(record) + "\n");
      const { project, key: target, revision } = record;
      const action = "kind" in record ? "record.publish"
        : "action" in record ? `task.${record.action}` as const
        : record.status === "invalidated" ? "memory.invalidate" : "memory.write";
      const personal = "scope" in record && record.scope === "personal";
      return { result: record, audit: { actor, action, project, ...(!personal && { target, revision }) } };
    });
  }
}
