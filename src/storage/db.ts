import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

/** 所有本地数据的存放目录：默认 ~/.devguard，可用 DEVGUARD_HOME 覆盖。 */
export function devguardHome(): string {
  const home = process.env.DEVGUARD_HOME ?? join(homedir(), ".devguard");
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
];

export function openDb(file?: string): Database.Database {
  const db = new Database(file ?? join(devguardHome(), "devguard.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const version = db.pragma("user_version", { simple: true }) as number;
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]);
      db.pragma(`user_version = ${i + 1}`);
    })();
  }
  return db;
}

/** 测试用：内存数据库 */
export function openMemoryDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  for (const m of MIGRATIONS) db.exec(m);
  return db;
}
