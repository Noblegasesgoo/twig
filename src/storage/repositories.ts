import Database from "better-sqlite3";
import type { ProjectRecords, ArchiveLocation, DecisionEntry, Feature, Project, SessionEntry, SpecVersion } from "../domain/types.js";
import type { TeamAccess, TeamContextInput, TeamProject, TeamRecord, TeamRole } from "../domain/types.js";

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
        const version = this.db.pragma("user_version", { simple: true });
        if (version === 1) return;
        if (version !== 0) throw new Error("团队数据库版本不兼容");
        this.db.exec(`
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
          PRAGMA user_version = 1;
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
}
