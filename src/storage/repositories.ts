import Database from "better-sqlite3";
import type { ProjectRecords, ArchiveLocation, DecisionEntry, Feature, Project, SessionEntry, SpecVersion } from "../domain/types.js";
import type {
  TeamAdminProject, TeamAdminQuery, TeamAuditData, TeamAuditEntry,
  TeamAccess, TeamChange, TeamContextInput, TeamMemoryEvent, TeamMemoryHistoryInput, TeamMemorySearchInput,
  TeamInvitation, TeamInvitationEvent, TeamInvitationState,
  TeamProject, TeamRecord, TeamRole, TeamTaskDependency, TeamTaskEvent, TeamTaskHead, TeamTaskListInput,
} from "../domain/types.js";

// v6：历史物化快照保持不变，升级基线与位置切换时的共同副本独立保存。
export const BASELINE_MIGRATION = `
  ALTER TABLE spec_versions ADD COLUMN template_content TEXT;
  CREATE TABLE archive_copies (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (project_id, path)
  );
`;

// 普通会话与自检报告都不能成为交接基线。隔离键及时间来自会话行。
export const HANDOFF_MIGRATION = `
  CREATE TABLE feature_handoffs (
    session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    facts TEXT NOT NULL
  );
`;

// 声明随锁行删除。旧锁的空代号在第一次释放前保持不变。
export const SCOPE_MIGRATION = `
  ALTER TABLE session_locks ADD COLUMN scope TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE session_locks ADD COLUMN generation TEXT NOT NULL DEFAULT '';
`;

// SQL 标识符均为代码常量，数据包仅提供绑定值。保留按 id 追加的先后顺序。
const portableColumns = {
  features: "key,title,status,main_session,updated_at,task_type,branch,depends_on",
  sessions: "feature_key,seq,title,content,started_at,ended_at",
  decisions: "feature_key,seq,title,body,created_at",
  spec_versions: "version,content,created_at,template_content",
  file_sync: "path,hash,updated_at",
  archive_copies: "path,hash",
  handoff_runs: "ok,report,created_at",
  quality_runs: "ok,summary,created_at",
} satisfies Record<Exclude<keyof ProjectRecords, "handoffs">, string>;

/** 数据访问层：所有 SQL 集中在这里，服务层不直接写 SQL。 */
export class Repositories {
  constructor(private db: Database.Database) {}

  get version(): number {
    return this.db.pragma("user_version", { simple: true }) as number;
  }

  read<T>(fn: () => T): T {
    return this.db.transaction(fn).deferred();
  }

  projectRecords(id: number): ProjectRecords {
    const records = {} as ProjectRecords;
    for (const [table, fields] of Object.entries(portableColumns)) {
      const order = table === "file_sync" || table === "archive_copies" ? "path" : "id";
      Object.assign(records, {
        [table]: this.db.prepare(`SELECT ${fields} FROM ${table} WHERE project_id = ? ORDER BY ${order}`).all(id),
      });
    }
    records.handoffs = this.db.prepare(`SELECT s.feature_key, s.seq, h.note, h.facts FROM sessions s
      JOIN feature_handoffs h ON s.id = h.session_id WHERE s.project_id = ? ORDER BY s.id`)
      .all(id) as ProjectRecords["handoffs"];
    return records;
  }

  nextProjectId(): number {
    return Number(this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='projects'").pluck().get() ?? 0) + 1;
  }

  insertProject(project: Project, records: ProjectRecords): void {
    const { name, rootPath, archiveRoot, specFile, archiveLocation, createdAt } = project;
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO projects
      (name,root_path,archive_root,spec_file,archive_location,created_at) VALUES (?,?,?,?,?,?)`)
      .run(name, rootPath, archiveRoot, specFile, archiveLocation, createdAt);
    if (lastInsertRowid !== project.id) throw new Error("项目编号变化，请重新预检");
    for (const table of Object.keys(portableColumns) as (keyof typeof portableColumns)[]) {
      const fields = portableColumns[table];
      const values = fields.split(",").map(field => "@" + field);
      const insert = this.db.prepare(`INSERT INTO ${table} (project_id,${fields}) VALUES (@project_id,${values})`);
      for (const row of records[table]) insert.run({ ...row, project_id: project.id });
    }
    const session = this.db.prepare("SELECT id FROM sessions WHERE project_id=? AND feature_key=? AND seq=?").pluck();
    for (const row of records.handoffs) {
      const id = session.get(project.id, row.feature_key, row.seq);
      if (typeof id !== "number") throw new Error("交接缺少关联会话");
      this.saveHandoff(id, row.note, row.facts);
    }
  }

  projectDecisions(id: number) {
    return this.db.prepare("SELECT feature_key,seq,title,body,created_at FROM decisions WHERE project_id=? ORDER BY feature_key,seq")
      .all(id) as ProjectRecords["decisions"];
  }

  checkIntegrity(): void {
    const result = this.db.pragma("quick_check", { simple: true });
    if (result !== "ok") throw new Error(`数据库完整性检查失败：${result}`);
  }

  // ---- projects ----

  upsertProject(name: string, rootPath: string, archiveRoot: string, specFile: string, archiveLocation: ArchiveLocation = "project"): Project {
    this.db
      .prepare(
        `INSERT INTO projects (name, root_path, archive_root, spec_file, archive_location)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(root_path) DO UPDATE SET
           name = excluded.name, archive_root = excluded.archive_root, spec_file = excluded.spec_file, archive_location = excluded.archive_location`,
      )
      .run(name, rootPath, archiveRoot, specFile, archiveLocation);
    return this.getProjectByRoot(rootPath)!;
  }

  getProjectByRoot(rootPath: string): Project | undefined {
    const row = this.db.prepare(`SELECT * FROM projects WHERE root_path = ?`).get(rootPath) as
      | Record<string, unknown>
      | undefined;
    return row ? mapProject(row) : undefined;
  }

  getProjectByName(name: string): Project | undefined {
    const row = this.db.prepare(`SELECT * FROM projects WHERE name = ?`).get(name) as
      | Record<string, unknown>
      | undefined;
    return row ? mapProject(row) : undefined;
  }

  listProjects(): Project[] {
    return (this.db.prepare(`SELECT * FROM projects ORDER BY id`).all() as Record<string, unknown>[]).map(mapProject);
  }

  // ---- features ----

  upsertFeature(
    projectId: number,
    key: string,
    patch: Partial<Pick<Feature, "title" | "status" | "mainSession" | "taskType" | "branch" | "dependsOn">>,
  ): Feature {
    const existing = this.getFeature(projectId, key);
    if (existing) {
      this.db
        .prepare(
          `UPDATE features SET
             title = COALESCE(?, title),
             status = COALESCE(?, status),
             main_session = COALESCE(?, main_session),
             task_type = COALESCE(?, task_type),
             branch = COALESCE(?, branch),
             depends_on = COALESCE(?, depends_on),
             updated_at = datetime('now', 'localtime')
           WHERE project_id = ? AND key = ?`,
        )
        .run(
          patch.title ?? null,
          patch.status ?? null,
          patch.mainSession ?? null,
          patch.taskType ?? null,
          patch.branch ?? null,
          patch.dependsOn ? JSON.stringify(patch.dependsOn) : null,
          projectId,
          key,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO features (project_id, key, title, status, main_session, task_type, branch, depends_on)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projectId,
          key,
          patch.title ?? key,
          patch.status ?? "待澄清",
          patch.mainSession ?? "",
          patch.taskType ?? "",
          patch.branch ?? "",
          JSON.stringify(patch.dependsOn ?? []),
        );
    }
    return this.getFeature(projectId, key)!;
  }

  getFeature(projectId: number, key: string): Feature | undefined {
    const row = this.db.prepare(`SELECT * FROM features WHERE project_id = ? AND key = ?`).get(projectId, key) as
      | Record<string, unknown>
      | undefined;
    return row ? mapFeature(row) : undefined;
  }

  listFeatures(projectId: number): Feature[] {
    return (
      this.db.prepare(`SELECT * FROM features WHERE project_id = ? ORDER BY updated_at DESC`).all(projectId) as
      Record<string, unknown>[]
    ).map(mapFeature);
  }

  // ---- sessions ----

  /** 原子追加会话记录：从库与档案的最大序号续写，撞 UNIQUE 时换号重试，跨进程并发不再抛 SqliteError。 */
  appendSession(projectId: number, featureKey: string, title: string, content: string, startedAt: string, endedAt: string | null, diskMax = 0): SessionEntry {
    const insert = this.db.prepare(
      `INSERT INTO sessions (project_id, feature_key, seq, title, content, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, feature_key, seq) DO NOTHING`,
    );
    for (let attempt = 0; attempt < 100; attempt++) {
      const { seq } = this.db
        .prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM sessions WHERE project_id = ? AND feature_key = ?`)
        .get(projectId, featureKey) as { seq: number };
      const next = Math.max(seq, diskMax + 1);
      if (!Number.isSafeInteger(next)) throw new Error("会话序号超出范围");
      if (insert.run(projectId, featureKey, next, title, content, startedAt, endedAt).changes > 0) {
        return this.db
          .prepare(`SELECT * FROM sessions WHERE project_id = ? AND feature_key = ? AND seq = ?`)
          .get(projectId, featureKey, next) as unknown as SessionEntry;
      }
    }
    throw new Error(`分配会话序号失败（${featureKey} 并发冲突过多）`);
  }

  listSessions(projectId: number, featureKey: string): SessionEntry[] {
    return this.db
      .prepare(`SELECT * FROM sessions WHERE project_id = ? AND feature_key = ? ORDER BY seq`)
      .all(projectId, featureKey) as unknown as SessionEntry[];
  }

  latestSessionId(projectId: number, featureKey: string): number | undefined {
    return this.db
      .prepare(`SELECT id FROM sessions WHERE project_id = ? AND feature_key = ? ORDER BY seq DESC LIMIT 1`)
      .pluck().get(projectId, featureKey) as number | undefined;
  }

  latestSession(projectId: number, featureKey: string): SessionEntry | undefined {
    return this.db
      .prepare(`SELECT * FROM sessions WHERE project_id = ? AND feature_key = ? ORDER BY seq DESC LIMIT 1`)
      .get(projectId, featureKey) as unknown as SessionEntry | undefined;
  }

  // ---- decisions ----

  /** 原子追加决策记录：seq 自分配（MAX+1），撞 UNIQUE 时换号重试，跨进程并发不再抛 SqliteError。 */
  appendDecision(projectId: number, featureKey: string, title: string, body: string, diskMax = 0): DecisionEntry {
    const insert = this.db.prepare(
      `INSERT INTO decisions (project_id, feature_key, seq, title, body)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, feature_key, seq) DO NOTHING`,
    );
    for (let attempt = 0; attempt < 100; attempt++) {
      const { seq } = this.db
        .prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM decisions WHERE project_id = ? AND feature_key = ?`)
        .get(projectId, featureKey) as { seq: number };
      const next = Math.max(seq, diskMax + 1);
      if (!Number.isSafeInteger(next)) throw new Error("决策序号超出范围");
      if (insert.run(projectId, featureKey, next, title, body).changes > 0) {
        return this.db
          .prepare(`SELECT * FROM decisions WHERE project_id = ? AND feature_key = ? AND seq = ?`)
          .get(projectId, featureKey, next) as unknown as DecisionEntry;
      }
    }
    throw new Error(`分配决策序号失败（${featureKey} 并发冲突过多）`);
  }

  listDecisions(projectId: number, featureKey: string): DecisionEntry[] {
    return this.db
      .prepare(`SELECT * FROM decisions WHERE project_id = ? AND feature_key = ? ORDER BY seq`)
      .all(projectId, featureKey) as unknown as DecisionEntry[];
  }

  archiveCopies(projectId: number): Map<string, string> {
    const rows = this.db.prepare("SELECT path, hash FROM archive_copies WHERE project_id = ?")
      .all(projectId) as { path: string; hash: string }[];
    return new Map(rows.map(({ path, hash }) => [path, hash]));
  }

  recordArchiveCopies(projectId: number, copies: Map<string, string>): void {
    const save = this.db.prepare(`INSERT INTO archive_copies (project_id, path, hash) VALUES (?, ?, ?)
      ON CONFLICT(project_id, path) DO UPDATE SET hash = excluded.hash`);
    this.db.transaction(() => {
      for (const [path, hash] of copies) save.run(projectId, path, hash);
    })();
  }

  // ---- specs ----

  /** 写入规范版本存档：已存在同版本号时内容相同幂等跳过、不同则拒绝覆盖（历史版本不可篡改）。 */
  saveSpec(projectId: number, version: string, content: string, template: string | null = null): void {
    const existing = this.getSpecVersion(projectId, version);
    if (existing) {
      if (existing.content === content) return;
      throw new Error(`规范版本 ${version} 已存在且内容不同，拒绝覆盖历史版本存档`);
    }
    this.db
      .prepare(`INSERT INTO spec_versions (project_id, version, content, template_content) VALUES (?, ?, ?, ?)`)
      .run(projectId, version, content, template);
  }

  latestSpec(projectId: number): SpecVersion | undefined {
    return this.db
      .prepare(`SELECT *, template_content AS template FROM spec_versions WHERE project_id = ? ORDER BY id DESC LIMIT 1`)
      .get(projectId) as unknown as SpecVersion | undefined;
  }

  getSpecVersion(projectId: number, version: string): SpecVersion | undefined {
    return this.db
      .prepare(`SELECT *, template_content AS template FROM spec_versions WHERE project_id = ? AND version = ?`)
      .get(projectId, version) as unknown as SpecVersion | undefined;
  }

  listSpecVersions(projectId: number): { version: string; createdAt: string }[] {
    const rows = this.db
      .prepare(`SELECT version, created_at FROM spec_versions WHERE project_id = ? ORDER BY id`)
      .all(projectId) as { version: string; created_at: string }[];
    return rows.map((r) => ({ version: r.version, createdAt: r.created_at }));
  }

  // ---- handoff runs ----

  transaction<T>(write: () => T): T {
    return this.db.transaction(write).immediate();
  }

  saveHandoff(sessionId: number, note: string, facts: string): void {
    this.db.prepare("INSERT INTO feature_handoffs (session_id, note, facts) VALUES (?, ?, ?)")
      .run(sessionId, note, facts);
  }

  latestHandoff(projectId: number, key: string) {
    return this.db.prepare(`SELECT s.seq, s.started_at AS at, h.note, h.facts
      FROM sessions s JOIN feature_handoffs h ON h.session_id = s.id
      WHERE s.project_id = ? AND s.feature_key = ? ORDER BY s.seq DESC LIMIT 1`)
      .get(projectId, key) as { seq: number; at: string; note: string; facts: string } | undefined;
  }

  recordHandoff(projectId: number, ok: boolean, report: string): void {
    this.db.prepare(`INSERT INTO handoff_runs (project_id, ok, report) VALUES (?, ?, ?)`).run(projectId, ok ? 1 : 0, report);
  }

  listHandoffRuns(projectId: number, limit = 50): { ok: number; report: string; createdAt: string }[] {
    const rows = this.db
      .prepare(`SELECT ok, report, created_at FROM handoff_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?`)
      .all(projectId, limit) as { ok: number; report: string; created_at: string }[];
    return rows.map((r) => ({ ok: r.ok, report: r.report, createdAt: r.created_at }));
  }

  // ---- quality runs（质量命令执行记录） ----

  recordQualityRun(projectId: number, ok: boolean, summary: string): void {
    this.db.prepare(`INSERT INTO quality_runs (project_id, ok, summary) VALUES (?, ?, ?)`).run(projectId, ok ? 1 : 0, summary);
  }

  listQualityRuns(projectId: number, limit = 50): { ok: number; summary: string; createdAt: string }[] {
    const rows = this.db
      .prepare(`SELECT ok, summary, created_at FROM quality_runs WHERE project_id = ? ORDER BY id DESC LIMIT ?`)
      .all(projectId, limit) as { ok: number; summary: string; created_at: string }[];
    return rows.map((r) => ({ ok: r.ok, summary: r.summary, createdAt: r.created_at }));
  }

  // ---- file sync（反向同步基线） ----

  upsertFileHash(projectId: number, path: string, hash: string): void {
    this.db
      .prepare(
        `INSERT INTO file_sync (project_id, path, hash) VALUES (?, ?, ?)
         ON CONFLICT(project_id, path) DO UPDATE SET hash = excluded.hash, updated_at = datetime('now', 'localtime')`,
      )
      .run(projectId, path, hash);
  }

  getFileHash(projectId: number, path: string): string | undefined {
    const row = this.db.prepare(`SELECT hash FROM file_sync WHERE project_id = ? AND path = ?`).get(projectId, path) as
      | { hash: string }
      | undefined;
    return row?.hash;
  }

  countFileHashes(projectId: number): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM file_sync WHERE project_id = ?`).get(projectId) as { n: number };
    return row.n;
  }

  // ---- session locks（同一功能同一时刻只允许一个主处理 Session） ----

  acquireLock(projectId: number, featureKey: string, sessionId: string): { acquired: boolean; holder: string | null } {
    // acquired_at 显式存 epoch 毫秒字符串（不依赖列默认的 localtime），跨机跨时区拷贝 db 后 heldMs 仍准确
    const info = this.db
      .prepare(`INSERT OR IGNORE INTO session_locks (project_id, feature_key, session_id, acquired_at, generation) VALUES (?, ?, ?, ?, lower(hex(randomblob(16))))`)
      .run(projectId, featureKey, sessionId, String(Date.now()));
    if (info.changes > 0) return { acquired: true, holder: sessionId };
    // INSERT 被忽略说明锁已存在（他进程在本进程判定与插入之间抢先落库）；回读持有者，绝不抛 SqliteError
    const existing = this.getLock(projectId, featureKey);
    return existing
      ? { acquired: existing.sessionId === sessionId, holder: existing.sessionId }
      : { acquired: false, holder: null };
  }

  setScope(projectId: number, key: string, session: string, paths: string[]) {
    const result = this.db.prepare(`UPDATE session_locks SET scope = ?
      WHERE project_id = ? AND feature_key = ? AND session_id = ?`)
      .run(JSON.stringify(paths), projectId, key, session);
    if (!result.changes) throw new Error("仅当前主处理锁持有者可声明范围，请刷新");
  }

  scopedLocks(projectId: number) {
    // SELECT * 兼容 v6/v7 缺少两列的只读快照。
    const rows = this.db.prepare(`SELECT * FROM session_locks WHERE project_id = ? ORDER BY feature_key`)
      .all(projectId) as { feature_key: string; session_id: string; acquired_at: string; scope?: string; generation?: string }[];
    return rows.map(row => ({
      key: row.feature_key, session: row.session_id, acquiredAt: row.acquired_at,
      generation: row.generation ?? "", paths: JSON.parse(row.scope ?? "[]") as string[],
    }));
  }

  releaseLock(projectId: number, featureKey: string, sessionId: string): boolean {
    const info = this.db
      .prepare(`DELETE FROM session_locks WHERE project_id = ? AND feature_key = ? AND session_id = ?`)
      .run(projectId, featureKey, sessionId);
    return info.changes > 0;
  }

  forceReleaseLock(projectId: number, featureKey: string): void {
    this.db.prepare(`DELETE FROM session_locks WHERE project_id = ? AND feature_key = ?`).run(projectId, featureKey);
  }

  getLock(projectId: number, featureKey: string): { sessionId: string; acquiredAt: string } | undefined {
    const row = this.db
      .prepare(`SELECT session_id, acquired_at FROM session_locks WHERE project_id = ? AND feature_key = ?`)
      .get(projectId, featureKey) as { session_id: string; acquired_at: string } | undefined;
    return row ? { sessionId: row.session_id, acquiredAt: row.acquired_at } : undefined;
  }

  /** 项目全部主处理锁（僵尸锁检测的纯查询数据源，不改表结构） */
  listLocks(projectId: number): { featureKey: string; sessionId: string; acquiredAt: string }[] {
    const rows = this.db
      .prepare(`SELECT feature_key, session_id, acquired_at FROM session_locks WHERE project_id = ? ORDER BY acquired_at`)
      .all(projectId) as { feature_key: string; session_id: string; acquired_at: string }[];
    return rows.map((r) => ({ featureKey: r.feature_key, sessionId: r.session_id, acquiredAt: r.acquired_at }));
  }
}

function mapProject(row: Record<string, unknown>): Project {
  return {
    id: row.id as number,
    name: row.name as string,
    rootPath: row.root_path as string,
    archiveRoot: row.archive_root as string,
    specFile: row.spec_file as string,
    archiveLocation: ((row.archive_location as ArchiveLocation | undefined) ?? "project"),
    createdAt: row.created_at as string,
  };
}

function mapFeature(row: Record<string, unknown>): Feature {
  let dependsOn: string[] = [];
  try {
    dependsOn = JSON.parse((row.depends_on as string) || "[]") as string[];
  } catch {
    dependsOn = [];
  }
  return {
    id: row.id as number,
    projectId: row.project_id as number,
    key: row.key as string,
    title: row.title as string,
    status: row.status as string,
    mainSession: row.main_session as string,
    taskType: (row.task_type as string) ?? "",
    branch: (row.branch as string) ?? "",
    dependsOn,
    updatedAt: row.updated_at as string,
  };
}

/** 仅供独立 team.db 使用，绝不进入本地库的迁移或项目导出。 */
export class TeamRepositories {
  private readonly db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    try {
      this.db.pragma("foreign_keys = ON");
      this.write(() => {
        const version = this.db.pragma("user_version", { simple: true }) as number;
        if (version === 6) return;
        if (version < 0 || version > 6) throw new Error("团队数据库版本不兼容");
        if (version === 0) this.db.exec(`
          CREATE TABLE team_projects (project TEXT PRIMARY KEY, name TEXT NOT NULL);
          CREATE TABLE team_members (member TEXT PRIMARY KEY, token_hash TEXT UNIQUE);
          CREATE TABLE team_grants (
            project TEXT NOT NULL REFERENCES team_projects(project),
            member TEXT NOT NULL REFERENCES team_members(member),
            role TEXT NOT NULL CHECK (role IN ('reader','editor')),
            PRIMARY KEY (member,project)
          );
          CREATE TABLE team_records (
            id INTEGER PRIMARY KEY, file_id TEXT NOT NULL UNIQUE,
            project TEXT NOT NULL REFERENCES team_projects(project),
            kind TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL,
            content TEXT NOT NULL, author TEXT NOT NULL REFERENCES team_members(member),
            createdAt TEXT NOT NULL,
            UNIQUE (project,kind,key,revision)
          );
          CREATE INDEX team_recent ON team_records(project,id);
        `);
        // v1 原有记录和权限原样保留。空字符串不是合法的功能或成员标识，
        // 用作共享键的一部分，避免 SQLite 允许多行 NULL 绕过唯一约束。
        if (version < 2) this.db.exec(`
          CREATE TABLE team_memories (
            id INTEGER PRIMARY KEY, file_id TEXT NOT NULL UNIQUE,
            project TEXT NOT NULL REFERENCES team_projects(project),
            scope TEXT NOT NULL CHECK (scope IN ('project','feature','personal')),
            feature TEXT NOT NULL CHECK ((scope='feature') = (feature<>'')),
            key TEXT NOT NULL, revision INTEGER NOT NULL,
            content TEXT NOT NULL, source TEXT NOT NULL,
            author TEXT NOT NULL REFERENCES team_members(member),
            owner TEXT GENERATED ALWAYS AS (CASE WHEN scope='personal' THEN author ELSE '' END),
            createdAt TEXT NOT NULL, expiresAt TEXT, reason TEXT,
            invalidated INTEGER NOT NULL CHECK (invalidated IN (0,1)),
            UNIQUE (project,scope,feature,owner,key,revision)
          );
          CREATE INDEX team_memory_recent ON team_memories(project,id);
        `);
        // 事件快照只追加；当前投影单独保存租约摘要，历史和归档不接触凭据。
        if (version < 3) this.db.exec(`
          CREATE TABLE team_task_events (
            project TEXT NOT NULL REFERENCES team_projects(project),
            cursor INTEGER NOT NULL, file_id TEXT NOT NULL UNIQUE,
            key TEXT NOT NULL, revision INTEGER NOT NULL, event TEXT NOT NULL,
            PRIMARY KEY (project,cursor), UNIQUE (project,key,revision)
          );
          CREATE TABLE team_tasks (
            project TEXT NOT NULL, key TEXT NOT NULL, cursor INTEGER NOT NULL,
            done INTEGER NOT NULL, assignee TEXT REFERENCES team_members(member), lease_hash TEXT,
            PRIMARY KEY (project,key),
            FOREIGN KEY (project,cursor) REFERENCES team_task_events(project,cursor)
          );
          CREATE INDEX team_tasks_recent ON team_tasks(project,cursor);
          CREATE INDEX team_tasks_assigned ON team_tasks(assignee,project);
          CREATE TABLE team_task_dependencies (
            project TEXT NOT NULL, key TEXT NOT NULL, dependency TEXT NOT NULL,
            PRIMARY KEY (project,key,dependency),
            FOREIGN KEY (project,key) REFERENCES team_tasks(project,key),
            FOREIGN KEY (project,dependency) REFERENCES team_tasks(project,key)
          );
          CREATE INDEX team_task_dependents ON team_task_dependencies(project,dependency,key);
        `);
        if (version < 4) this.db.exec(`
          CREATE TABLE team_invitations (
            id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE,
            project TEXT NOT NULL REFERENCES team_projects(project),
            member TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('reader','editor')),
            expiresAt TEXT NOT NULL
          );
          CREATE INDEX team_invite_member ON team_invitations(member,expiresAt);
          CREATE TABLE team_invitation_events (
            file_id TEXT PRIMARY KEY, invitation TEXT NOT NULL REFERENCES team_invitations(id),
            action TEXT NOT NULL CHECK (action IN ('create','redeem','revoke')),
            createdAt TEXT NOT NULL
          );
          CREATE UNIQUE INDEX team_invite_terminal ON team_invitation_events(invitation) WHERE action<>'create';
        `);
        // v5 从升级时开始留痕，不推断旧数据的操作者。
        if (version < 5) this.db.exec(`
          CREATE TABLE team_admin (id INTEGER PRIMARY KEY CHECK(id=1), token_hash TEXT);
          CREATE TABLE team_audit (
            id INTEGER PRIMARY KEY, file_id TEXT NOT NULL UNIQUE,
            createdAt TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
            project TEXT, target TEXT, role TEXT, revision INTEGER
          );
          CREATE INDEX team_audit_project ON team_audit(project,id);
          CREATE INDEX team_audit_actor ON team_audit(actor,id);
          CREATE INDEX team_audit_filter ON team_audit(project,actor,id);
          PRAGMA user_version = 5;
        `);
        // 旧库没有跨表写入顺序。仅为升级后的共享事件索引原行，随业务事务一起提交或回滚。
        // 内部 id 用于排序，客户端只能看到随机游标，无法推断其他项目的活动量。
        this.db.exec(`
          -- 本人任务按指派人和项目定位，再按事件倒序取页。
          DROP INDEX IF EXISTS team_tasks_assigned;
          CREATE INDEX team_tasks_assigned ON team_tasks(assignee,project,cursor);
          CREATE TABLE team_changes (
            id INTEGER PRIMARY KEY, project TEXT NOT NULL REFERENCES team_projects(project),
            cursor TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
            record_id INTEGER REFERENCES team_records(id),
            memory_id INTEGER REFERENCES team_memories(id),
            task_cursor INTEGER,
            FOREIGN KEY (project,task_cursor) REFERENCES team_task_events(project,cursor),
            CHECK ((record_id IS NOT NULL)+(memory_id IS NOT NULL)+(task_cursor IS NOT NULL)=1)
          );
          CREATE INDEX team_changes_recent ON team_changes(project,id);
          CREATE TRIGGER team_record_change AFTER INSERT ON team_records BEGIN
            INSERT INTO team_changes(project,record_id) VALUES (NEW.project,NEW.id);
          END;
          CREATE TRIGGER team_memory_change AFTER INSERT ON team_memories
          WHEN NEW.scope IN ('project','feature') BEGIN
            INSERT INTO team_changes(project,memory_id) VALUES (NEW.project,NEW.id);
          END;
          CREATE TRIGGER team_task_change AFTER INSERT ON team_task_events BEGIN
            INSERT INTO team_changes(project,task_cursor) VALUES (NEW.project,NEW.cursor);
          END;
          PRAGMA user_version = 6;
        `);
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  read<T>(fn: () => T): T {
    return this.db.transaction(fn).deferred();
  }

  write<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  addProject(project: string, name: string) {
    return this.db.prepare("INSERT OR IGNORE INTO team_projects(project,name) VALUES (?,?)").run(project, name).changes;
  }

  addMember(member: string, hash: string) {
    return this.db.prepare("INSERT OR IGNORE INTO team_members(member,token_hash) VALUES (?,?)").run(member, hash).changes;
  }

  setToken(member: string, hash: string | null) {
    return this.db.prepare("UPDATE team_members SET token_hash=? WHERE member=?").run(hash, member).changes;
  }

  authenticate(hash: string): string | null {
    const member = this.db.prepare("SELECT member FROM team_members WHERE token_hash=?").pluck().get(hash);
    return typeof member === "string" ? member : null;
  }

  grant(project: string, member: string, role: TeamRole) {
    return this.db.prepare(`INSERT INTO team_grants(project,member,role)
      SELECT project, member, ? FROM team_projects CROSS JOIN team_members WHERE project=? AND member=?
      ON CONFLICT(member,project) DO UPDATE SET role=excluded.role`).run(role, project, member).changes;
  }

  ungrant(project: string, member: string) {
    return this.db.prepare("DELETE FROM team_grants WHERE project=? AND member=?").run(project, member).changes;
  }

  access(): TeamAccess {
    const members = this.db.prepare("SELECT member, token_hash IS NOT NULL AS active FROM team_members ORDER BY member")
      .all() as { member: string; active: number }[];
    return {
      members: members.map(({ member, active }) => ({ member, active: !!active })),
      projects: this.db.prepare("SELECT project,name FROM team_projects ORDER BY project").all() as TeamProject[],
      grants: this.db.prepare("SELECT project,member,role FROM team_grants ORDER BY project,member").all() as TeamAccess["grants"],
    };
  }

  projects(member: string) {
    return this.db.prepare(`SELECT project,name,role FROM team_projects JOIN team_grants USING(project)
      WHERE member=? ORDER BY project`).all(member) as (TeamProject & { role: TeamRole })[];
  }

  role(project: string, member: string) {
    return this.db.prepare("SELECT role FROM team_grants WHERE project=? AND member=?")
      .pluck().get(project, member) as TeamRole | undefined;
  }

  revision(project: string, kind: TeamRecord["kind"], key: string) {
    return this.db.prepare(`SELECT COALESCE(MAX(revision),0) FROM team_records
      WHERE project=? AND kind=? AND key=?`).pluck().get(project, kind, key) as number;
  }

  append(record: TeamRecord, fileId: string) {
    this.db.prepare(`INSERT INTO team_records(file_id,project,kind,key,revision,content,author,createdAt)
      VALUES (@fileId,@project,@kind,@key,@revision,@content,@author,@createdAt)`).run({ ...record, fileId });
  }

  records(input: TeamContextInput, latest: boolean, offset: number, limit: number) {
    const { project, kind, key } = input;
    // 同一键按版本而非时间判断最新。事件序号只用于稳定排序，不向成员暴露跨项目活动量。
    const filters = ["r.project=@project"];
    if (kind !== undefined) filters.push("r.kind=@kind");
    if (key !== undefined) filters.push("r.key=@key");
    if (latest) filters.push(`NOT EXISTS (SELECT 1 FROM team_records n
      WHERE n.project=r.project AND n.kind=r.kind AND n.key=r.key AND n.revision>r.revision)`);
    return this.db.prepare(`SELECT project,kind,key,revision,content,author,createdAt FROM team_records r
      WHERE ${filters.join(" AND ")} ORDER BY id DESC LIMIT @limit OFFSET @offset`)
      .all({ project, kind, key, offset, limit }) as TeamRecord[];
  }

  appendMemory(event: TeamMemoryEvent, fileId: string) {
    this.db.prepare(`INSERT INTO team_memories
      (file_id,project,scope,feature,key,revision,content,source,author,createdAt,expiresAt,reason,invalidated)
      VALUES (@fileId,@project,@scope,@feature,@key,@revision,@content,@source,@author,@createdAt,@expiresAt,@reason,@invalidated)`)
      .run({ ...event, fileId, feature: event.feature ?? "", expiresAt: event.expiresAt ?? null,
        reason: event.reason ?? null, invalidated: Number(event.invalidated) });
  }

  memories(input: TeamMemorySearchInput | TeamMemoryHistoryInput, member: string, now: string,
    offset: number, limit: number): TeamMemoryEvent[] {
    const { project, scope, feature } = input;
    const history = "key" in input;
    const params = { project, scope, feature: feature ?? "", member, now, offset, limit,
      owner: scope === "personal" ? member : "", ...(history ? { key: input.key } : { query: input.query }) };
    const filters = ["m.project=@project"];
    if (scope !== undefined) filters.push("m.scope=@scope");
    if (history) {
      filters.push("m.key=@key", "m.feature=@feature", "m.owner=@owner");
    } else {
      if (feature !== undefined) filters.push("m.feature=@feature");
      // 先确定可见的最新版本。即使它已失效或不匹配关键词，也不能回退到旧版本。
      filters.push("m.owner IN ('',@member)", `NOT EXISTS (SELECT 1 FROM team_memories n
        WHERE n.project=m.project AND n.scope=m.scope AND n.feature=m.feature
        AND n.owner=m.owner AND n.key=m.key AND n.revision>m.revision)`);
      if (!input.includeInactive) filters.push("m.invalidated=0 AND (m.expiresAt IS NULL OR m.expiresAt>@now)");
      if (input.query !== undefined) filters.push(`(instr(lower(m.key),lower(@query)) OR
        instr(lower(m.content),lower(@query)) OR instr(lower(m.source),lower(@query)))`);
    }
    // 单条历史（含写入前的版本检查）走唯一索引，跨键检索按全局追加顺序分页。
    const order = history ? "m.revision" : "m.id";
    type MemoryRow = Omit<TeamMemoryEvent, "expiresAt" | "reason" | "invalidated"> &
      { expiresAt: string | null; reason: string | null; invalidated: number };
    const rows = this.db.prepare(`SELECT project,scope,feature,key,revision,content,source,author,
      createdAt,expiresAt,reason,invalidated FROM team_memories m
      WHERE ${filters.join(" AND ")} ORDER BY ${order} DESC LIMIT @limit OFFSET @offset`)
      .all(params) as MemoryRow[];
    return rows.map(({ feature, expiresAt, reason, invalidated, ...row }) => ({
      ...row, ...(feature && { feature }), ...(expiresAt && { expiresAt }), ...(reason && { reason }),
      invalidated: !!invalidated,
    }));
  }

  changeCursor(project: string): string | null {
    const cursor = this.db.prepare("SELECT cursor FROM team_changes WHERE project=? ORDER BY id DESC LIMIT 1")
      .pluck().get(project) as string | undefined;
    return cursor ?? null;
  }

  changes(project: string, after: string | null, limit: number): TeamChange[] | null {
    const id = after === null ? 0 : this.db.prepare("SELECT id FROM team_changes WHERE project=? AND cursor=?")
      .pluck().get(project, after) as number | undefined;
    if (id === undefined) return null;

    type Entry = Pick<TeamRecord, "key" | "revision" | "author" | "createdAt"> & (
      | { kind: TeamRecord["kind"] }
      | { kind: null; scope: "project" | "feature"; feature: string; invalidated: number; expiresAt: string | null }
    );
    type Row = { cursor: string } & ({ event: string } | ({ event: null } & Entry));
    const rows = this.db.prepare(`SELECT c.cursor, e.event, r.kind, m.scope, m.feature, m.invalidated, m.expiresAt,
      COALESCE(r.key,m.key) AS key, COALESCE(r.revision,m.revision) AS revision,
      COALESCE(r.author,m.author) AS author, COALESCE(r.createdAt,m.createdAt) AS createdAt
      FROM team_changes c
      LEFT JOIN team_records r ON r.id=c.record_id AND r.project=c.project
      LEFT JOIN team_memories m ON m.id=c.memory_id AND m.project=c.project AND m.scope IN ('project','feature')
      LEFT JOIN team_task_events e ON e.project=c.project AND e.cursor=c.task_cursor
      WHERE c.project=? AND c.id>? ORDER BY c.id LIMIT ?`).all(project, id, limit) as Row[];
    // 白名单投影，尤其不能将任务快照中的会话、进度等字段带入变更列表。
    return rows.map((row): TeamChange => {
      const { cursor } = row;
      if (row.event !== null) {
        const { key, author, revision, createdAt, action, cursor: taskCursor, to, unblocked } =
          JSON.parse(row.event) as TeamTaskEvent;
        return { type: "task", cursor, key, author, revision, createdAt, action, taskCursor, ...(to && { to }), unblocked };
      }
      const { key, author, revision, createdAt, kind } = row;
      const base = { cursor, key, author, revision, createdAt };
      if (kind !== null) return { type: "record", ...base, kind };
      const { scope, feature, invalidated, expiresAt } = row;
      return { type: "memory", ...base, scope, ...(feature && { feature }),
        action: invalidated ? "invalidate" : "write", ...(expiresAt && { expiresAt }) };
    });
  }

  activeRole(project: string, member: string) {
    return this.db.prepare(`SELECT role FROM team_grants JOIN team_members USING(member)
      WHERE project=? AND member=? AND token_hash IS NOT NULL`).pluck().get(project, member) as TeamRole | undefined;
  }

  // 写锁内先取当前指派，再清除所有匹配的凭据（包括已过期的租约）。
  clearAssignments(member: string, project?: string): TeamTaskEvent[] {
    const filter = `assignee=@member ${project === undefined ? "" : "AND project=@project"}`;
    const rows = this.db.prepare(`SELECT e.event FROM team_tasks t JOIN team_task_events e USING(project,cursor)
      WHERE ${filter} ORDER BY t.project,t.cursor`).pluck().all({ member, project }) as string[];
    this.db.prepare(`UPDATE team_tasks SET assignee=NULL, lease_hash=NULL WHERE ${filter}`).run({ member, project });
    return rows.map(event => JSON.parse(event));
  }

  matchesLease(project: string, key: string, hash: string) {
    return !!this.db.prepare("SELECT 1 FROM team_tasks WHERE project=? AND key=? AND lease_hash=?")
      .get(project, key, hash);
  }

  taskHeads(input: TeamTaskListInput, offset: number, limit: number,
    mine?: { member: string; now: string; before?: number }): TeamTaskHead[] {
    const { project, key } = input;
    const filters = ["t.project=@project"];
    if (key !== undefined) filters.push("t.key=@key");
    if (mine?.before !== undefined) filters.push("t.cursor<@before");
    // 先排除过期租约，防止它们占用页内名额。撤权时会同时清除 assignee。
    if (mine) filters.push("t.assignee=@member", `(
      (json_extract(e.event,'$.state')='handoff' AND json_extract(e.event,'$.to')=@member) OR
      (json_extract(e.event,'$.state')='active' AND json_extract(e.event,'$.owner')=@member
        AND t.lease_hash IS NOT NULL AND json_extract(e.event,'$.expiresAt')>@now)
    )`);
    const rows = this.db.prepare(`SELECT e.event, t.assignee IS NOT NULL AS assigned,
      (SELECT json_group_array(d.dependency) FROM team_task_dependencies d
       JOIN team_tasks p ON p.project=d.project AND p.key=d.dependency
       WHERE d.project=t.project AND d.key=t.key AND p.done=0) AS blockers
      FROM team_tasks t JOIN team_task_events e USING(project,cursor)
      WHERE ${filters.join(" AND ")}
      ORDER BY t.cursor DESC LIMIT @limit OFFSET @offset`)
      .all({ project, key, offset, limit, ...mine }) as { event: string; assigned: number; blockers: string }[];
    return rows.map(row => ({
      event: JSON.parse(row.event), assigned: !!row.assigned, blockers: JSON.parse(row.blockers),
    }));
  }

  taskDependencies(project: string, keys: string[]): TeamTaskDependency[] {
    const rows = this.db.prepare(`SELECT t.key,t.done,
      (SELECT COUNT(*) FROM team_task_dependencies d WHERE d.project=t.project AND d.dependency=t.key) AS dependents
      FROM team_tasks t WHERE t.project=? AND t.key IN (SELECT value FROM json_each(?))`)
      .all(project, JSON.stringify(keys)) as { key: string; done: number; dependents: number }[];
    return rows.map(row => ({ ...row, done: !!row.done }));
  }

  // 完成前仅剩当前依赖未完成的直接后继，按任务键返回稳定顺序。
  unblockedBy(project: string, key: string) {
    return this.db.prepare(`SELECT d.key FROM team_task_dependencies d
      WHERE d.project=@project AND d.dependency=@key AND NOT EXISTS (
        SELECT 1 FROM team_task_dependencies x JOIN team_tasks p ON p.project=x.project AND p.key=x.dependency
        WHERE x.project=d.project AND x.key=d.key AND x.dependency<>@key AND p.done=0
      ) ORDER BY d.key`).pluck().all({ project, key }) as string[];
  }

  nextTaskCursor(project: string) {
    return this.db.prepare("SELECT COALESCE(MAX(cursor),0)+1 FROM team_task_events WHERE project=?")
      .pluck().get(project) as number;
  }

  taskEvents(project: string, after: number, limit: number): TeamTaskEvent[] {
    const rows = this.db.prepare(`SELECT event FROM team_task_events
      WHERE project=? AND cursor>? ORDER BY cursor LIMIT ?`).pluck().all(project, after, limit) as string[];
    return rows.map(event => JSON.parse(event));
  }

  appendTask(event: TeamTaskEvent, fileId: string, leaseHash: string | null) {
    const { project, key, revision, cursor, owner, to, state, action, dependsOn } = event;
    this.db.prepare(`INSERT INTO team_task_events(project,key,revision,cursor,file_id,event) VALUES (?,?,?,?,?,?)`)
      .run(project, key, revision, cursor, fileId, JSON.stringify(event));
    this.db.prepare(`INSERT INTO team_tasks(project,key,cursor,done,assignee,lease_hash) VALUES (?,?,?,?,?,?)
      ON CONFLICT(project,key) DO UPDATE SET cursor=excluded.cursor,done=excluded.done,
      assignee=excluded.assignee,lease_hash=excluded.lease_hash`)
      .run(project, key, cursor, Number(state === "done"), owner ?? to ?? null, leaseHash);
    if (action === "create" && dependsOn.length) {
      this.db.prepare(`INSERT INTO team_task_dependencies(project,key,dependency)
        SELECT ?,?,value FROM json_each(?)`).run(project, key, JSON.stringify(dependsOn));
    }
  }

  projectName(project: string) {
    return this.db.prepare("SELECT name FROM team_projects WHERE project=?").pluck().get(project) as string | undefined;
  }

  memberExists(member: string) {
    return !!this.db.prepare("SELECT 1 FROM team_members WHERE member=?").get(member);
  }

  hasOpenInvitation(member: string, now: string) {
    return !!this.db.prepare(`SELECT 1 FROM team_invitations i WHERE member=? AND expiresAt>?
      AND NOT EXISTS (SELECT 1 FROM team_invitation_events e WHERE e.invitation=i.id AND e.action<>'create')
      LIMIT 1`).get(member, now);
  }

  invitations(filter?: { id: string } | { hash: string }): TeamInvitationState[] {
    const where = !filter ? "" : "id" in filter ? "WHERE i.id=@id" : "WHERE i.code_hash=@hash";
    const rows = this.db.prepare(`SELECT i.id,i.project,i.member,i.role,i.expiresAt,
      e.action AS terminal, m.member IS NOT NULL AS occupied
      FROM team_invitations i LEFT JOIN team_invitation_events e ON e.invitation=i.id AND e.action<>'create'
      LEFT JOIN team_members m ON m.member=i.member ${where} ORDER BY i.rowid DESC`)
      .all(filter ?? {}) as (TeamInvitation & { terminal: TeamInvitationState["terminal"]; occupied: number })[];
    return rows.map(({ terminal, occupied, ...invitation }) => ({ invitation, terminal, occupied: !!occupied }));
  }

  addInvitation(invitation: TeamInvitation, hash: string) {
    this.db.prepare(`INSERT INTO team_invitations(id,project,member,role,expiresAt,code_hash)
      VALUES (@id,@project,@member,@role,@expiresAt,@hash)`).run({ ...invitation, hash });
  }

  appendInvitation(event: TeamInvitationEvent, fileId: string) {
    this.db.prepare(`INSERT INTO team_invitation_events(file_id,invitation,action,createdAt)
      VALUES (?,?,?,?)`).run(fileId, event.id, event.action, event.createdAt);
  }

  setAdminToken(hash: string | null) {
    this.db.prepare(`INSERT INTO team_admin(id,token_hash) VALUES (1,?)
      ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash`).run(hash);
  }

  matchesAdmin(hash: string) {
    return !!this.db.prepare("SELECT 1 FROM team_admin WHERE id=1 AND token_hash=?").get(hash);
  }

  appendAudit(data: TeamAuditData, createdAt: string, fileId: string): TeamAuditEntry {
    const { actor, action, project, target, role, revision } = data;
    const row = this.db.prepare(`INSERT INTO team_audit(file_id,createdAt,actor,action,project,target,role,revision)
      VALUES (?,?,?,?,?,?,?,?)`).run(fileId, createdAt, actor, action, project ?? null, target ?? null,
        role ?? null, revision ?? null);
    return { id: Number(row.lastInsertRowid), createdAt, ...data };
  }

  audit({ project, actor, before }: TeamAdminQuery, limit: number): TeamAuditEntry[] {
    const conditions = [];
    if (project) conditions.push("project=@project");
    if (actor) conditions.push("actor=@actor");
    if (before !== undefined) conditions.push("id<@before");
    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
    const rows = this.db.prepare(`SELECT id,createdAt,actor,action,project,target,role,revision FROM team_audit
      ${where} ORDER BY id DESC LIMIT @limit`).all({ project, actor, before, limit }) as TeamAuditEntry[];
    return rows.map(({ project, target, role, revision, ...row }) => ({
      ...row, ...(project && { project }), ...(target && { target }), ...(role && { role }), ...(revision && { revision }),
    }));
  }

  adminProjects(now: string): TeamAdminProject[] {
    // 只聚合每项任务的当前版本。失权或过期后的状态与 currentTask 的读取规则一致。
    const rows = this.db.prepare(`WITH task_states AS (
      SELECT t.project, CASE
        WHEN t.done=1 THEN 'done'
        WHEN t.assignee IS NOT NULL AND json_extract(e.event,'$.to') IS NOT NULL THEN 'handoff'
        WHEN t.assignee IS NOT NULL AND json_extract(e.event,'$.expiresAt')>@now THEN 'active'
        WHEN EXISTS (SELECT 1 FROM team_task_dependencies d JOIN team_tasks p
          ON p.project=d.project AND p.key=d.dependency
          WHERE d.project=t.project AND d.key=t.key AND p.done=0) THEN 'blocked'
        ELSE 'todo' END AS state
      FROM team_tasks t JOIN team_task_events e USING(project,cursor)
    ), totals AS (
      SELECT project,state,COUNT(*) AS count FROM task_states GROUP BY project,state
    ), records AS (
      SELECT project,COUNT(*) AS count FROM (SELECT project,kind,key FROM team_records GROUP BY project,kind,key)
      GROUP BY project
    ), memories AS (
      SELECT project,COUNT(*) AS count FROM team_memories m
      WHERE m.scope<>'personal' AND m.invalidated=0 AND (m.expiresAt IS NULL OR m.expiresAt>@now)
        AND NOT EXISTS (SELECT 1 FROM team_memories n WHERE n.project=m.project AND n.scope=m.scope
          AND n.feature=m.feature AND n.owner=m.owner AND n.key=m.key AND n.revision>m.revision)
      GROUP BY project
    ), members AS (SELECT project,COUNT(*) AS count FROM team_grants GROUP BY project)
    SELECT p.project,p.name,COALESCE(g.count,0) AS memberCount,COALESCE(r.count,0) AS recordCount,
      COALESCE(m.count,0) AS memoryCount,t.state,t.count
    FROM team_projects p LEFT JOIN members g USING(project) LEFT JOIN records r USING(project)
    LEFT JOIN memories m USING(project) LEFT JOIN totals t USING(project) ORDER BY p.project`)
      .all({ now }) as (Omit<TeamAdminProject, "tasks"> & { state: keyof TeamAdminProject["tasks"] | null; count: number })[];
    const projects = new Map<string, TeamAdminProject>();
    for (const { state, count, ...row } of rows) {
      const item = projects.get(row.project) ?? { ...row, tasks: { todo: 0, blocked: 0, active: 0, handoff: 0, done: 0 } };
      if (state) item.tasks[state] = count;
      projects.set(row.project, item);
    }
    return [...projects.values()];
  }
}
