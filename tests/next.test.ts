import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchiveService } from "../src/services/archiveService.js";
import { Collaboration } from "../src/services/collaboration.js";
import { FeatureService } from "../src/services/featureService.js";
import { openDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import type { Project } from "../src/domain/types.js";

let dir: string, root: string, home: string;
let db: ReturnType<typeof openDb>, repos: Repositories, project: Project, svc: Collaboration;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-next-")));
  root = join(dir, "repo");
  home = join(dir, "home");
  mkdirSync(root);
  vi.stubEnv("TWIG_HOME", home);
  db = openDb();
  repos = new Repositories(db);
  project = repos.upsertProject("demo", root, "docs", "docs/spec.md");
  svc = new Collaboration(repos, project);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function feature(key: string, status: string, dependsOn: string[] = []) {
  repos.upsertFeature(project.id, key, { status, dependsOn, title: "任务 " + key, branch: "work-" + key, mainSession: "A" });
}

it("按实际持锁会话和阻塞分类，登记主会话、旁观和超时都不构成接管", () => {
  expect(svc.nextActions().items).toEqual([]);
  feature("my", "开发中");
  feature("active", "验证中");
  feature("closed", "已完成");
  feature("queued", "排队中", ["closed"]);
  feature("idea", "待确认");
  feature("paused", "阻塞");
  feature("peer", "开发中");
  repos.acquireLock(project.id, "my", "A");
  repos.acquireLock(project.id, "peer", "B");
  const locks = repos.scopedLocks(project.id);
  const view = svc.nextActions({ session: "A" });
  expect(view.items.map(f => f.key)).toEqual(["my", "active", "queued", "idea", "paused", "peer", "closed"]);
  expect(view.counts).toEqual({ continue: 1, review: 1, restart: 1, clarify: 1, blocked: 1, held: 1, done: 1 });
  expect(view.items[1]).toMatchObject({ branch: "work-active", onDisk: false, holder: null, next: expect.stringContaining("doctor") });
  expect(svc.nextActions().counts).toMatchObject({ continue: 0, held: 2 });
  expect(svc.nextActions({ session: "B", key: "peer" }).items[0].action).toBe("continue");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 86400000);
  expect(svc.nextActions({ session: "A", key: "peer" }).items[0]).toMatchObject({
    action: "held", holder: "B", stale: true, next: expect.stringContaining("禁止自动接管"),
  });
  expect(repos.scopedLocks(project.id)).toEqual(locks);
});

it("依赖重开后保留锁并显示传递阻塞，解除时区分继续、复核、重开且不代为执行", () => {
  feature("base", "已完成");
  feature("api", "已完成", ["base"]);
  feature("client", "开发中", ["api"]);
  feature("tests", "排队中", ["api"]);
  repos.acquireLock(project.id, "client", "A");
  feature("base", "开发中");
  const item = (key: string) => svc.nextActions({ key, session: "A" }).items[0];
  expect(item("client")).toMatchObject({ action: "blocked", holder: "A", blockedBy: ["api"],
    trace: { paths: [{ path: ["client", "api", "base"], kind: "unfinished", status: "开发中" }] } });
  expect(item("api").waitingOnMe).toEqual(["client", "tests"]);
  expect(item("base").waitingOnMe).toEqual(["api"]);
  const rendered = svc.overview().features.find(f => f.key === "client")!;
  expect(rendered).toMatchObject({ action: "blocked", revision: item("client").revision, trace: item("client").trace });
  feature("base", "已完成");
  expect(item("client").action).toBe("continue");
  expect(item("tests").action).toBe("restart");
  expect(() => svc.acquire("tests", "A", item("tests").revision)).toThrow(/重新开工/);
  expect(repos.getFeature(project.id, "tests")?.status).toBe("排队中");
  repos.releaseLock(project.id, "client", "A");
  expect(item("client").action).toBe("review");
});

it("计划路径只比对本项目，精确排除当前功能和会话，保留同会话其他功能与未知范围", () => {
  const other = repos.upsertProject("other", join(dir, "other"), "docs", "docs/spec.md");
  repos.acquireLock(other.id, "other", "A");
  for (const [key, session] of [["api", "A"], ["ui", "A"], ["unknown", "C"]]) repos.acquireLock(project.id, key, session);
  svc.declare("api", "A", ["src"]);
  svc.declare("ui", "A", ["src/Api/file.ts", "src/api2"]);
  const before = repos.scopedLocks(project.id);
  const opts = { key: "api", session: "A", paths: ["./src//api", "src\\api"] };
  const scope = svc.nextActions(opts).scope!;
  expect(scope).toEqual({ paths: ["src/api"], unknown: [{ key: "unknown", session: "C" }],
    conflicts: [{ key: "ui", session: "A", path: "src/api", other: "src/Api/file.ts" }] });
  for (const session of ["B", undefined]) {
    expect(svc.nextActions({ ...opts, session }).scope!.conflicts.map(c => c.key)).toEqual(["api", "ui"]);
  }
  expect(svc.nextActions({ paths: ["src/api"], session: "A" }).scope!.conflicts).toHaveLength(2);
  expect(repos.scopedLocks(project.id)).toEqual(before);
  for (const paths of ["src", [42], ["../x"], Array(65).fill("src")]) expect(() => svc.nextActions({ paths })).toThrow();
  expect(() => svc.nextActions({ session: " A" })).toThrow(/会话/);
  expect(() => svc.nextActions({ key: "../x" })).toThrow(/key/);
  expect(() => svc.nextActions({ key: "none" })).toThrow(/找不到/);
});

it("列清单只扫描一次功能目录，跳过会话、决策和验收正文，详细视图仍可查阅", () => {
  const service = new FeatureService(repos, project);
  service.appendSession("existing", "历史", "内部记录", "2026-01-01", null);
  service.appendDecision("existing", "讨论", "私密决策");
  feature("other", "验证中");
  const scan = vi.spyOn(ArchiveService.prototype, "listFeatureKeysOnDisk");
  const history = vi.spyOn(repos, "latestSession");
  const decisions = vi.spyOn(repos, "listDecisions");
  const checklist = vi.spyOn(ArchiveService.prototype, "checklistUnchecked");
  expect(svc.nextActions().items).toHaveLength(2);
  expect(scan).toHaveBeenCalledTimes(1);
  for (const spy of [history, decisions, checklist]) expect(spy).not.toHaveBeenCalled();
  const detail = svc.overview().features.find(f => f.key === "existing");
  expect(detail).toMatchObject({ latestSession: { content: "内部记录" }, decisionCount: 1 });
});

it("仅有开发索引时也能识别标题，索引状态变化使旧取锁快照失效", () => {
  const archive = new ArchiveService(project);
  mkdirSync(archive.archiveDir);
  const update = (status: string) => writeFileSync(archive.indexFile, `| api（公共接口） | features/api/ | ${status} |\n`);
  update("开发中");
  const [item] = svc.nextActions().items;
  expect(item).toMatchObject({ key: "api", title: "公共接口", action: "review" });
  update("已完成");
  expect(() => svc.acquire("api", "A", item.revision)).toThrow(/刷新/);
  expect(svc.nextActions().items[0].action).toBe("done");
  expect(repos.scopedLocks(project.id)).toEqual([]);
});

function run(args: string[], input?: string, code = 0) {
  const result = spawnSync(process.execPath, ["--import", "tsx", ...args], {
    input, encoding: "utf8", env: { ...process.env, HOME: dir, TWIG_HOME: home, GIT_CEILING_DIRECTORIES: dir },
  });
  expect(result.status, result.stderr + result.stdout).toBe(code);
  return code ? result.stderr : result.stdout;
}
function mcp(args: Record<string, unknown>) {
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "next_actions", arguments: { root, ...args } } };
  return JSON.parse(run(["src/index.ts"], JSON.stringify(request) + "\n")).result;
}
function snapshot() {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map(entry => {
    const file = join(dir, entry);
    return [entry, statSync(file).isFile() ? readFileSync(file).toString("base64") : null];
  });
}

it("CLI 和 stdio MCP 同一只读结果，不泄漏正文、修改活动库或档案，快照可用于显式取锁", () => {
  feature("api", "开发中");
  const service = new FeatureService(repos, project);
  service.appendSession("api", "内部标题", "内部正文", "2026-01-01", null);
  service.appendDecision("api", "内部决策", "内部讨论");
  repos.acquireLock(project.id, "peer", "B");
  svc.declare("peer", "B", ["src/lib"]);
  const before = snapshot();
  const args = ["src/cli.ts", "next", "--root", root, "--key", "api", "--session", "A", "--path", "src", "--path", "tests"];
  const raw = run([...args, "--json"]);
  expect(raw).not.toMatch(/内部|latestSession|generation/);
  const view = JSON.parse(raw);
  expect(view.scope.paths).toEqual(["src", "tests"]);
  const response = mcp({ session_id: "A", feature_key: "api", paths: ["src", "tests"] });
  expect(response.structuredContent).toEqual(view);
  expect(JSON.parse(response.content[0].text)).toEqual(view);
  expect(mcp({ paths: ["../secret"] }).isError).toBe(true);
  const revision = view.items[0].revision;
  expect(run(args)).toContain(revision);
  expect(snapshot()).toEqual(before);
  service.appendSession("api", "追加", "补充", "2026-02-01", null);
  expect(() => svc.acquire("api", "A", revision)).toThrow(/刷新/);
  const fresh = svc.nextActions({ key: "api" }).items[0].revision;
  expect(svc.acquire("api", "A", fresh).acquired).toBe(true);
}, 20000);

it("配置变化只告警，不迁移。没有数据库时 CLI 和 MCP 都不建库", () => {
  feature("api", "开发中", ["missing"]);
  repos.upsertFeature(project.id, "closed", { title: "closed", status: "已完成" });
  writeFileSync(join(root, ".twig.json"), JSON.stringify({ name: "new", archiveLocation: "twig" }));
  const before = snapshot();
  const args = ["src/cli.ts", "next", "--root", root];
  const output = run(args);
  expect(output).toMatch(/配置与登记不同[\s\S]*api → missing（缺少登记）/);
  expect(output).toContain("[受阻] api 任务 api · 排队中");
  expect(output).toContain("[已完成] closed · 可查阅交接和决策");
  expect(run(["src/cli.ts", "next", "--root", ""], undefined, 1)).toContain("有效的项目路径");
  expect(mcp({ root: "" }).isError).toBe(true);
  expect(snapshot()).toEqual(before);
  home = join(dir, "absent");
  run(args, undefined, 1);
  expect(mcp({}).isError).toBe(true);
  expect(snapshot()).toEqual(before);
}, 20000);
