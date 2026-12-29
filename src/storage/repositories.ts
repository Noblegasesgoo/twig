import { hash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { TeamConnection, teamDatabaseConfig, type Parameter, type TeamSqlConfig } from "./teamConnection.js";
import Database from "better-sqlite3";
import type { ProjectRecords, ArchiveLocation, DecisionEntry, Feature, Project, SessionEntry, SpecVersion } from "../domain/types.js";
import type {
  TeamAdminOverview, TeamAdminProject, TeamAdminQuery, TeamArchiveEntry, TeamAuditData, TeamAuditEntry, TeamReportQuery,
  TeamAccess, TeamChange, TeamContextInput, TeamMemoryEvent, TeamMemoryHistoryInput, TeamMemorySearchInput,
  TeamDeliveryRow, TeamDeliveryDetail, TeamHandoffRequestRow, TeamInvitation, TeamInvitationEvent, TeamInvitationState,
  TeamLibraryKind, TeamMessage, TeamStoredRecord, TeamProject, TeamRecord, TeamRole, TeamTaskDependency, TeamTaskEvent, TeamTaskHead, TeamTaskListInput,
} from "../domain/types.js";

// Explicit domain projections keep backup/export queries free to use the raw SQLite columns.
const sessionColumns = "id, project_id AS projectId, feature_key AS featureKey, seq, title, content, started_at AS startedAt, ended_at AS endedAt";
const decisionColumns = "id, project_id AS projectId, feature_key AS featureKey, seq, title, body, created_at AS createdAt";
const specColumns = "id, project_id AS projectId, version, content, created_at AS createdAt, template_content AS template";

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

  insertMissingFeature(projectId: number, key: string, title: string, status: string): boolean {
    return this.db.prepare(`INSERT INTO features (project_id, key, title, status) VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id, key) DO NOTHING`).run(projectId, key, title, status).changes === 1;
  }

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
          .prepare(`SELECT ${sessionColumns} FROM sessions WHERE project_id = ? AND feature_key = ? AND seq = ?`)
          .get(projectId, featureKey, next) as unknown as SessionEntry;
      }
    }
    throw new Error(`分配会话序号失败（${featureKey} 并发冲突过多）`);
  }

  listSessions(projectId: number, featureKey: string): SessionEntry[] {
    return this.db
      .prepare(`SELECT ${sessionColumns} FROM sessions WHERE project_id = ? AND feature_key = ? ORDER BY seq`)
      .all(projectId, featureKey) as unknown as SessionEntry[];
  }

  latestSessionId(projectId: number, featureKey: string): number | undefined {
    return this.db
      .prepare(`SELECT id FROM sessions WHERE project_id = ? AND feature_key = ? ORDER BY seq DESC LIMIT 1`)
      .pluck().get(projectId, featureKey) as number | undefined;
  }

  latestSession(projectId: number, featureKey: string): SessionEntry | undefined {
    return this.db
      .prepare(`SELECT ${sessionColumns} FROM sessions WHERE project_id = ? AND feature_key = ? ORDER BY seq DESC LIMIT 1`)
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
          .prepare(`SELECT ${decisionColumns} FROM decisions WHERE project_id = ? AND feature_key = ? AND seq = ?`)
          .get(projectId, featureKey, next) as unknown as DecisionEntry;
      }
    }
    throw new Error(`分配决策序号失败（${featureKey} 并发冲突过多）`);
  }

  listDecisions(projectId: number, featureKey: string): DecisionEntry[] {
    return this.db
      .prepare(`SELECT ${decisionColumns} FROM decisions WHERE project_id = ? AND feature_key = ? ORDER BY seq`)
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
      .prepare(`SELECT ${specColumns} FROM spec_versions WHERE project_id = ? ORDER BY id DESC LIMIT 1`)
      .get(projectId) as unknown as SpecVersion | undefined;
  }

  getSpecVersion(projectId: number, version: string): SpecVersion | undefined {
    return this.db
      .prepare(`SELECT ${specColumns} FROM spec_versions WHERE project_id = ? AND version = ?`)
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

const teamTables = [
  "team_meta", "team_projects", "team_members", "team_grants", "team_records", "team_memories",
  "team_task_events", "team_tasks", "team_task_dependencies", "team_invitations", "team_invitation_events",
  "team_admin", "team_audit", "team_changes", "team_integrations",
];

export class TeamUpgradeRequired extends Error {
  constructor() { super("外部团队库仍为 v1，请停服备份后运行 twig team db upgrade"); }
}

/** The server may already have committed even if the client did not receive its reply. */
export class TeamCommitUnknown extends Error {}

class SqlTeamDatabase {
  private connection?: TeamConnection;
  private searchCollation?: string;
  private deadline = Infinity;
  private closed = false;

  constructor(readonly config: TeamSqlConfig, initialize = false, upgrade = false) {
    this.open(initialize, upgrade);
  }

  private execute(sql: string, values: Parameter[] = []) {
    if (!this.connection) {
      if (this.deadline !== Infinity) throw new Error("团队数据库事务已中断");
      this.open(false);
    }
    try {
      return this.connection!.execute(sql, values, this.deadline - performance.now());
    } catch (error) {
      // Disconnect rolls back any outstanding transaction. Only a subsequent independent
      // request may open a new session, which must pass all schema checks again.
      this.disconnect();
      throw error;
    }
  }

  private open(initialize: boolean, upgrade = false) {
    if (this.closed) throw new Error("团队数据库已关闭");
    this.connection = new TeamConnection(this.config);
    const pg = this.config.kind === "postgresql";
    try {
      if (pg) {
        this.execute("SET search_path TO public");
      } else {
        this.execute("SET SESSION innodb_lock_wait_timeout = 5");
        this.execute("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'");
      }
      if (initialize) {
        // pg_class also includes relations hidden from a limited role in information_schema.
        const tables = this.execute(pg
          ? `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
             AND c.relkind IN ('r','p','v','m','S','f') LIMIT 1`
          : "SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() LIMIT 1");
        if (tables.rows.length) throw new Error("仅允许在专用空库初始化团队表，目标库已有表或视图");
        const schema = readFileSync(new URL(`../../scripts/sql/${this.config.kind}-schema.sql`, import.meta.url), "utf8");
        // Only the bundled single-statement DDL files. No user SQL or multi-statement driver mode.
        if (pg) this.execute("BEGIN");
        for (const statement of schema.replace(/^--.*$/gm, "").split(";")) {
          if (statement.trim()) this.execute(statement);
        }
        if (pg) this.execute("COMMIT");
      }
      const tables = this.execute(pg
        ? "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'"
        : "SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema=DATABASE() AND engine='InnoDB'");
      if (teamTables.some(name => !tables.rows.some(row => row.table_name === name))) {
        throw new Error("团队数据库表不完整，请先在专用空库执行 twig team db init");
      }
      // Existing tables are unchanged. Fence older servers before storing restricted record kinds.
      if (upgrade) this.execute("UPDATE team_meta SET schema_version=2 WHERE id=1 AND schema_version=1");
      this.checkVersion(false);
    } catch (error) {
      this.disconnect();
      throw error;
    }
  }

  close() {
    this.closed = true;
    this.disconnect();
  }

  private disconnect() {
    this.connection?.close();
    this.connection = undefined;
    this.searchCollation = undefined;
  }

  // PG 的默认区域可能是 C 或带有语言特定的大小写规则。仅知识检索需要探测一次。
  postgresSearchCollation() {
    if (this.searchCollation === undefined) {
      const { rows } = this.execute(`SELECT collname FROM pg_catalog.pg_collation
        WHERE collnamespace='pg_catalog'::regnamespace AND collisdeterministic
        AND collencoding IN (-1, pg_char_to_encoding('UTF8'))
        AND collname IN ('pg_unicode_fast','und-x-icu')`);
      const name = ["pg_unicode_fast", "und-x-icu"].find(name => rows.some(row => row.collname === name));
      this.searchCollation = name ? ` COLLATE pg_catalog."${name}"` : "";
    }
    return this.searchCollation;
  }

  private checkVersion(lock: boolean) {
    const sql = "SELECT schema_version FROM team_meta WHERE id=1" + (lock ? " FOR UPDATE" : "");
    const version = this.execute(sql).rows[0]?.schema_version;
    if (version === 1) throw new TeamUpgradeRequired();
    if (version !== 2) throw new Error("团队数据库版本不兼容");
  }

  transaction<T>(fn: () => T, write: boolean): T {
    if (this.deadline !== Infinity) throw new Error("团队数据库不支持嵌套事务");
    if (!this.connection) this.open(false);
    this.deadline = performance.now() + 15000;
    try {
      // A shared metadata row serializes writers across processes, including revocations
      // and per-project cursor allocation. The first application read follows this lock.
      const mode = write ? "READ COMMITTED" : "REPEATABLE READ";
      if (this.config.kind === "mysql") {
        this.execute("SET TRANSACTION ISOLATION LEVEL " + mode);
        this.execute(write ? "START TRANSACTION" : "START TRANSACTION READ ONLY");
      } else {
        this.execute("BEGIN ISOLATION LEVEL " + mode + (write ? "" : " READ ONLY"));
      }
      if (write) this.checkVersion(true);
      const result = fn();
      try { this.execute("COMMIT"); }
      catch (error) {
        if (write) throw new TeamCommitUnknown("团队数据库提交结果待核对", { cause: error });
        throw error;
      }
      return result;
    } catch (error) {
      if (this.connection) this.execute("ROLLBACK");
      throw error;
    } finally {
      this.deadline = Infinity;
    }
  }

  prepare(template: string) {
    const pg = this.config.kind === "postgresql";
    // Only static repository templates reach this adapter. Preserve literals, quote
    // reserved identifiers, and number every bind occurrence independently for pg.
    const run = (...args: unknown[]) => {
      const values: Parameter[] = [];
      const sql = template.replace(/'[^']*'|@\w+|\?|\b(key|member|cursor|createdAt|expiresAt|recordCount|memberCount|memoryCount)\b/g, token => {
        if (token.startsWith("'")) return token;
        if (token !== "?" && !token.startsWith("@")) return pg ? `"${token}"` : "`" + token + "`";
        const value = token === "?" ? args[values.length] : (args[0] as Record<string, unknown>)[token.slice(1)];
        if (value !== null && typeof value !== "string" && typeof value !== "number") throw new Error("团队数据库参数无效");
        values.push(value);
        return pg ? "$" + values.length : "?";
      });
      return this.execute(sql, values);
    };
    let scalar = false;
    const all = (...args: unknown[]) => {
      const { rows } = run(...args);
      return scalar ? rows.map(row => Object.values(row)[0]) : rows;
    };
    return { run, all, get: (...args: unknown[]) => all(...args)[0], pluck() { scalar = true; return this; } };
  }
}

export function initializeTeamDatabase(upgrade = false) {
  const config = teamDatabaseConfig();
  if (!config) throw new Error("请指定 TWIG_TEAM_DATABASE_URL 或 TWIG_TEAM_DATABASE_URL_FILE 指向专用空库");
  const db = new SqlTeamDatabase(config, !upgrade, upgrade);
  db.close();
  return config.kind;
}

const knowledgeFields = ["title", "summary", "source", "repo", "kind"];

/** 独立团队库，绝不进入本地项目的迁移或导出。 */
export class TeamRepositories {
  private readonly db: Database.Database | SqlTeamDatabase;

  constructor(file: string | TeamSqlConfig) {
    if (typeof file !== "string") {
      this.db = new SqlTeamDatabase(file);
      return;
    }
    const db = this.db = new Database(file);
    try {
      db.pragma("foreign_keys = ON");
      // SQLite 内置 lower 仅处理 ASCII。
      db.function("team_lower", { deterministic: true, directOnly: true }, (value: string | null) => value?.toLowerCase() ?? null);
      this.write(() => {
        const version = db.pragma("user_version", { simple: true }) as number;
        // 旧版的读取接口无法区分内部审核记录。升级后拒绝旧服务重新打开。
        if (version < 0 || version > 7) throw new Error("团队数据库版本不兼容");
        // v6 早期版本可缺少扩展表。v7 缺表可能是恢复不完整，不能用空表掩盖丢失的凭据。
        if (version < 7) db.exec(`
          CREATE TABLE IF NOT EXISTS team_integrations (
            id TEXT PRIMARY KEY, payload TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision>0)
          );
        `);
        const checkSchema = () => {
          // SQLite 依靠触发器维护变更流。缺少触发器时写入仍能成功，却不会通知其他成员。
          const schema = new Set(db.prepare("SELECT type || ':' || name FROM sqlite_schema").pluck().all());
          if (teamTables.some(name => name !== "team_meta" && !schema.has("table:" + name)) ||
            ["team_record_change", "team_memory_change", "team_task_change"].some(name => !schema.has("trigger:" + name))) {
            throw new Error("团队数据库结构不完整，请检查备份");
          }
          db.prepare("SELECT project FROM team_projects LIMIT 0").all();
        };
        if (version >= 6) {
          checkSchema();
          if (version === 6) db.pragma("user_version = 7");
          return;
        }
        if (version === 0) db.exec(`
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
        if (version < 2) db.exec(`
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
        if (version < 3) db.exec(`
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
        if (version < 4) db.exec(`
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
        if (version < 5) db.exec(`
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
        db.exec(`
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
        `);
        checkSchema();
        db.pragma("user_version = 7");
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
    return this.db instanceof SqlTeamDatabase ? this.db.transaction(fn, false) : this.db.transaction(fn).deferred();
  }

  write<T>(fn: () => T): T {
    return this.db instanceof SqlTeamDatabase ? this.db.transaction(fn, true) : this.db.transaction(fn).immediate();
  }

  storageKind(): "sqlite" | "mysql" | "postgresql" {
    return this.db instanceof SqlTeamDatabase ? this.db.config.kind : "sqlite";
  }

  // 不含凭据，防止配置更换后用其他外部库的查询结果撤回原库文件。
  journalPrefix() {
    if (!(this.db instanceof SqlTeamDatabase)) return;
    const { kind, host, port, database } = this.db.config;
    return ".twig-commit-" + hash("sha256", JSON.stringify([kind, host, port, database])) + "-";
  }

  // 新连接取得同一 team_meta 写锁后才能判断原事务是否已提交。所有文件在同一事务内写入。
  committedFiles(files: { folder: string; id: string }[]) {
    const tables = { records: "team_records", memories: "team_memories", tasks: "team_task_events",
      invitations: "team_invitation_events", audit: "team_audit" };
    let found = 0;
    for (const [folder, table] of Object.entries(tables)) {
      const ids = files.filter(file => file.folder === folder).map(file => file.id);
      for (let i = 0; i < ids.length; i += 256) {
        const batch = ids.slice(i, i + 256);
        found += Number(this.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE file_id IN (${batch.map(() => "?").join(",")})`)
          .pluck().get(...batch));
      }
    }
    if (found && found !== files.length) throw new Error("团队档案与提交结果不一致");
    return found > 0;
  }

  /** One bounded read. Probe every team table, including empty ones, without fetching any contents. */
  checkStorage(): boolean {
    const external = this.db instanceof SqlTeamDatabase;
    if (!external && this.db.pragma("user_version", { simple: true }) !== 7) return false;
    const probes = teamTables.filter(name => name !== "team_meta")
      .map(name => "(SELECT 1 FROM " + name + " LIMIT 1) AS " + name);
    const version = external ? " FROM team_meta WHERE id=1 AND schema_version=2" : "";
    return !!this.db.prepare("SELECT " + probes.join(", ") + version).get();
  }

  integration(id: string): string | undefined {
    return this.db.prepare("SELECT payload FROM team_integrations WHERE id=?").pluck().get(id) as string | undefined;
  }

  integrations(): string[] {
    return this.db.prepare("SELECT payload FROM team_integrations ORDER BY id").pluck().all() as string[];
  }

  // The service holds the common write lock for the entire compare-and-swap operation.
  putIntegration(id: string, payload: string, expectedRevision: number): boolean {
    if (expectedRevision === 0) {
      if (this.integration(id) !== undefined) return false;
      this.db.prepare("INSERT INTO team_integrations(id,payload,revision) VALUES (?,?,1)").run(id, payload);
      return true;
    }
    return this.db.prepare("UPDATE team_integrations SET payload=?,revision=revision+1 WHERE id=? AND revision=?")
      .run(payload, id, expectedRevision).changes === 1;
  }

  private returningId() {
    return this.storageKind() === "postgresql" ? " RETURNING id" : "";
  }

  // SQLite retains its v6 triggers for compatibility. The external databases append
  // the same projection explicitly inside the writer's transaction.
  private trackChange(project: string, column: "record_id" | "memory_id" | "task_cursor", id: number | bigint) {
    if (this.storageKind() === "sqlite") return;
    this.db.prepare(`INSERT INTO team_changes(project,cursor,${column}) VALUES (?,?,?)`)
      .run(project, randomBytes(16).toString("hex"), Number(id));
  }

  private eventField(field: "title" | "progressRevision" | "state" | "to" | "owner" | "expiresAt" | "scope" | "action" | "author" | "createdAt") {
    if (this.storageKind() === "postgresql") return `(e.event::json->>'${field}')`;
    const json = `json_extract(e.event,'$.${field}')`;
    return this.storageKind() === "mysql" ? `json_unquote(${json})` : json;
  }

  addProject(project: string, name: string) {
    if (this.projectName(project) !== undefined) return 0;
    return this.db.prepare("INSERT INTO team_projects(project,name) VALUES (?,?)").run(project, name).changes;
  }

  addMember(member: string, hash: string) {
    if (this.memberExists(member)) return 0;
    return this.db.prepare("INSERT INTO team_members(member,token_hash) VALUES (?,?)").run(member, hash).changes;
  }

  setToken(member: string, hash: string | null) {
    return this.db.prepare("UPDATE team_members SET token_hash=? WHERE member=?").run(hash, member).changes;
  }

  authenticate(hash: string): string | null {
    const member = this.db.prepare("SELECT member FROM team_members WHERE token_hash=?").pluck().get(hash);
    return typeof member === "string" ? member : null;
  }

  grant(project: string, member: string, role: TeamRole) {
    const upsert = this.storageKind() === "mysql" ? "ON DUPLICATE KEY UPDATE role=VALUES(role)"
      : "ON CONFLICT(member,project) DO UPDATE SET role=excluded.role";
    return this.db.prepare(`INSERT INTO team_grants(project,member,role)
      SELECT project, member, ? FROM team_projects CROSS JOIN team_members WHERE project=? AND member=?
      ${upsert}`).run(role, project, member).changes;
  }

  ungrant(project: string, member: string) {
    return this.db.prepare("DELETE FROM team_grants WHERE project=? AND member=?").run(project, member).changes;
  }

  access(versioned: true): Omit<TeamAccess, "grants"> & Pick<TeamAdminOverview, "grants">;
  access(): TeamAccess;
  access(versioned = false): TeamAccess {
    const version = versioned ? `, COALESCE((SELECT MAX(a.id) FROM team_audit a WHERE a.project=g.project
      AND a.target=g.member AND a.action IN ('grant','ungrant','invite.redeem')),0) AS grant_version` : "";
    const members = this.db.prepare("SELECT member, token_hash IS NOT NULL AS active FROM team_members WHERE member<>'@admin' ORDER BY member")
      .all() as { member: string; active: number }[];
    return {
      members: members.map(({ member, active }) => ({ member, active: !!active })),
      projects: this.db.prepare("SELECT project,name FROM team_projects ORDER BY project").all() as TeamProject[],
      grants: (this.db.prepare(`SELECT project,member,role${version} FROM team_grants g ORDER BY project,member`).all() as
        (TeamAccess["grants"][number] & { grant_version?: number })[]).map(({ grant_version, ...row }) =>
        versioned ? { ...row, grantVersion: Number(grant_version) } : row),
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

  // 授权可能先撤销再恢复为同一角色。只在管理权限或跨事务查询业务库时读取，
  // 沿 (project,id) 索引倒查。启用审计前的历史授权从 0 开始。
  grantVersion(project: string, member: string): number {
    return Number(this.db.prepare(`SELECT id FROM team_audit WHERE project=? AND target=?
      AND action IN ('grant','ungrant','invite.redeem') ORDER BY id DESC LIMIT 1`)
      .pluck().get(project, member) ?? 0);
  }

  revision(project: string, kind: TeamStoredRecord["kind"], key: string) {
    return this.db.prepare(`SELECT COALESCE(MAX(revision),0) FROM team_records
      WHERE project=? AND kind=? AND key=?`).pluck().get(project, kind, key) as number;
  }

  append(record: TeamStoredRecord, fileId: string) {
    // Non-login author for admin-reviewed records. @ is outside the member ID grammar.
    if (record.author === "@admin" && !this.memberExists("@admin")) {
      this.db.prepare("INSERT INTO team_members(member,token_hash) VALUES ('@admin',NULL)").run();
    }
    const row = this.db.prepare(`INSERT INTO team_records(file_id,project,kind,key,revision,content,author,createdAt)
      VALUES (@fileId,@project,@kind,@key,@revision,@content,@author,@createdAt)${this.returningId()}`).run({ ...record, fileId });
    // 治理、消息、订阅和接手请求不公开。SQLite 旧触发器在当前写事务内生成的最后一行
    // 必须一并撤回，连草稿的键、作者和游标也不能对成员公开。
    if (record.kind === "capture" || record.kind === "experience" || record.kind === "governance" ||
      record.kind === "message" || record.kind === "receipt" || record.kind === "unread" ||
      record.kind === "subscription" || record.kind === "handoff_request" || record.kind === "plan" ||
      record.kind === "permissions" || record.kind === "delivery" || record.kind === "run") {
      if (this.storageKind() === "sqlite") {
        const removed = this.db.prepare(`DELETE FROM team_changes WHERE id=(SELECT MAX(id) FROM team_changes)
          AND project=? AND record_id=?`).run(record.project, row.lastInsertRowid);
        if (removed.changes !== 1) throw new Error("Missing private record projection");
      }
    } else this.trackChange(record.project, "record_id", row.lastInsertRowid);
  }

  // 同表也有纯文本记录，不依赖优化器对 WHERE 的求值顺序。精确比较顶层属性，
  // 避免把正文中的收件人、嵌套 JSON 或转义字符串当成授权或路由信息。
  private privateField(kind: "delivery" | "message" | "handoff_request", field: "action" | "to" | "feature" | "agent" | "owner" | "key" | "audit") {
    const engine = this.storageKind();
    const json = `json_extract(r.content,'$.${field}')`;
    // 先检查 JSON 类型。直接转成文本会将数字 123 投递给成员 "123"。
    const isString = engine === "postgresql" ? `json_typeof(r.content::json->'${field}')='string'`
      : engine === "mysql" ? `json_type(${json})='STRING'` : `json_type(r.content,'$.${field}')='text'`;
    const value = engine === "postgresql" ? `(r.content::json->>'${field}') COLLATE "C"`
      : engine === "mysql" ? `json_unquote(${json}) COLLATE utf8mb4_0900_bin` : json;
    return `(CASE WHEN r.kind='${kind}' THEN CASE WHEN ${isString} THEN ${value} END END)`;
  }

  private messageSource(box: "inbox" | "sent" | "either") {
    const recipient = this.privateField("message", "to") + "=@member";
    const sender = "r.author=@member";
    const visible = box === "inbox" ? recipient : box === "sent" ? sender : `(${sender} OR ${recipient})`;
    return `FROM team_records r LEFT JOIN team_records a
      ON a.project=r.project AND a.kind='receipt' AND a.key=r.key AND a.revision=1
      WHERE r.project=@project AND r.kind='message' AND r.revision=1 AND ${visible}`;
  }

  messageRows(project: string, member: string, options: {
    box: "inbox" | "sent" | "either"; limit: number; id?: string; before?: string;
    agent?: string; feature?: string; unread?: boolean;
  }): TeamMessage[] | null {
    const { box, limit, id, before, agent, feature, unread } = options;
    const params: Record<string, string | number> = { project, member, limit };
    let source = this.messageSource(box);
    if (id) { source += " AND r.key=@id"; params.id = id; }
    if (agent) { source += ` AND ${this.privateField("message", "agent")}=@agent`; params.agent = agent; }
    if (feature) { source += ` AND ${this.privateField("message", "feature")}=@feature`; params.feature = feature; }
    if (before) {
      // 已确认的上一页末项仍是有效锚点，不暴露跨项目的自增序号。
      const anchor = this.db.prepare(`SELECT r.id ${source} AND r.key=@before`)
        .pluck().get({ ...params, before }) as number | undefined;
      if (anchor === undefined) return null;
      source += " AND r.id<@anchor";
      params.anchor = anchor;
    }
    if (unread) source += " AND a.id IS NULL";
    const rows = this.db.prepare(`SELECT r.key,r.author,r.content,r.createdAt,a.createdAt AS read_at
      ${source} ORDER BY r.id DESC LIMIT @limit`).all(params) as
      { key: string; author: string; content: string; createdAt: string; read_at: string | null }[];
    return rows.map(row => {
      const { to, content, feature, agent, replyTo } = JSON.parse(row.content);
      return { id: row.key, from: row.author, to, content, createdAt: row.createdAt, readAt: row.read_at,
        ...(feature && { feature }), ...(agent && { agent }), ...(replyTo && { replyTo }) };
    });
  }

  // 以创建行定位和翻页。取消、拒绝或同意只追加同键的第 2 版，不改变排序和锚点。
  handoffRequestRows(project: string, member: string, options: {
    box: "inbox" | "sent"; limit: number; id?: string; before?: string; key?: string;
  }): TeamHandoffRequestRow[] | null {
    const { box, limit, id, before, key } = options;
    const params: Record<string, string | number> = { project, member, limit };
    const owner = this.privateField("handoff_request", "owner");
    const task = this.privateField("handoff_request", "key");
    const visible = box === "inbox" ? owner : "r.author";
    let filter = `r.project=@project AND r.kind='handoff_request' AND r.revision=1 AND ${visible}=@member`;
    if (key) { filter += ` AND ${task}=@key`; params.key = key; }
    if (id) { filter += " AND r.key=@id"; params.id = id; }
    if (before) {
      const anchor = this.db.prepare(`SELECT r.id FROM team_records r WHERE ${filter} AND r.key=@before`)
        .pluck().get({ ...params, before }) as number | undefined;
      if (anchor === undefined) return null;
      filter += " AND r.id<@anchor";
      params.anchor = anchor;
    }
    // 持有人失权会清空指派。请求人没有指派，须核对创建后的撤权审计，避免恢复授权复活旧请求。
    const audit = this.privateField("handoff_request", "audit");
    const integer = this.storageKind() === "mysql" ? "SIGNED" : "BIGINT";
    return this.db.prepare(`SELECT r.key,r.author,r.content,r.createdAt,
      a.content AS resolution,a.createdAt AS resolved_at,
      CASE WHEN a.id IS NULL AND t.lease_hash IS NOT NULL AND t.assignee=${owner}
        AND ${audit} IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM team_audit x WHERE x.id>CAST(${audit} AS ${integer}) AND x.target=r.author
          AND (x.action='member.revoke' OR (x.project=r.project AND
            (x.action IN ('ungrant','permissions.tasks_revoked') OR (x.action='grant' AND x.role='reader'))))
        ) THEN e.revision END AS active_revision
      FROM team_records r LEFT JOIN team_records a
        ON a.project=r.project AND a.kind=r.kind AND a.key=r.key AND a.revision=2
      LEFT JOIN team_tasks t ON t.project=r.project AND t.key=${task}
      LEFT JOIN team_task_events e ON e.project=t.project AND e.cursor=t.cursor
      WHERE ${filter} ORDER BY r.id DESC LIMIT @limit`).all(params) as TeamHandoffRequestRow[];
  }

  // 同一事务读取最多 20 个计划节点。完成事件不保留工作范围，需回看完成前的版本。
  deliveryRows(project: string, keys: string[]): (TeamDeliveryRow & { archiveIds: (string | null)[] })[] {
    if (!keys.length) return [];
    const rows = this.db.prepare(`SELECT e.event, e.file_id AS event_id, p.file_id AS previous_id,
      g.file_id AS gate_id, r.file_id AS progress_id, t.assignee IS NOT NULL AS assigned, p.event AS previous_event,
      g.revision AS gate_revision,g.content AS gate_content,
      r.revision AS progress_revision,r.content AS progress_content,r.author AS progress_author,r.createdAt AS progress_time
      FROM team_tasks t JOIN team_task_events e USING(project,cursor)
      LEFT JOIN team_task_events p ON t.done=1 AND p.project=t.project AND p.key=t.key AND p.revision=e.revision-1
      LEFT JOIN team_records g ON g.project=t.project AND g.kind='gate' AND g.key=t.key
        AND g.revision=(SELECT MAX(revision) FROM team_records WHERE project=t.project AND kind='gate' AND key=t.key)
      LEFT JOIN team_records r ON r.project=t.project AND r.kind='progress' AND r.key=t.key
        AND r.revision=(SELECT MAX(revision) FROM team_records WHERE project=t.project AND kind='progress' AND key=t.key)
      WHERE t.project=? AND t.key IN (${keys.map(() => "?").join(",")})`).all(project, ...keys) as {
        event_id: string; previous_id: string | null; gate_id: string | null; progress_id: string | null;
        event: string; assigned: number; previous_event: string | null; gate_revision: number | null; gate_content: string | null;
        progress_revision: number | null; progress_content: string; progress_author: string; progress_time: string;
      }[];
    return rows.map(row => ({
      archiveIds: [row.event_id, row.previous_id, row.gate_id, row.progress_id],
      event: JSON.parse(row.event), assigned: !!row.assigned,
      ...(row.previous_event && { previous: JSON.parse(row.previous_event) }),
      reviewRevision: row.gate_revision ?? 0, reviewContent: row.gate_content,
      ...(row.progress_revision && { progressRecord: {
        revision: row.progress_revision, content: row.progress_content, author: row.progress_author, createdAt: row.progress_time,
      } }),
    }));
  }

  deliveryDependencies(project: string, keys: string[]): (TeamDeliveryDetail["dependencies"][number] & { archiveId: string })[] {
    if (!keys.length) return [];
    const rows = this.db.prepare(`SELECT t.key,t.done,e.revision,e.file_id FROM team_tasks t
      JOIN team_task_events e USING(project,cursor)
      WHERE t.project=? AND t.key IN (${keys.map(() => "?").join(",")})`)
      .all(project, ...keys) as { key: string; revision: number; file_id: string; done: number }[];
    return rows.map(({ key, revision, done, file_id }) => ({ key, revision, done: !!done, archiveId: file_id }));
  }

  // Same latest records as policy() and specStamp(). The archive identities survive a full restore.
  deliveryRuleIds(project: string) {
    const row = this.db.prepare(`SELECT
      (SELECT file_id FROM team_records WHERE project=? AND kind='policy' AND key='settings'
        ORDER BY revision DESC LIMIT 1) AS policy_id,
      (SELECT file_id FROM team_records WHERE project=? AND kind='spec'
        ORDER BY id DESC LIMIT 1) AS spec_id`).get(project, project) as { policy_id: string | null; spec_id: string | null };
    return [row.policy_id, row.spec_id];
  }

  // 索引始终取功能档案的最新修订。只传元数据，正文不会随团队快照发出。
  archiveEntries(project: string, offset: number, limit: number,
    { key, afterKey }: { key?: string; afterKey?: string } = {}) {
    const engine = this.storageKind();
    const field = (name: "title" | "status") => {
      const json = `json_extract(r.content,'$.${name}')`;
      if (engine === "postgresql") return `(r.content::json->>'${name}')`;
      return engine === "mysql" ? `json_unquote(${json})` : json;
    };
    return this.db.prepare(`SELECT r.key,r.revision,r.author,r.createdAt,
      ${field("title")} AS title,${field("status")} AS status
      FROM team_records r WHERE r.project=@project AND r.kind='archive'
      ${key === undefined ? "" : "AND r.key=@key"}
      ${afterKey === undefined ? "" : "AND r.key>@afterKey"}
      AND NOT EXISTS (SELECT 1 FROM team_records n WHERE n.project=r.project
        AND n.kind=r.kind AND n.key=r.key AND n.revision>r.revision)
      ORDER BY r.key LIMIT @limit OFFSET @offset`)
      .all({ project, offset, limit, ...(key !== undefined && { key }),
        ...(afterKey !== undefined && { afterKey }) }) as TeamArchiveEntry[];
  }

  // A revision cursor stays stable when another member appends during pagination.
  archiveRevisions(project: string, key: string, before: number | undefined, limit: number) {
    return this.db.prepare(`SELECT project,kind,key,revision,content,author,createdAt FROM team_records
      WHERE project=? AND kind='archive' AND key=? ${before === undefined ? "" : "AND revision<?"}
      ORDER BY revision DESC LIMIT ?`)
      .all(project, key, ...(before === undefined ? [] : [before]), limit) as TeamStoredRecord[];
  }

  archiveRecord(project: string, key: string, revision?: number) {
    return this.db.prepare(`SELECT project,kind,key,revision,content,author,createdAt FROM team_records
      WHERE project=? AND kind='archive' AND key=? ${revision === undefined ? "" : "AND revision=?"}
      ORDER BY revision DESC LIMIT 1`)
      .get(project, key, ...(revision === undefined ? [] : [revision])) as TeamStoredRecord | undefined;
  }

  deliveryHistory(project: string, key: string, limit: number) {
    return this.db.prepare(`SELECT project,kind,key,revision,content,author,createdAt FROM team_records
      WHERE project=? AND kind='delivery' AND key=? ORDER BY revision DESC LIMIT ?`)
      .all(project, key, limit) as TeamStoredRecord[];
  }

  experienceHistory(project: string, key: string, offset: number, limit: number) {
    return this.db.prepare(`SELECT project,kind,key,revision,content,author,createdAt FROM team_records
      WHERE project=? AND kind='experience' AND key=? ORDER BY revision DESC LIMIT ? OFFSET ?`)
      .all(project, key, limit, offset) as TeamStoredRecord[];
  }

  // Page by first report, not last heartbeat. Resolve current ownership in the same
  // snapshot. The claim revision distinguishes reclaims even with an identical session.
  runHeads(project: string, asOf: string, offset: number, limit: number, keys?: string[]) {
    if (keys && !keys.length) return [];
    const params: Record<string, string | number> = { project, asOf, offset, limit };
    const names = keys?.map((key, i) => {
      params["k" + i] = key;
      return "@k" + i;
    });
    return this.db.prepare(`SELECT r.project,r.key,r.revision,r.content,r.author,r.createdAt,
      CASE WHEN t.assignee=r.author AND t.lease_hash IS NOT NULL AND ${this.eventField("expiresAt")}>@asOf
        THEN (SELECT e.revision FROM team_task_events e WHERE e.project=r.project AND e.key=r.key
          AND ${this.eventField("action")}='claim' ORDER BY e.revision DESC LIMIT 1)
        END AS claim
      FROM team_records first_run
      JOIN team_records r ON r.project=first_run.project AND r.kind=first_run.kind AND r.key=first_run.key
        AND r.revision=(SELECT MAX(n.revision) FROM team_records n
          WHERE n.project=first_run.project AND n.kind=first_run.kind AND n.key=first_run.key)
      JOIN team_tasks t ON t.project=r.project AND t.key=r.key
      JOIN team_task_events e ON e.project=t.project AND e.cursor=t.cursor
      WHERE first_run.project=@project AND first_run.kind='run' AND first_run.revision=1
        ${names ? "AND first_run.key IN (" + names.join(",") + ")" : ""}
      ${names ? "" : "ORDER BY first_run.id DESC"} LIMIT @limit OFFSET @offset`)
      .all(params) as (Omit<TeamStoredRecord, "kind"> & { claim: number | null })[];
  }

  records(input: TeamContextInput, latest: boolean, offset: number, limit: number) {
    const { project, kind, key } = input;
    // 同一键按版本而非时间判断最新。事件序号只用于稳定排序，不向成员暴露跨项目活动量。
    const filters = ["r.project=@project", "r.kind IN ('spec','decision','progress','handoff')"];
    if (kind !== undefined) filters.push("r.kind=@kind");
    if (key !== undefined) filters.push("r.key=@key");
    // 公开类别过滤始终保留。精确单键的最新版本最多一条，可沿联合唯一索引倒序取首条。
    const single = latest && kind !== undefined && key !== undefined && offset === 0 && limit > 0;
    if (latest && !single) filters.push(`NOT EXISTS (SELECT 1 FROM team_records n
      WHERE n.project=r.project AND n.kind=r.kind AND n.key=r.key AND n.revision>r.revision)`);
    const order = single ? "revision DESC LIMIT 1" : "id DESC LIMIT @limit OFFSET @offset";
    return this.db.prepare(`SELECT project,kind,key,revision,content,author,createdAt FROM team_records r
      WHERE ${filters.join(" AND ")} ORDER BY ${order}`)
      .all({ project, kind, key, offset, limit }) as TeamRecord[];
  }

  // Match only current revisions, then filter. Tombstones must never uncover older content.
  library(project: string, kind: TeamLibraryKind, options: {
    key?: string; contains?: string[]; query?: string; offset?: number; limit?: number;
  } = {}) {
    const { key, contains = [], query, limit = 1, offset = 0 } = options;
    // 精确单键沿 (project,kind,key,revision) 倒序取最新一条。仅在没有内容过滤时使用。
    if (key !== undefined && !contains.length && !query && offset === 0 && limit > 0) {
      return this.db.prepare(`SELECT project,kind,key,revision,content,author,createdAt FROM team_records
        WHERE project=? AND kind=? AND key=? ORDER BY revision DESC LIMIT 1`)
        .all(project, kind, key) as TeamStoredRecord[];
    }
    const find = this.storageKind() === "postgresql" ? "strpos" : "instr";
    const filters = ["r.project=@project", "r.kind=@kind", `NOT EXISTS (SELECT 1 FROM team_records n
      WHERE n.project=r.project AND n.kind=r.kind AND n.key=r.key AND n.revision>r.revision)`];
    if (key !== undefined) filters.push("r.key=@key");
    const params: Record<string, string | number> = { project, kind, limit, offset };
    if (key !== undefined) params.key = key;
    contains.forEach((text, i) => {
      filters.push(`${find}(r.content,@part${i})>0`);
      params["part" + i] = text;
    });
    const columns = "project,kind,key,revision,content,author,createdAt";
    if (query) {
      // 只搜索实际字段值，避免命中 JSON 属性名或漏掉引号、换行等转义字符。
      const engine = this.storageKind();
      const lower = engine === "sqlite" ? "team_lower" : "lower";
      const collation = this.db instanceof SqlTeamDatabase && engine === "postgresql"
        ? this.db.postgresSearchCollation() : "";
      if (engine === "postgresql" && !collation) {
        if (kind !== "knowledge") return [];
        return this.searchKnowledgePage(`SELECT id,${columns} FROM team_records r WHERE ${filters.join(" AND ")}`,
          params, query, offset, limit);
      }
      const matches = knowledgeFields.map(field => {
        const json = `json_extract(r.content,'$.${field}')`;
        const value = engine === "postgresql" ? `(r.content::json->>'${field}')`
          : engine === "mysql" ? `json_unquote(${json})` : json;
        return `${find}(${lower}(${value}${collation}),${lower}(@query${collation}))>0`;
      });
      // 同表中规范等记录存的是纯文本，不能依赖 WHERE 谓词的求值顺序。
      filters.push(`(CASE WHEN r.kind='knowledge' THEN (${matches.join(" OR ")}) ELSE FALSE END)`);
      params.query = query;
    }
    return this.db.prepare(`SELECT ${columns} FROM team_records r
      WHERE ${filters.join(" AND ")} ORDER BY r.id DESC LIMIT @limit OFFSET @offset`)
      .all(params) as TeamStoredRecord[];
  }

  // 旧版 PG 可能未编译 ICU。沿当前事务快照分批扫描，按 SQLite 的规则匹配后再分页。
  private searchKnowledgePage(select: string, params: Record<string, string | number>,
    query: string, offset: number, limit: number) {
    const needle = query.toLowerCase();
    const result: TeamStoredRecord[] = [];
    const size = 128;
    let before: number | undefined;
    while (result.length < limit) {
      const range = before === undefined ? "" : " AND r.id<@before";
      const page = this.db.prepare(`${select}${range} ORDER BY r.id DESC LIMIT ${size}`)
        .all({ ...params, before }) as (TeamStoredRecord & { id: number })[];
      for (const { id, ...row } of page) {
        const data = JSON.parse(row.content);
        if (!knowledgeFields.some(field => data[field]?.toLowerCase().includes(needle))) continue;
        if (offset > 0) { offset--; continue; }
        result.push(row);
        if (result.length === limit) return result;
      }
      if (page.length < size) break;
      before = page[page.length - 1].id;
    }
    return result;
  }

  appendMemory(event: TeamMemoryEvent, fileId: string) {
    const row = this.db.prepare(`INSERT INTO team_memories
      (file_id,project,scope,feature,key,revision,content,source,author,createdAt,expiresAt,reason,invalidated)
      VALUES (@fileId,@project,@scope,@feature,@key,@revision,@content,@source,@author,@createdAt,@expiresAt,@reason,@invalidated)${this.returningId()}`)
      .run({ ...event, fileId, feature: event.feature ?? "", expiresAt: event.expiresAt ?? null,
        reason: event.reason ?? null, invalidated: Number(event.invalidated) });
    if (event.scope !== "personal") this.trackChange(event.project, "memory_id", row.lastInsertRowid);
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
      // Anchor to the immutable event, even when it has since expired or been superseded.
      if (input.before) {
        Object.assign(params, { beforeKey: input.before.key, beforeRevision: input.before.revision });
        filters.push(`m.id < (SELECT anchor.id FROM team_memories anchor
          WHERE anchor.project=@project AND anchor.scope=@scope AND anchor.feature=@feature
            AND anchor.owner='' AND anchor.key=@beforeKey AND anchor.revision=@beforeRevision)`);
      }
      // 先确定可见的最新版本。即使它已失效或不匹配关键词，也不能回退到旧版本。
      filters.push("m.owner IN ('',@member)", `NOT EXISTS (SELECT 1 FROM team_memories n
        WHERE n.project=m.project AND n.scope=m.scope AND n.feature=m.feature
        AND n.owner=m.owner AND n.key=m.key AND n.revision>m.revision)`);
      if (!input.includeInactive) filters.push("m.invalidated=0 AND (m.expiresAt IS NULL OR m.expiresAt>@now)");
      if (input.query !== undefined) {
        const search = this.storageKind() === "postgresql" ? "strpos" : "instr";
        const fields = ["m.key", "m.content", "m.source"];
        filters.push("(" + fields.map(field => `${search}(lower(${field}),lower(@query))>0`).join(" OR ") + ")");
      }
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
      | { kind: TeamStoredRecord["kind"] }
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
  clearAssignments(member: string, project?: string) {
    const filter = `assignee=@member ${project === undefined ? "" : "AND project=@project"}`;
    const rows = this.db.prepare(`SELECT e.event, (SELECT MAX(x.cursor) FROM team_task_events x
      WHERE x.project=t.project) AS last_cursor FROM team_tasks t JOIN team_task_events e USING(project,cursor)
      WHERE ${filter} ORDER BY t.project,t.cursor`).all({ member, project }) as { event: string; last_cursor: number }[];
    this.db.prepare(`UPDATE team_tasks SET assignee=NULL, lease_hash=NULL WHERE ${filter}`).run({ member, project });
    return rows.map(({ event, last_cursor }) => ({ event: JSON.parse(event) as TeamTaskEvent, lastCursor: Number(last_cursor) }));
  }

  // clearAssignments 已清空匹配任务的租约。按批追加事件和审计，ID 以 file_id 反查，不能假定自增步长。
  appendReleases(batch: { event: TeamTaskEvent; file: string; auditFile: string }[]) {
    const rows = (pattern: string) => batch.map(() => pattern).join(",");
    this.db.prepare(`INSERT INTO team_task_events(project,key,revision,cursor,file_id,event) VALUES ${rows("(?,?,?,?,?,?)")}`)
      .run(...batch.flatMap(({ event: e, file }) => [e.project, e.key, e.revision, e.cursor, file, JSON.stringify(e)]));
    if (this.storageKind() !== "sqlite") {
      this.db.prepare(`INSERT INTO team_changes(project,cursor,task_cursor) VALUES ${rows("(?,?,?)")}`)
        .run(...batch.flatMap(({ event: e }) => [e.project, randomBytes(16).toString("hex"), e.cursor]));
    }
    const upsert = this.storageKind() === "mysql" ? "ON DUPLICATE KEY UPDATE cursor=VALUES(cursor)"
      : "ON CONFLICT(project,key) DO UPDATE SET cursor=excluded.cursor";
    this.db.prepare(`INSERT INTO team_tasks(project,key,cursor,done) VALUES ${rows("(?,?,?,0)")} ${upsert}`)
      .run(...batch.flatMap(({ event: e }) => [e.project, e.key, e.cursor]));
    this.db.prepare(`INSERT INTO team_audit(file_id,createdAt,actor,action,project,target,revision)
      VALUES ${rows("(?,?,?,'task.release',?,?,?)")}`)
      .run(...batch.flatMap(({ event: e, auditFile }) => [auditFile, e.createdAt, e.author, e.project, e.key, e.revision]));
    const receipts = this.db.prepare(`SELECT file_id,id,createdAt,actor,action,project,target,revision
      FROM team_audit WHERE file_id IN (${rows("?")})`)
      .all(...batch.map(row => row.auditFile)) as (TeamAuditEntry & { file_id: string })[];
    if (receipts.length !== batch.length) throw new Error("团队撤权审计不完整");
    return receipts;
  }

  matchesLease(project: string, key: string, hash: string) {
    return !!this.db.prepare("SELECT 1 FROM team_tasks WHERE project=? AND key=? AND lease_hash=?")
      .get(project, key, hash);
  }

  taskHeads(input: TeamTaskListInput, offset: number, limit: number,
    mine?: { member: string; now: string; before?: number }, keys?: string[]): TeamTaskHead[] {
    const { project, key } = input;
    const filters = ["t.project=@project"];
    if (key !== undefined) filters.push("t.key=@key");
    const batch: Record<string, string> = {};
    if (keys) {
      if (!keys.length) return [];
      const slots = keys.map((value, index) => {
        batch["k" + index] = value;
        return "@k" + index;
      });
      filters.push(`t.key IN (${slots.join(",")})`);
    }
    if (mine?.before !== undefined) filters.push("t.cursor<@before");
    // 先排除过期租约，防止它们占用页内名额。撤权时会同时清除 assignee。
    if (mine) filters.push("t.assignee=@member", `(
      (${this.eventField("state")}='handoff' AND ${this.eventField("to")}=@member) OR
      (${this.eventField("state")}='active' AND ${this.eventField("owner")}=@member
        AND t.lease_hash IS NOT NULL AND ${this.eventField("expiresAt")}>@now)
    )`);
    const aggregate = this.storageKind() === "postgresql" ? "json_agg(d.dependency)::text"
      : this.storageKind() === "mysql" ? "CAST(JSON_ARRAYAGG(d.dependency) AS CHAR)" : "json_group_array(d.dependency)";
    const rows = this.db.prepare(`SELECT e.event, t.assignee IS NOT NULL AS assigned,
      (SELECT ${aggregate} FROM team_task_dependencies d
       JOIN team_tasks p ON p.project=d.project AND p.key=d.dependency
       WHERE d.project=t.project AND d.key=t.key AND p.done=0) AS blockers
      FROM team_tasks t JOIN team_task_events e USING(project,cursor)
      WHERE ${filters.join(" AND ")}
      ORDER BY t.cursor DESC LIMIT @limit OFFSET @offset`)
      .all({ project, key, offset, limit, ...mine, ...batch }) as { event: string; assigned: number; blockers: string | null }[];
    return rows.map(row => ({
      event: JSON.parse(row.event), assigned: !!row.assigned, blockers: JSON.parse(row.blockers ?? "[]"),
    }));
  }

  // 仅扫描仍有效的租约。使用当前事件游标分批取回，避免列表翻页上限漏掉老任务。
  *activeLeases(project: string, now: string, withScope: boolean): Generator<TeamTaskEvent> {
    const limit = 64;
    let after = 0;
    const statement = this.db.prepare(`SELECT e.event FROM team_tasks t JOIN team_task_events e USING(project,cursor)
      WHERE t.project=@project AND t.cursor>@after AND t.assignee IS NOT NULL AND t.lease_hash IS NOT NULL
        AND ${this.eventField("expiresAt")}>@now AND ${this.eventField("scope")} IS ${withScope ? "NOT " : ""}NULL
      ORDER BY t.cursor LIMIT @limit`).pluck();
    for (;;) {
      const rows = statement.all({ project, after, now, limit }) as string[];
      for (const row of rows) {
        const event: TeamTaskEvent = JSON.parse(row);
        after = event.cursor;
        yield event;
      }
      if (rows.length < limit) return;
    }
  }

  taskDependencies(project: string, keys: string[]): TeamTaskDependency[] {
    if (!keys.length) return [];
    const placeholders = keys.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT t.key,t.done,
      (SELECT COUNT(*) FROM team_task_dependencies d WHERE d.project=t.project AND d.dependency=t.key) AS dependents
      FROM team_tasks t WHERE t.project=? AND t.key IN (${placeholders})`)
      .all(project, ...keys) as { key: string; done: number; dependents: number }[];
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
    this.trackChange(project, "task_cursor", cursor);
    const upsert = this.storageKind() === "mysql"
      ? `ON DUPLICATE KEY UPDATE cursor=VALUES(cursor),done=VALUES(done),
        assignee=VALUES(assignee),lease_hash=VALUES(lease_hash)`
      : `ON CONFLICT(project,key) DO UPDATE SET cursor=excluded.cursor,done=excluded.done,
        assignee=excluded.assignee,lease_hash=excluded.lease_hash`;
    this.db.prepare(`INSERT INTO team_tasks(project,key,cursor,done,assignee,lease_hash) VALUES (?,?,?,?,?,?) ${upsert}`)
      .run(project, key, cursor, Number(state === "done"), owner ?? to ?? null, leaseHash);
    if (action === "create" && dependsOn.length) {
      const placeholders = dependsOn.map(() => "(?,?,?)").join(",");
      this.db.prepare(`INSERT INTO team_task_dependencies(project,key,dependency) VALUES ${placeholders}`)
        .run(...dependsOn.flatMap(dependency => [project, key, dependency]));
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
    const upsert = this.storageKind() === "mysql" ? "ON DUPLICATE KEY UPDATE token_hash=VALUES(token_hash)"
      : "ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash";
    this.db.prepare(`INSERT INTO team_admin(id,token_hash) VALUES (1,?) ${upsert}`).run(hash);
  }

  matchesAdmin(hash: string) {
    return !!this.db.prepare("SELECT 1 FROM team_admin WHERE id=1 AND token_hash=?").get(hash);
  }

  appendAudit(data: TeamAuditData, createdAt: string, fileId: string): TeamAuditEntry {
    const { actor, action, project, target, role, revision } = data;
    const row = this.db.prepare(`INSERT INTO team_audit(file_id,createdAt,actor,action,project,target,role,revision)
      VALUES (?,?,?,?,?,?,?,?)${this.returningId()}`).run(fileId, createdAt, actor, action, project ?? null, target ?? null,
        role ?? null, revision ?? null);
    return { id: Number(row.lastInsertRowid), createdAt, ...data };
  }

  private taskStateSql() {
    return `CASE
        WHEN t.done=1 THEN 'done'
        WHEN t.assignee IS NOT NULL AND ${this.eventField("to")} IS NOT NULL THEN 'handoff'
        WHEN t.assignee IS NOT NULL AND ${this.eventField("expiresAt")}>@now THEN 'active'
        WHEN EXISTS (SELECT 1 FROM team_task_dependencies d JOIN team_tasks p
          ON p.project=d.project AND p.key=d.dependency
          WHERE d.project=t.project AND d.key=t.key AND p.done=0) THEN 'blocked'
        ELSE 'todo' END`;
  }

  reportMembers(project: string) {
    return this.db.prepare("SELECT member FROM team_grants WHERE project=?").pluck().all(project) as string[];
  }

  // Evaluate a single read snapshot in bounded batches. Only fetch full task events for the visible page.
  *workbenchRows(project: string, now: string, withTitle: boolean) {
    const query = this.db.prepare(`SELECT t.key,t.cursor,e.revision,${this.taskStateSql()} AS state,
      ${withTitle ? this.eventField("title") : "NULL"} AS title, ${this.eventField("progressRevision")} AS progress,
      g.content AS gate,g.revision AS gate_revision,p.revision AS plan,${this.privateField("delivery", "action")} AS decision
      FROM team_tasks t JOIN team_task_events e USING(project,cursor)
      LEFT JOIN team_records p ON p.project=t.project AND p.key=t.key AND p.kind='plan' AND p.revision=1
      LEFT JOIN team_records g ON g.project=t.project AND g.key=t.key AND g.kind='gate'
        AND g.revision=(SELECT MAX(v.revision) FROM team_records v WHERE v.project=t.project AND v.kind='gate' AND v.key=t.key)
      LEFT JOIN team_records r ON r.project=t.project AND r.key=t.key AND r.kind='delivery'
        AND r.revision=(SELECT MAX(v.revision) FROM team_records v WHERE v.project=t.project AND v.kind='delivery' AND v.key=t.key)
      WHERE t.project=@project AND t.cursor<@before ORDER BY t.cursor DESC LIMIT 128`);
    let before = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rows = query.all({ project, now, before }) as {
        key: string; cursor: number; revision: number; state: keyof TeamAdminProject["tasks"];
        title: string | null; progress: string | number | null; gate: string | null; gate_revision: number;
        plan: number | null; decision: "confirm" | "revoke" | null;
      }[];
      yield* rows;
      if (rows.length < 128) return;
      before = Number(rows.at(-1)!.cursor);
    }
  }

  pendingCount(project: string, kind: "proposal" | "experience") {
    const find = this.storageKind() === "postgresql" ? "strpos" : "instr";
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM team_records r
      WHERE r.project=? AND r.kind=? AND ${find}(r.content,?)>0 AND NOT EXISTS (
        SELECT 1 FROM team_records n WHERE n.project=r.project AND n.kind=r.kind AND n.key=r.key AND n.revision>r.revision)`)
      .get(project, kind, kind === "proposal" ? '"pending":true' : '"status":"pending"') as { count: number };
    return Number(row.count);
  }

  reportTasks(project: string, now: string) {
    return this.db.prepare(`WITH current_tasks AS (
      SELECT t.assignee, ${this.taskStateSql()} AS state
      FROM team_tasks t JOIN team_task_events e USING(project,cursor) WHERE t.project=@project
    ) SELECT state,assignee,COUNT(*) AS count FROM current_tasks GROUP BY state,assignee`)
      .all({ project, now }) as { state: keyof TeamAdminProject["tasks"]; assignee: string | null; count: number }[];
  }

  // v3/v4 task events predate auditing. Count committed transitions, using the event's own clock.
  reportFlow({ project, from, until }: TeamReportQuery) {
    const conditions = ["e.project=@project", `${this.eventField("action")} IN ('claim','complete','handoff')`];
    if (from) conditions.push(`${this.eventField("createdAt")}>=@from`);
    if (until) conditions.push(`${this.eventField("createdAt")}<@until`);
    return this.db.prepare(`SELECT ${this.eventField("author")} AS author, ${this.eventField("action")} AS action,
      COUNT(*) AS count FROM team_task_events e WHERE ${conditions.join(" AND ")} GROUP BY author,action`)
      .all({ project, from, until }) as { author: string; action: "claim" | "complete" | "handoff"; count: number }[];
  }

  reportAudit({ project, actor, action, from, until, before }: TeamReportQuery, limit: number): TeamAuditEntry[] {
    // Personal memory leaves a targetless receipt in the instance audit. Exclude it before LIMIT.
    const conditions = ["project=@project", "(target IS NOT NULL OR action NOT IN ('memory.write','memory.invalidate'))"];
    if (actor) conditions.push("actor=@actor");
    if (action) conditions.push("action=@action");
    if (from) conditions.push("createdAt>=@from");
    if (until) conditions.push("createdAt<@until");
    if (before !== undefined) conditions.push("id<@before");
    const rows = this.db.prepare(`SELECT id,createdAt,actor,action,project,target,role,revision FROM team_audit
      WHERE ${conditions.join(" AND ")} ORDER BY id DESC LIMIT @limit`)
      .all({ project, actor, action, from, until, before, limit }) as TeamAuditEntry[];
    return rows.map(({ target, role, revision, ...row }) => ({
      ...row, ...(target && { target }), ...(role && { role }), ...(revision != null && { revision }),
    }));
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
      ...row, ...(project && { project }), ...(target && { target }), ...(role && { role }), ...(revision != null && { revision }),
    }));
  }

  adminProjects(now: string): TeamAdminProject[] {
    // 只聚合每项任务的当前版本。失权或过期后的状态与 currentTask 的读取规则一致。
    const rows = this.db.prepare(`WITH task_states AS (
      SELECT t.project, ${this.taskStateSql()} AS state
      FROM team_tasks t JOIN team_task_events e USING(project,cursor)
    ), totals AS (
      SELECT project,state,COUNT(*) AS count FROM task_states GROUP BY project,state
    ), records AS (
      SELECT project,COUNT(*) AS count FROM (SELECT project,kind,key FROM team_records WHERE kind IN ('spec','decision','progress','handoff') GROUP BY project,kind,key) AS record_keys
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

// Business connections only use these fixed read-only operations. Identifiers
// come from an authorized catalog, and are always quoted for the target driver.
export const businessSql = {
  pgBegin: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
  mysqlTimeout: "SET SESSION max_execution_time = 3000, lock_wait_timeout = 2",
  mysqlBegin: "START TRANSACTION READ ONLY",
  rollback: "ROLLBACK",
  catalog(engine: "mysql" | "postgresql", target?: string) {
    return engine === "postgresql" ? `
    SELECT t.relname::text, a.attname::text
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid
    JOIN pg_catalog.pg_type y ON y.oid = a.atttypid
    WHERE n.nspname::text = $1 AND t.relkind = 'r' AND t.relpersistence = 'p'
      AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
      AND y.typnamespace = 'pg_catalog'::regnamespace AND y.typname IN
        ('bool','int2','int4','int8','float4','float8','numeric','bpchar','varchar','text',
         'date','time','timetz','timestamp','timestamptz','uuid')
      AND has_schema_privilege(n.oid, 'USAGE') AND has_column_privilege(t.oid, a.attnum, 'SELECT')
      ${target === undefined ? "" : "AND t.relname::text = $2"}
    ORDER BY t.relname, a.attnum LIMIT 4096` : `
    SELECT c.TABLE_NAME, c.COLUMN_NAME
    FROM information_schema.COLUMNS c
    JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
    WHERE CAST(c.TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY) AND t.TABLE_TYPE = 'BASE TABLE'
      AND t.ENGINE = 'InnoDB' AND c.GENERATION_EXPRESSION = '' AND c.EXTRA NOT LIKE '%INVISIBLE%'
      AND FIND_IN_SET('select', c.PRIVILEGES) > 0
      AND c.DATA_TYPE IN ('tinyint','smallint','mediumint','int','bigint','decimal','float','double',
        'char','varchar','tinytext','text','mediumtext','longtext','date','time','datetime','timestamp','year')
      ${target === undefined ? "" : "AND CAST(c.TABLE_NAME AS BINARY) = CAST(? AS BINARY)"}
    ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION LIMIT 4096`;
  },
  preview(engine: "mysql" | "postgresql", schema: string, table: string, selected: string[], limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("Invalid preview limit");
    const pg = engine === "postgresql";
    const q = pg ? '"' : "`";
    const quote = (name: string) => q + name.replaceAll(q, q + q) + q;
    const from = (pg ? "ONLY " : "") + quote(schema) + "." + quote(table);
    const fields = selected.map(c => pg ? `pg_catalog.left(${quote(c)}::text, 256)`
      : `LEFT(CAST(${quote(c)} AS CHAR CHARACTER SET utf8mb4), 256)`);
    return {
      lock: `SELECT 1 FROM ${from} LIMIT 0`,
      read: `SELECT ${fields.join(", ")} FROM ${from} LIMIT ${limit}`,
    };
  },
};

// Anonymous, disposable join table. SQLite can spill pages instead of keeping
// every call site in the JS heap. No connection to a project or a team DB.
export function openScanJoins() {
  const db = new Database("");
  try {
    db.exec(`PRAGMA journal_mode=OFF;
      PRAGMA cache_size=-2048;
      CREATE TABLE facts (kind TEXT, lookup TEXT, value TEXT);
      CREATE INDEX matching ON facts(kind, lookup);
      BEGIN`);
    const insert = db.prepare("INSERT INTO facts VALUES (?, ?, ?)");
    const clients = db.prepare("SELECT value FROM facts WHERE kind='client' ORDER BY rowid").pluck();
    const find = db.prepare("SELECT value FROM facts WHERE kind=? AND lookup=? ORDER BY rowid LIMIT ?").pluck();
    return {
      add(kind: "client" | "server" | "use", key: string, value: string) { insert.run(kind, key, value); },
      clients() { return clients.iterate() as IterableIterator<string>; },
      find(kind: "server" | "use", key: string, limit: number) {
        return find.all(kind, key, limit) as string[];
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// 每组输入与参数使用独立的本地缓存。正在扫描的结果单独暂存，只有 finish 才替换成功基线。
const scanState = `CREATE TABLE scan_state (
  id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, generation INTEGER NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1))
) STRICT`;
const scanFiles = `CREATE TABLE scan_files (
  key TEXT PRIMARY KEY, saved TEXT, pending TEXT, seen INTEGER NOT NULL,
  CHECK(saved IS NOT NULL OR pending IS NOT NULL)
) STRICT`;

export function scanCacheStore(file: string, identity: string, resume: boolean, create: boolean) {
  let db: Database.Database;
  const noScan = new Error("没有相同参数的未完成扫描可供续扫");
  const busy = new Error("本地扫描缓存已有其他写入，请稍后重试");
  function close() {
    if (db?.open) db.close(); // 自动回滚未提交的批次。
  }
  function protect<T>(fn: () => T): T {
    try { return fn(); }
    catch (error) {
      close();
      if (error === noScan) throw noScan;
      if (error === busy || (error instanceof Database.SqliteError && error.code === "SQLITE_BUSY")) throw busy;
      throw new Error("本地扫描缓存损坏、版本不兼容或不可读写");
    }
  }
  return protect(() => {
    db = new Database(file, { fileMustExist: true, timeout: 0 });
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN IMMEDIATE");
    if (create) {
      db.exec(scanState);
      db.exec(scanFiles);
      db.prepare("INSERT INTO scan_state VALUES (1, ?, 0, 0)").run(identity);
    } else {
      const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").pluck().all();
      if (schema.length !== 2 || schema[0] !== scanFiles || schema[1] !== scanState ||
          db.pragma("journal_mode", { simple: true }) !== "delete" ||
          db.pragma("quick_check", { simple: true }) !== "ok") throw new Error();
      const state = db.prepare("SELECT identity, active FROM scan_state").get() as { identity: string; active: number } | undefined;
      if (state?.identity !== identity) throw new Error();
      if (resume && !state.active) throw noScan;
    }
    if (!resume) db.exec("DELETE FROM scan_files WHERE saved IS NULL; UPDATE scan_files SET pending=NULL WHERE pending IS NOT NULL");
    const generation = db.prepare("UPDATE scan_state SET generation=generation+1, active=1 RETURNING generation").pluck().get();
    const current = db.prepare("SELECT generation FROM scan_state").pluck();
    // 提交后立即重新独占写入。间隙内若有其他进程接手，本进程不得继续。
    function checkpoint() {
      protect(() => {
        db.exec("COMMIT; BEGIN IMMEDIATE");
        if (current.get() !== generation) throw busy;
      });
    }
    checkpoint();
    const read = db.prepare("UPDATE scan_files SET seen=? WHERE key=? RETURNING coalesce(pending,saved)").pluck();
    const write = db.prepare(`INSERT INTO scan_files(key,pending,seen) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET pending=excluded.pending,seen=excluded.seen`);
    const digest = (key: string, value: string) => hash("sha256", identity + key + value);
    return {
      get(key: string) {
        return protect(() => {
          const record = read.get(generation, key) as string | undefined;
          if (record === undefined) return;
          const value = record.slice(64);
          if (digest(key, value) !== record.slice(0, 64)) throw new Error();
          return value;
        });
      },
      put(key: string, value: string) {
        protect(() => {
          if (!/^[0-9a-f]{64}$/.test(key)) throw new Error();
          JSON.parse(value);
          write.run(key, digest(key, value) + value, generation);
        });
      },
      checkpoint,
      finish() {
        protect(() => {
          db.prepare("DELETE FROM scan_files WHERE seen<>?").run(generation);
          db.exec(`UPDATE scan_files SET saved=pending,pending=NULL WHERE pending IS NOT NULL;
            UPDATE scan_state SET active=0; COMMIT`);
          close();
        });
      },
      close,
    };
  });
}

// 这五份投影与追加写入时的 JSON 一致。记忆的 status 按写入时刻重建，不能按备份时间判断。
function* teamBackupArchives(db: Database.Database) {
  const projections = {
    records: "SELECT file_id,project,kind,key,revision,content,author,createdAt FROM team_records",
    memories: `SELECT file_id,project,scope,NULLIF(feature,'') feature,key,revision,content,source,author,
      createdAt,expiresAt,reason,CASE WHEN invalidated THEN 'invalidated'
        WHEN expiresAt<=createdAt THEN 'expired' ELSE 'active' END status FROM team_memories`,
    tasks: `SELECT e.file_id,e.event,e.project,e.key,e.cursor,e.revision,t.cursor AS head,t.done,
      t.assignee,t.lease_hash IS NOT NULL AS leased,
      CASE WHEN e.cursor=t.cursor THEN (SELECT json_group_array(d.dependency)
        FROM team_task_dependencies d WHERE d.project=e.project AND d.key=e.key) END AS dependencies
      FROM team_task_events e LEFT JOIN team_tasks t USING(project,key)`,
    invitations: `SELECT e.file_id,i.id,i.project,i.member,i.role,i.expiresAt,e.action,e.createdAt
      FROM team_invitation_events e JOIN team_invitations i ON i.id=e.invitation`,
    audit: "SELECT file_id,id,createdAt,actor,action,project,target,role,revision FROM team_audit",
  };
  for (const [folder, sql] of Object.entries(projections)) {
    const rows = db.prepare<[], { file_id: string; [key: string]: unknown }>(sql + " ORDER BY file_id");
    for (const { file_id, ...row } of rows.iterate()) {
      const expected = folder === "tasks" ? JSON.parse(row.event as string)
        : Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
      if (folder === "tasks") {
        if (["project", "key", "cursor", "revision"].some(field => row[field] !== expected[field]) ||
            typeof row.head !== "number" || row.head < expected.cursor) {
          throw new Error("团队任务与事件不一致");
        }
        if (row.head === expected.cursor) {
          // 旧版撤权可直接清空指派和租约，历史快照仍可能显示原持有人。
          if (row.done !== Number(expected.state === "done") ||
              (row.assignee !== null && row.assignee !== (expected.owner ?? expected.to)) ||
              row.leased !== Number(row.assignee !== null && expected.state === "active")) {
            throw new Error("团队任务状态与事件不一致");
          }
          // 仅核对最新事件。按 (project,key) 主键前缀查询，数据库顺序可不同于声明顺序。
          const dependencies: string[] = JSON.parse(row.dependencies as string);
          const declared = new Set<string>(expected.dependsOn);
          if (!Array.isArray(expected.dependsOn) || declared.size !== expected.dependsOn.length ||
              declared.size !== dependencies.length || dependencies.some(key => !declared.has(key))) {
            throw new Error("团队任务依赖与事件不一致");
          }
        }
      }
      yield { folder, id: file_id, expected };
    }
  }
}

/** 文件源必须真正取得独占锁，readonly 的 BEGIN EXCLUSIVE 实际仍可并发写入。
 * 校验/恢复只打开已读取的备份字节，避免路径二次打开及 SQLite 修改输入。 */
export function withTeamBackup<T>(source: string | Buffer, inspect: (
  bytes: Buffer, archives: ReturnType<typeof teamBackupArchives>,
  integrations: Iterable<{ id: string; payload: string; revision: number }>,
) => T): T {
  const db = new Database(source, { readonly: Buffer.isBuffer(source), fileMustExist: true, timeout: 0 });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    const run = db.transaction(() => {
      // v7 标准 DDL 的摘要（按对象名排序，折叠空白）。拒绝同名但被替换的触发器及额外对象。
      // ANALYZE 可按需创建 SQLite 内部统计表。仅接受其原生定义。
      const schema = db.prepare<[], string>(`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL
        AND NOT (type='table' AND (
          (name='sqlite_stat1' AND sql='CREATE TABLE sqlite_stat1(tbl,idx,stat)') OR
          (name='sqlite_stat4' AND sql='CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)')
        )) ORDER BY name`)
        .pluck().all().map(sql => sql.replace(/\s+/g, " "));
      if (db.pragma("user_version", { simple: true }) !== 7 ||
          hash("sha256", JSON.stringify(schema)) !== "3c3a54a955c2bc25569a39c9c5e36176ca991cb2eb7a492dab106aad176fe57d" ||
          db.pragma("integrity_check", { simple: true }) !== "ok" ||
          db.prepare("PRAGMA foreign_key_check").get() ||
          db.prepare(`SELECT 1 FROM team_changes c JOIN team_records r ON c.record_id=r.id
            WHERE r.project<>c.project OR r.kind NOT IN
              ('spec','decision','progress','handoff','knowledge','policy','proposal','gate','archive') LIMIT 1`).get() ||
          db.prepare(`SELECT 1 FROM team_changes c JOIN team_memories m ON c.memory_id=m.id
            WHERE m.project<>c.project OR m.scope NOT IN ('project','feature') LIMIT 1`).get() ||
          db.prepare(`SELECT 1 FROM team_invitations i LEFT JOIN team_invitation_events e
            ON i.id=e.invitation AND e.action='create' GROUP BY i.id HAVING COUNT(e.file_id)<>1 LIMIT 1`).get() ||
          db.prepare(`SELECT 1 FROM team_tasks t JOIN team_task_events e USING(project,cursor)
            WHERE t.key<>e.key LIMIT 1`).get()) throw new Error("团队库校验失败");
      const integrations = db.prepare<[], { id: string; payload: string; revision: number }>(
        "SELECT id,payload,revision FROM team_integrations");
      return inspect(typeof source === "string" ? db.serialize() : source, teamBackupArchives(db), integrations.iterate());
    });
    return typeof source === "string" ? run.exclusive() : run.deferred();
  } finally { db.close(); }
}
