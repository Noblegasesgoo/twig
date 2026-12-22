import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { archiveBase } from "../src/services/archivePaths.js";
import { sha1 } from "../src/services/syncService.js";
import { openDb, openSnapshot } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { startWebServer, type WebServerHandle } from "../src/web/server.js";

let dir: string, home: string, root: string, base: string, server: WebServerHandle;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-legacy-web-")));
  home = join(dir, "source");
  root = join(dir, "project");
  mkdirSync(root);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("TWIG_HOME", home);
  server = await startWebServer(undefined);
  base = `http://${server.host}:${server.port}/api/`;
});
afterEach(async () => {
  await server.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

// 仅测试夹具逆向移除各迁移新增的列和表，确保实际缺列，不能只改版本号。
function fixture(version: number, archiveLocation: "project" | "twig" = "project") {
  const db = openDb();
  const repos = new Repositories(db);
  const cfg = { name: "sample", archiveLocation, archiveRoot: "docs", specFile: "docs/spec.md" };
  const project = repos.upsertProject(cfg.name, root, cfg.archiveRoot, cfg.specFile, archiveLocation);
  const { id, specFile } = project;
  const archive = archiveBase(project);
  mkdirSync(join(archive, cfg.archiveRoot), { recursive: true });
  writeFileSync(join(archive, specFile), "# local");
  writeFileSync(join(root, ".twig.json"), JSON.stringify(cfg));
  repos.upsertFeature(id, "api", { title: "接口", status: "开发中" });
  repos.appendSession(id, "api", "标题", "旧会话", "2025-01-01", null);
  repos.appendDecision(id, "api", "决定", "保留");
  repos.acquireLock(id, "api", "owner");
  repos.saveSpec(id, "1.0.0", "# original");
  repos.upsertFileHash(id, specFile, sha1("# original"));
  repos.recordHandoff(id, false, '{"errors":["pending"]}');
  const records = repos.projectRecords(id);
  db.pragma("wal_checkpoint(TRUNCATE)");
  if (version < 8) db.exec("ALTER TABLE session_locks DROP COLUMN generation; ALTER TABLE session_locks DROP COLUMN scope;");
  if (version < 7) db.exec("DROP TABLE feature_handoffs");
  if (version < 6) db.exec("DROP TABLE archive_copies; ALTER TABLE spec_versions DROP COLUMN template_content;");
  db.pragma(`user_version = ${version}`);
  return { db, project, records };
}

function diskState() {
  return ["twig.db", "twig.db-wal", "twig.db-shm"].map(file => {
    const path = join(home, file);
    return [statSync(path, { bigint: true }).mtimeNs, readFileSync(path)];
  });
}

it("空目录只读和错误路由不建库，显式写入仍可建库", async () => {
  expect(await (await fetch(base + "projects")).json()).toEqual({ projects: [] });
  for (const method of ["POST", "PUT"]) {
    expect((await fetch(base + "unknown", { method })).status).toBe(404);
    for (const path of ["projects", "overview"]) {
      expect((await fetch(base + path, { method })).status).toBe(405);
    }
  }
  expect(statSync(home, { throwIfNoEntry: false })).toBeUndefined();
  const init = await fetch(base + "upgrade-spec", { method: "POST" });
  expect(init.status).toBe(200);
  expect(await init.json()).toEqual({ results: [] });
  const db = openSnapshot();
  try { expect(new Repositories(db).version).toBe(8); } finally { db.close(); }
});

it.each([5, 6, 7, 8, 9])("活动 WAL v%i 只读不碰主库和旁路文件，显式写入遵守版本边界", async version => {
  const { db, project } = fixture(version);
  try {
    const before = diskState();
    for (const route of ["overview", "projects"]) {
      const res = await fetch(base + route);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const data = await res.json();
      if (version === 5 || version === 9) {
        expect(res.status).toBe(409);
        expect(data).toMatchObject({ code: "INCOMPATIBLE_SCHEMA", version });
        for (const text of [`v${version}`, "备份", "TWIG_HOME", "twig doctor", "恢复"]) expect(data.error).toContain(text);
        if (version === 5) expect(data.error).toContain("twig init");
        else {
          expect(data.error).toContain("更新 twig");
          expect(data.error).not.toContain("twig init");
        }
      } else {
        expect(res.status).toBe(200);
        if (route === "projects") expect(data).toEqual({ projects: [{ name: "sample" }] });
        else expect(data.projects).toMatchObject([{ name: "sample", features: [{ key: "api", lock: { sessionId: "owner" } }] }]);
      }
    }
    expect((await fetch(base + "projects", { method: "POST" })).status).toBe(405);
    expect((await fetch(base + "unknown", { method: "PUT" })).status).toBe(404);
    expect(diskState()).toEqual(before);

    const write = await fetch(base + "handoff/sample", { method: "POST" });
    if (version === 5 || version === 9) {
      expect(write.status).toBe(409);
      expect(await write.json()).toMatchObject({ code: "INCOMPATIBLE_SCHEMA", version });
      expect(new Repositories(db).version).toBe(version);
      expect(readFileSync(join(home, "twig.db-wal"))).toEqual(before[1][1]);
    } else {
      expect(write.status).toBe(200);
      const repos = new Repositories(db);
      expect(repos.version).toBe(8);
      expect(repos.listHandoffRuns(project.id)).toHaveLength(2);
    }
  } finally { db.close(); }
});

it.each([5, 9])("旧页面提交保存前拒绝 v%i，保留原数据库日志模式和档案", async version => {
  const { db, project } = fixture(version);
  db.pragma("journal_mode = DELETE");
  db.close();
  const file = join(home, "twig.db");
  const before = readFileSync(file);
  const res = await fetch(base + "file/sample", {
    method: "PUT", body: JSON.stringify({ path: project.specFile, content: "意外覆盖" }),
  });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "INCOMPATIBLE_SCHEMA", version });
  expect(readFileSync(file)).toEqual(before);
  expect(readFileSync(join(root, project.specFile), "utf8")).toBe("# local");
});

it.each(["project", "twig"] as const)("v5 备份副本经 twig init 到 v8，%s 档案与历史基线分离，重启幂等并可还原", async location => {
  const { db, project, records } = fixture(5, location);
  const backup = join(dir, "backup.db");
  const work = join(dir, "copy");
  mkdirSync(work);
  const cli = (cmd: string) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", cmd, "--root", root],
    { encoding: "utf8", env: { ...process.env, TWIG_HOME: work } });
  try {
    await db.backup(backup);
    const savedProject = join(dir, "saved-project");
    cpSync(root, savedProject, { recursive: true });
    const savedArchives = join(dir, "saved-archives");
    if (location === "twig") cpSync(join(home, "archives"), savedArchives, { recursive: true });
    const before = diskState();
    copyFileSync(backup, join(work, "twig.db"));
    if (location === "twig") cpSync(savedArchives, join(work, "archives"), { recursive: true });
    vi.stubEnv("TWIG_HOME", work);
    expect(cli("doctor").stdout).toContain("v5");
    for (let i = 0; i < 2; i++) {
      const init = cli("init");
      expect(init.status, init.stderr).toBe(0);
      const copy = openSnapshot();
      try {
        const repos = new Repositories(copy);
        expect(repos.version).toBe(8);
        repos.checkIntegrity();
        expect(copy.pragma("foreign_key_check")).toEqual([]);
        expect(repos.listProjects()).toEqual([project]);
        expect(repos.projectRecords(project.id)).toEqual(records);
        expect(repos.scopedLocks(project.id)).toMatchObject([{ key: "api", session: "owner", generation: "", paths: [] }]);
        expect(readFileSync(join(archiveBase(project), project.specFile), "utf8")).toBe("# local");
      } finally { copy.close(); }
    }
    expect((await fetch(base + "overview")).status).toBe(200);
    const restored = join(dir, "restored");
    mkdirSync(restored);
    renameSync(root, join(dir, "migrated-project"));
    cpSync(savedProject, root, { recursive: true });
    if (location === "twig") cpSync(savedArchives, join(restored, "archives"), { recursive: true });
    copyFileSync(backup, join(restored, "twig.db"));
    vi.stubEnv("TWIG_HOME", restored);
    const old = openSnapshot();
    try {
      const repos = new Repositories(old);
      expect(repos.version).toBe(5);
      expect(repos.listProjects()).toEqual([project]);
      expect(readFileSync(join(archiveBase(project), project.specFile), "utf8")).toBe("# local");
      expect(readFileSync(join(root, ".twig.json"))).toEqual(readFileSync(join(savedProject, ".twig.json")));
      expect(repos.listSessions(project.id, "api")).toMatchObject([{ content: "旧会话" }]);
      expect(repos.getFileHash(project.id, project.specFile)).toBe(sha1("# original"));
    } finally { old.close(); }
    expect(diskState()).toEqual(before);
  } finally { db.close(); }
}, 20000);

it("v7 迁移中途失败时回滚 v6 变更，保留原库版本和记录", () => {
  const { db, project } = fixture(5);
  db.exec("CREATE TABLE feature_handoffs (id INTEGER)");
  db.close();
  expect(() => openDb()).toThrow(/feature_handoffs/);
  const reverted = openSnapshot();
  try {
    const repos = new Repositories(reverted);
    expect(repos.version).toBe(5);
    expect(reverted.pragma("table_info(archive_copies)")).toEqual([]);
    expect(repos.listHandoffRuns(project.id)).toMatchObject([{ ok: 0, report: '{"errors":["pending"]}' }]);
  } finally { reverted.close(); }
});
