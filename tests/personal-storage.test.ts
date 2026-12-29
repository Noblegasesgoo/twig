import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { IncompatibleSchemaError, openDb, openMemoryDb, schemaVersion } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "twig-migrate-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("旧库的 WAL 含已提交事务，两个首次启动者都保留旧数据和彼此写入", async () => {
  mkdirSync(join(home, ".devguard"));
  const path = join(home, ".devguard", "devguard.db");
  const old = openDb(path);
  try {
    old.exec("CREATE TABLE witness (value TEXT UNIQUE); INSERT INTO witness VALUES ('main')");
    old.pragma("wal_checkpoint(TRUNCATE)");
    old.exec("INSERT INTO witness VALUES ('wal')");
    const original = [path, path + "-wal"].map(file => readFileSync(file));
    const start = (id: string) => promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module",
      "-e", `import { openDb } from './src/storage/db.ts';
        const db = openDb();
        db.prepare("INSERT INTO witness VALUES (?)").run(process.argv[1]);
        db.close();`, id], {
      env: { HOME: home, PATH: process.env.PATH, USERPROFILE: home, SystemRoot: process.env.SystemRoot },
    });
    const runs = await Promise.allSettled([start("a"), start("b")]);
    for (const result of runs) if (result.status === "rejected") throw result.reason;
    const migrated = openDb(join(home, ".twig", "twig.db"));
    try {
      expect(migrated.prepare("SELECT value FROM witness ORDER BY value").pluck().all()).toEqual(["a","b","main","wal"]);
    } finally { migrated.close(); }
    expect(readdirSync(join(home, ".twig"))).not.toContainEqual(expect.stringMatching(/^\.legacy-/));
    expect([path, path + "-wal"].every((file, index) => readFileSync(file).equals(original[index]))).toBe(true);
  } finally { old.close(); }
}, 20000);

it("默认打开更高版本个人库不会切换日志格式", () => {
  const file = join(home, "future.db");
  const future = new Database(file);
  future.pragma("journal_mode = DELETE");
  future.pragma("user_version = " + (schemaVersion + 1));
  future.close();
  const bytes = readFileSync(file);
  expect(() => openDb(file)).toThrow(IncompatibleSchemaError);
  expect(readFileSync(file).equals(bytes)).toBe(true);
  expect(readdirSync(home)).toEqual(["future.db"]);
});

it("个人会话、决策、规范均按领域模型映射字段", () => {
  const db = openMemoryDb();
  try {
    const repo = new Repositories(db);
    const { id } = repo.upsertProject("test", home, "doc", "doc/spec.md");
    const session = repo.appendSession(id, "key", "title", "detail", "start", "end");
    expect(session).toMatchObject({ projectId: id, featureKey: "key", startedAt: "start", endedAt: "end" });
    expect(repo.latestSession(id, "key")).toEqual(session);
    expect(repo.listSessions(id, "key")).toEqual([session]);
    const decision = repo.appendDecision(id, "key", "title", "body");
    expect(decision).toMatchObject({ projectId: id, featureKey: "key", createdAt: expect.any(String) });
    expect(repo.listDecisions(id, "key")).toEqual([decision]);
    repo.saveSpec(id, "1", "contents", "template");
    expect(repo.latestSpec(id)).toMatchObject({ projectId: id, template: "template", createdAt: expect.any(String) });
    expect(repo.getSpecVersion(id, "1")).toEqual(repo.latestSpec(id));
  } finally { db.close(); }
});
