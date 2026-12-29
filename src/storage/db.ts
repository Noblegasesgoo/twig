import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BASELINE_MIGRATION, HANDOFF_MIGRATION, SCOPE_MIGRATION } from "./repositories.js";
import { snapshotBytes } from "./snapshot.js";
import Database from "better-sqlite3";

function deprecate(msg: string): void {
  console.error(`[twig] 弃用提示：${msg}`);
}

/** 所有本地数据的存放目录：默认 ~/.twig，可用 TWIG_HOME 覆盖。
 *  旧环境变量 DEVGUARD_HOME 仍兼容读取（打弃用提示）。 */
export function twigHomePath(): string {
  let home = process.env.TWIG_HOME;
  if (!home && process.env.DEVGUARD_HOME) {
    home = process.env.DEVGUARD_HOME;
    deprecate("DEVGUARD_HOME 已更名为 TWIG_HOME，旧变量仍生效但即将移除，请尽快迁移。");
  }
  home ??= join(homedir(), ".twig");
  return home;
}

export function twigHome(): string {
  const home = twigHomePath();
  mkdirSync(home, { recursive: true });
  return home;
}

const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    root_path TEXT NOT NULL UNIQUE,
    archive_root TEXT NOT NULL,
    spec_file TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );
  CREATE TABLE features (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '待澄清',
    main_session TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    UNIQUE(project_id, key)
  );
  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    feature_key TEXT NOT NULL,
    seq INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    started_at TEXT NOT NULL DEFAULT '',
    ended_at TEXT,
    UNIQUE(project_id, feature_key, seq)
  );
  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    feature_key TEXT NOT NULL,
    seq INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    UNIQUE(project_id, feature_key, seq)
  );
  CREATE TABLE spec_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    UNIQUE(project_id, version)
  );
  CREATE TABLE handoff_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    ok INTEGER NOT NULL,
    report TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );
  `,
  // v2：反向同步基线与多 Session 并发锁
  `
  CREATE TABLE IF NOT EXISTS file_sync (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    hash TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    PRIMARY KEY (project_id, path)
  );
  CREATE TABLE IF NOT EXISTS session_locks (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    feature_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    acquired_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    PRIMARY KEY (project_id, feature_key)
  );
  `,
  // v3：分支与依赖排队（新需求子分支规则）
  `
  ALTER TABLE features ADD COLUMN task_type TEXT NOT NULL DEFAULT '';
  ALTER TABLE features ADD COLUMN branch TEXT NOT NULL DEFAULT '';
  ALTER TABLE features ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';
  `,
  // v4：质量命令执行记录（run_quality 结果，供 check 检查项与看板趋势消费）
  `
  CREATE TABLE IF NOT EXISTS quality_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    ok INTEGER NOT NULL,
    summary TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
  );
  `,
  // v5：档案存储位置（project=随仓库走（存量默认）；twig=集中托管在 ~/.twig/archives/）
  `
  ALTER TABLE projects ADD COLUMN archive_location TEXT NOT NULL DEFAULT 'project';
  `,
  BASELINE_MIGRATION,
  HANDOFF_MIGRATION,
  SCOPE_MIGRATION,
];

/** 首次启动时把旧版 ~/.devguard/devguard.db 整体拷贝到默认数据目录 ~/.twig/twig.db（旧文件保留不动）。
 *  仅在数据目录为默认 ~/.twig（即调用方未显式指定 TWIG_HOME/DEVGUARD_HOME）时执行：
 *  显式指定（测试/隔离环境）时跳过，避免把真实旧数据拷进隔离目录。 */
function migrateLegacyDb(target: string): void {
  if (existsSync(target)) return;
  const legacy = join(homedir(), ".devguard", "devguard.db");
  if (existsSync(legacy)) {
    // Only publish a complete image. A concurrent opener must never replace the winner.
    const dir = mkdtempSync(join(dirname(target), ".legacy-"));
    try {
      const image = join(dir, "snapshot");
      writeFileSync(image, snapshotBytes(legacy), { mode: 0o600, flush: true });
      try {
        linkSync(image, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST" && existsSync(target)) return;
        throw error;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    console.error("[twig] 已把旧版本地库 ~/.devguard/devguard.db 自动迁移到 ~/.twig/twig.db（旧文件保留未动，确认无误后可自行删除 ~/.devguard）。");
  }
}

/** 调用方是否显式指定了数据目录（TWIG_HOME 或旧 DEVGUARD_HOME）。 */
function homeExplicitlySet(): boolean {
  return Boolean(process.env.TWIG_HOME) || Boolean(process.env.DEVGUARD_HOME);
}

export class IncompatibleSchemaError extends Error {
  constructor(readonly version: number) {
    super(version > schemaVersion ? "数据库版本较新，请升级 twig" : "数据库版本过旧，请备份后用 twig init 升级");
  }
}

export function openDb(file?: string, minVersion = 0): Database.Database {
  const target = file ?? join(twigHome(), "twig.db");
  if (!file && !homeExplicitlySet()) migrateLegacyDb(target);
  const db = new Database(target);
  const checkedVersion = () => {
    const version = db.pragma("user_version", { simple: true }) as number;
    if (version < minVersion || version > schemaVersion) {
      if (version === 0 && db.pragma("schema_version", { simple: true }) === 0) return 0;
      throw new IncompatibleSchemaError(version);
    }
    return version;
  };
  try {
    // Web 的旧页面可能仍会提交写请求。先检查兼容性，避免切换不兼容库的日志模式。
    checkedVersion();
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    // 在写锁内重读版本，避免两个首次写入者重复执行 ALTER TABLE。
    db.transaction(() => {
      const version = checkedVersion();
      for (let i = version; i < MIGRATIONS.length; i++) {
        db.exec(MIGRATIONS[i]);
        db.pragma(`user_version = ${i + 1}`);
      }
    }).immediate();
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** 恢复已有项目库时绝不创建或迁移目标库。 */
export function openExistingDb(file: string): Database.Database {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma("foreign_keys = ON");
    if (db.pragma("user_version", { simple: true }) !== schemaVersion) throw new Error("目标数据库版本变化");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** 独立内存库，用于验证与构造新库。 */
export function openMemoryDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  for (const m of MIGRATIONS) db.exec(m);
  db.pragma(`user_version = ${MIGRATIONS.length}`);
  return db;
}

export const schemaVersion = MIGRATIONS.length;

/** SQLite 即便 readonly 也可能新建 WAL/SHM。只反序列化稳定的内存副本，绝不忽略待合入的日志。 */
export function withSnapshot<T>(read: (db: Database.Database, version: number) => T): T {
  const db = openSnapshot();
  try {
    return read(db, db.pragma("user_version", { simple: true }) as number);
  } finally {
    db.close();
  }
}

export function openSnapshot(allowEmpty = false): Database.Database {
  const file = join(twigHomePath(), "twig.db");
  if (allowEmpty && !existsSync(file)) return openMemoryDb();
  if (!existsSync(file)) throw new Error(`数据库不存在：${file}，请检查 TWIG_HOME 或运行 twig init`);
  return new Database(snapshotBytes(file), { readonly: true });
}
