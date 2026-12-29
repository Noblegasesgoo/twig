import { execFile, execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SIX_FILES, SPEC_UPGRADE_FEATURE_KEY, type Project } from "../src/domain/types.js";
import { createMcpServer } from "../src/mcp/server.js";
import { archiveBase, migrateArchive, reconcileManagedArchives } from "../src/services/archivePaths.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { ArchiveWrites } from "../src/services/archiveTransaction.js";
import { backup } from "../src/services/backupService.js";
import { BranchService } from "../src/services/branchService.js";
import { Collaboration } from "../src/services/collaboration.js";
import { FeatureService } from "../src/services/featureService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { ProjectResolver } from "../src/services/projectResolver.js";
import { QualityService } from "../src/services/qualityService.js";
import { SpecService } from "../src/services/specService.js";
import { sha1, SyncService } from "../src/services/syncService.js";
import { handoff, resume } from "../src/services/transferService.js";
import { openDb, openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { startWebServer } from "../src/web/server.js";

let dir: string, home: string, root: string, config: string;
let db: ReturnType<typeof openDb>, repos: Repositories, project: Project, archive: ArchiveService, features: FeatureService;
const text = (path: string) => readFileSync(path, "utf8");
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trimEnd();
const commit = () => git("-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "-qm", "fixture", "--allow-empty");
const cmd = (...args: string[]) => ["--import", "tsx", "src/cli.ts", ...args, "--root", root];
const cli = (status: number, ...args: string[]) => {
  const result = spawnSync(process.execPath, cmd(...args), { encoding: "utf8" });
  expect(result.status, result.stdout + result.stderr).toBe(status);
  return result.stdout + result.stderr;
};
const note = { progress: "第一版", blockers: "", next: "接续" };
const gate = () => new HandoffService(repos, project).check();
const configure = (fields: object) => writeFileSync(config, JSON.stringify(fields));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-personal-351-")));
  home = join(dir, "home");
  root = join(dir, "project");
  config = join(root, ".twig.json");
  mkdirSync(root);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("TWIG_HOME", home);
  vi.stubEnv("GIT_CEILING_DIRECTORIES", dir);
  db = openDb();
  repos = new Repositories(db);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(location: "project" | "twig" = "project", folder = "notes") {
  project = repos.upsertProject("demo", root, folder, "guide.md", location);
  archive = new ArchiveService(project);
  features = new FeatureService(repos, project);
  configure({ name: "demo", archiveRoot: folder, specFile: project.specFile, archiveLocation: location });
  archive.ensureIndex();
  writeFileSync(archive.specPath, "start\n");
  repos.saveSpec(project.id, "1.0.0", "start\n", "start\n");
  new SyncService(repos, project).scan();
  archive.gitAdd([archive.specPath, archive.indexFile]);
}

it("local-01 初始化在登记、迁移旧配置与写盘前拒绝越界", () => {
  for (const bad of [["--archive-root", "../outside"], ["--spec-file", join(dir, "outside.md")]]) {
    cli(1, "init", "--no-agents-md", ...bad);
    expect(existsSync(config)).toBe(false);
  }
  const old = join(root, ".devguard.json");
  writeFileSync(old, '{"archiveRoot":"../outside"}');
  cli(1, "init", "--no-agents-md");
  expect(text(old)).toBe('{"archiveRoot":"../outside"}');
  expect(existsSync(config)).toBe(false);
  expect(repos.listProjects()).toEqual([]);
  expect(existsSync(join(dir, "outside")) || existsSync(join(dir, "outside.md"))).toBe(false);
});

it("local-02/19 重复 init 缺失或部分配置时沿用托管登记，已有部分暂存不变", () => {
  git("init", "-q");
  seed("twig");
  const tree = git("write-tree");
  rmSync(config);
  for (let i = 0; i < 2; i++) {
    cli(0, "init", "--no-agents-md");
    expect(JSON.parse(text(config))).toMatchObject({ archiveLocation: "twig", archiveRoot: "notes", specFile: "guide.md" });
    expect(existsSync(join(root, "notes")) || existsSync(join(root, "guide.md"))).toBe(false);
    expect(git("write-tree")).toBe(tree);
    configure({ name: "demo" });
  }
  cli(0, "init", "--no-agents-md", "--archive-location", "project");
  for (const file of ["notes/开发索引.md", "guide.md"]) {
    appendFileSync(join(root, file), "staged\n");
    git("add", "--", file);
    appendFileSync(join(root, file), "uncommitted\n");
  }
  const partial = git("write-tree");
  cli(0, "init", "--no-agents-md");
  expect(git("write-tree")).toBe(partial);
}, 15000);

it("local-03 首次登记拒绝重用不同或相同名称的孤儿目录", () => {
  const old = join(home, "archives/1-old");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "secret.md"), "old");
  for (const name of ["new", "old"]) {
    expect(() => new ProjectResolver(repos).register(root, { name, archiveLocation: "twig", archiveRoot: "notes", specFile: "spec.md" })).toThrow(/托管目录冲突/);
    expect(repos.listProjects()).toEqual([]);
    expect(text(join(old, "secret.md"))).toBe("old");
  }
});

it.each(["session", "decision"])("local-04/storage-04 %s 追加、基线或提交失败均不留记录、空洞、文件或暂存改动", kind => {
  git("init", "-q");
  seed();
  const append = () => kind === "session"
    ? features.appendSession("api", "记录", "正文", "today", null)
    : features.appendDecision("api", "记录", "正文");
  const before = repos.projectRecords(project.id);
  const tree = git("write-tree");
  vi.spyOn(ArchiveService.prototype, "appendToFile").mockImplementationOnce(() => { throw new Error("append failure"); });
  expect(append).toThrow("append failure");
  expect(repos.projectRecords(project.id)).toEqual(before);
  expect(existsSync(archive.featureDir("api"))).toBe(false);
  expect(git("write-tree")).toBe(tree);
  const first = append();
  expect(first.seq).toBe(1);
  const content = text(first.path);
  const snapshot = repos.projectRecords(project.id);
  const staged = git("write-tree");
  vi.spyOn(repos, "upsertFileHash").mockImplementationOnce(() => { throw new Error("hash failure"); });
  expect(append).toThrow("hash failure");
  const transaction = repos.transaction.bind(repos);
  vi.spyOn(repos, "transaction").mockImplementationOnce(fn => transaction(() => { fn(); throw new Error("commit failure"); }));
  expect(append).toThrow("commit failure");
  expect(text(first.path)).toBe(content);
  expect(repos.projectRecords(project.id)).toEqual(snapshot);
  expect(git("write-tree")).toBe(staged);
  expect(append().seq).toBe(2);
  expect(text(first.path)).toContain(kind === "session" ? "S-2" : "D-2");
});

it("local-05/storage-05 规范物化、决策、基线失败后无残留，可重试", () => {
  git("init", "-q");
  seed();
  const service = new SpecService(repos);
  const upgrade = () => service.upgrade(project, { template: "next\n" });
  const before = repos.projectRecords(project.id);
  const tree = git("write-tree");
  const fail = () => { throw new Error("injected"); };
  for (const inject of [
    () => vi.spyOn(ArchiveWrites.prototype, "write").mockImplementationOnce(fail),
    () => vi.spyOn(ArchiveService.prototype, "appendToFile").mockImplementationOnce(fail),
    () => vi.spyOn(repos, "upsertFileHash").mockImplementationOnce(repos.upsertFileHash.bind(repos)).mockImplementationOnce(fail),
  ]) {
    inject();
    expect(upgrade).toThrow("injected");
    expect(repos.projectRecords(project.id)).toEqual(before);
    expect(text(archive.specPath)).toBe("start\n");
    expect(existsSync(archive.featureDir(SPEC_UPGRADE_FEATURE_KEY))).toBe(false);
    expect(git("write-tree")).toBe(tree);
    vi.restoreAllMocks();
  }
  expect(upgrade()).toMatchObject({ upgraded: true, decisionSeq: 1 });
  expect(text(archive.specPath)).toBe("next\n");
});

it.each(["file", "parent", "dangling", "hard"])("local-06 规范载体 %s 链接拒绝预演与执行", type => {
  seed();
  const outside = join(dir, "outside");
  mkdirSync(outside);
  const file = join(outside, "guide.md");
  writeFileSync(file, "safe");
  rmSync(archive.specPath);
  if (type === "parent") {
    project.specFile = "link/guide.md";
    symlinkSync(outside, join(root, "link"));
  } else if (type === "hard") linkSync(file, archive.specPath);
  else symlinkSync(type === "file" ? file : file + "missing", archive.specPath);
  const before = repos.projectRecords(project.id);
  for (const dryRun of [true, false]) {
    expect(() => new SpecService(repos).upgrade(project, { dryRun, force: true })).toThrow(/链接|普通文件/);
  }
  expect(text(file)).toBe("safe");
  expect(existsSync(file + "missing")).toBe(false);
  expect(repos.projectRecords(project.id)).toEqual(before);
});

it("local-07/35 接入高版本 Git 规范，未知基线保留无冲突的本地增补", () => {
  const file = join(root, "guide.md");
  const original = "> 规范版本：8.1.2\nA\n不可删除\nB\n";
  writeFileSync(file, original);
  cli(0, "init", "--no-agents-md", "--spec-file", "guide.md");
  const p = repos.getProjectByRoot(root)!;
  const svc = new SpecService(repos);
  expect(repos.latestSpec(p.id)).toMatchObject({ content: original, version: "8.1.2", template: null });
  expect(svc.getSpec(p)).toEqual({ content: original, version: "8.1.2" });
  const template = "> 规范版本：1.0.1\nA\nB\n模板新增\n";
  expect(svc.upgrade(p, { dryRun: true, template })).toMatchObject({ fromVersion: "8.1.2", version: "8.1.3", wouldUpgrade: true });
  expect(text(file)).toBe(original);
  svc.upgrade(p, { template });
  expect(text(file)).toBe("> 规范版本：8.1.3\nA\n不可删除\nB\n模板新增\n");
  expect(repos.latestSpec(p.id)?.content).toBe(text(file));
});

it.each([{ archiveRoot: "other" }, { archiveLocation: "twig" }])("local-08 从不同配置 %j 分支开工只保留已切换分支", change => {
  git("init", "-qb", "base");
  configure(change);
  git("add", ".twig.json");
  commit();
  git("checkout", "-qb", "current");
  seed();
  git("add", ".");
  commit();
  expect(() => new BranchService(repos, project).startFeature("api", "新需求", "A", "", [], "base")).toThrow(/配置与登记不一致/);
  expect(git("branch", "--show-current")).toBe("base-api");
  expect(git("status", "--porcelain")).toBe("");
  expect(existsSync(archive.featureDir("api"))).toBe(false);
  expect(repos.listFeatures(project.id)).toEqual([]);
  expect(repos.listLocks(project.id)).toEqual([]);
});

it("local-09 同卷别名不得共享功能目录，区分大小写卷保留独立目录", () => {
  seed();
  features.updateStatus("api", "开发中");
  const file = join(archive.featureDir("api"), "当前进度.md");
  const before = text(file);
  if (existsSync(archive.featureDir("API"))) {
    expect(() => features.updateStatus("API", "阻塞")).toThrow(/大小写/);
    expect(() => features.acquireLock("API", "B")).toThrow(/大小写/);
    expect(repos.getFeature(project.id, "API")).toBeUndefined();
    expect(repos.listLocks(project.id)).toEqual([]);
  } else {
    features.updateStatus("API", "阻塞");
    expect(archive.progressStatus("API")).toBe("阻塞");
  }
  expect(text(file)).toBe(before);
});

it("local-11/14 两个 CLI 先后勾选不丢更新，CRLF 与接续差异保留，基线失败回滚", async () => {
  seed();
  features.updateStatus("api", "开发中");
  const path = join(archive.featureDir("api"), "验收清单.md");
  writeFileSync(path, "# 检查\r\n- [ ] 甲\r\n- [ ] 乙\r\n");
  writeFileSync(join(archive.featureDir("api"), "功能契约.md"), "任务级别：M\r\n");
  expect(archive.checklistUnchecked("api")).toHaveLength(2);
  expect(gate().issues.some(x => x.check === "checklist-open")).toBe(true);
  expect(handoff(repos, root, "api", note).ok).toBe(true);
  const before = text(path);
  const records = repos.projectRecords(project.id);
  vi.spyOn(repos, "upsertFileHash").mockImplementationOnce(() => { throw new Error("failure"); });
  expect(() => features.updateChecklist("api", { check: ["1"] })).toThrow("failure");
  expect(text(path)).toBe(before);
  expect(repos.projectRecords(project.id)).toEqual(records);
  await Promise.all(["1", "2"].map(n => promisify(execFile)(process.execPath, cmd("update-checklist", "--key", "api", "--check", n))));
  features.updateChecklist("api", { append: ["丙"] });
  expect(text(path)).toBe("# 检查\r\n- [x] 甲\r\n- [x] 乙\r\n- [ ] 丙\r\n");
  expect(resume(root, "api", repos).changes?.checklist?.checked.items).toHaveLength(2);
  expect(repos.getFileHash(project.id, relative(root, path))).toBe(sha1(text(path)));
}, 12000);

it("local-12 Git 索引损坏时阻断检查、交接基线与自动暂存", () => {
  git("init", "-q");
  seed();
  features.updateStatus("api", "开发中");
  writeFileSync(join(root, ".git/index"), "corrupt-index");
  expect(git("rev-parse", "--git-dir")).toBe(".git");
  expect(gate().issues).toContainEqual(expect.objectContaining({ check: "git-staged", level: "error" }));
  expect(handoff(repos, root, "api", note).ok).toBe(false);
  expect(repos.latestHandoff(project.id, "api")).toBeUndefined();
  expect(() => features.updateStatus("api", "已完成")).toThrow(/Git/);
  expect(repos.getFeature(project.id, "api")?.status).toBe("开发中");
  expect(text(join(root, ".git/index"))).toBe("corrupt-index");
});

it("local-13 本次失败并删除质量配置时，check --with-quality 仍失败", () => {
  seed();
  configure({ qualityCommands: { test: "echo '{}' > .twig.json; exit 7" } });
  expect(cli(1, "check", "--with-quality")).toContain("本次质量执行未通过");
  expect(repos.projectRecords(project.id).handoff_runs.at(-1)?.ok).toBe(0);
});

it("local-15 六件套的目录、软链接和硬链接均使本机与 CI 门禁失败", () => {
  seed();
  features.updateStatus("api", "开发中");
  const outside = join(dir, "outside.md");
  writeFileSync(outside, "外部");
  for (const file of SIX_FILES) {
    const path = join(archive.featureDir("api"), file);
    const original = text(path);
    for (const swap of [() => mkdirSync(path), () => symlinkSync(outside, path), () => linkSync(outside, path)]) {
      rmSync(path);
      swap();
      for (const report of [gate(), HandoffService.checkCheckout(root)]) {
        expect(report.ok).toBe(false);
        expect(report.issues.some(i => i.check === "six-files" && i.message.includes(file))).toBe(true);
      }
      rmSync(path, { recursive: true });
      writeFileSync(path, original);
    }
  }
  expect(text(outside)).toBe("外部");
});

it("local-16 被 Git 忽略的未跟踪 Markdown 不能通过交接", () => {
  git("init", "-q");
  writeFileSync(join(root, ".gitignore"), "notes/\n");
  seed();
  commit();
  features.updateStatus("api", "开发中");
  git("reset", "-q", "HEAD", "--", "notes");
  expect(gate().issues.some(i => i.check === "git-staged" && i.message.includes("会话记录.md"))).toBe(true);
  expect(handoff(repos, root, "api", note).ok).toBe(false);
});

it("local-17/18 子目录项目仅按字面量检查与暂存，不夹带用户未暂存的进度", () => {
  git("init", "-q");
  root = join(root, "apps/web");
  mkdirSync(join(root, "notes1"), { recursive: true });
  config = join(root, ".twig.json");
  const sibling = join(root, "notes1/开发索引.md");
  writeFileSync(sibling, "unrelated");
  seed("project", "notes[1]");
  features.updateStatus("api", "开发中");
  expect(git("ls-files", "--", "notes1")).toBe("");
  expect(archive.unstagedMarkdown()).toEqual([]);
  const progress = join(archive.featureDir("api"), "当前进度.md");
  appendFileSync(progress, "未暂存");
  const old = git("show", ":./notes[1]/features/api/当前进度.md");
  features.updateStatus("api", "验证中");
  expect(git("show", ":./notes[1]/features/api/当前进度.md")).toBe(old);
  expect(archive.unstagedMarkdown()).toEqual([relative(root, progress)]);
});

it("local-20 会话和决策存量原文不能删除或修改，可追加且同步基线", () => {
  seed();
  const session = features.appendSession("api", "会话", "正文", "today", null);
  const decision = features.appendDecision("api", "决定", "正文");
  for (const { path } of [session, decision]) {
    const name = relative(root, path);
    const original = text(path);
    for (const invalid of ["", original.replace("正文", "修改")]) {
      expect(() => features.saveArchiveFile(name, invalid, original)).toThrow(/只允许追加/);
      expect(text(path)).toBe(original);
      expect(repos.getFileHash(project.id, name)).toBe(sha1(original));
    }
    const after = original + "\n补充备注\n";
    features.saveArchiveFile(name, after, original);
    expect(text(path)).toBe(after);
    expect(repos.getFileHash(project.id, name)).toBe(sha1(after));
  }
  expect(repos.latestSession(project.id, "api")?.content).toBe("正文");
  expect(repos.listDecisions(project.id, "api")[0]?.body).toBe("正文");
});

it("local-21 仅改标题同步索引，保留人工列且新库可以恢复", () => {
  seed();
  features.updateStatus("api", "开发中", "S", "旧名");
  writeFileSync(archive.indexFile, text(archive.indexFile).replace("| 无 | 无 |", "| related | review |"));
  features.updateStatus("api", "开发中", "S", "新名");
  expect(text(archive.indexFile)).toContain("| related | review |");
  expect(archive.indexRow("api")?.title).toBe("新名");
  const fresh = openMemoryDb();
  try {
    const r = new Repositories(fresh);
    const p = r.upsertProject("demo", root, "notes", "guide.md");
    expect(new FeatureService(r, p).rebuildFromArchive().restored[0].title).toBe("新名");
  } finally { fresh.close(); }
});

it("local-22/ui-11 CLI、Web、业务入口拒绝规范升级保留键", async () => {
  git("init", "-qb", "main");
  seed();
  commit();
  const key = SPEC_UPGRADE_FEATURE_KEY;
  expect(() => features.acquireLock(key, "S")).toThrow(/保留/);
  expect(() => archive.initFeature(key, "标题")).toThrow(/保留/);
  expect(() => features.appendDecision(key, "决策", "正文")).toThrow(/保留/);
  expect(cli(1, "start-feature", "--key", key, "--type", "新需求", "--session", "S")).toContain("保留");
  const server = await startWebServer(repos);
  try {
    const response = await fetch(`http://${server.host}:${server.port}/api/start-feature/demo`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, taskType: "新需求", sessionId: "S" }),
    });
    expect(response.status).toBe(400);
  } finally { await server.close(); }
  expect(git("branch", "--show-current")).toBe("main");
  expect(git("branch", "--list", "*规范升级*")).toBe("");
  expect(existsSync(archive.featureDir(key))).toBe(false);
  expect(repos.listLocks(project.id)).toEqual([]);
  expect(repos.listFeatures(project.id)).toEqual([]);
});

it("local-23/24 非法目录和索引行有提示，原子补缺跳过并发抢先写入，合法项目仍可备份", () => {
  seed();
  for (const name of ["api.v2", "good", "race"]) mkdirSync(archive.featureDir(name), { recursive: true });
  appendFileSync(archive.indexFile, "| bad | features/bad.key/ | 开发中 |\n| race | features/race/ | 待确认 |\n");
  const other = openDb();
  try {
    const insert = repos.insertMissingFeature.bind(repos);
    vi.spyOn(repos, "insertMissingFeature").mockImplementation((id, key, title, status) => {
      if (key === "race") new Repositories(other).upsertFeature(id, key, { title: "新登记", status: "验证中" });
      return insert(id, key, title, status);
    });
    const result = features.rebuildFromArchive();
    expect(result.restored.map(f => f.key)).toEqual(["good"]);
    expect(result.skipped).toEqual(["api.v2", "bad.key", "race"]);
    expect(result.notes.join(" ")).toMatch(/api.v2.*bad.key/);
    expect(repos.getFeature(project.id, "race")).toMatchObject({ title: "新登记", status: "验证中" });
    expect(backup(root, undefined, repos).files).toBe(2);
  } finally { other.close(); }
});

it.each(["source", "target", "failure"])("local-25 迁移发布期间 %s 变更或失败撤回先前写入，不覆盖用户编辑", failure => {
  seed();
  const to = { ...project, archiveLocation: "twig" as const };
  const dest = new ArchiveService(to);
  migrateArchive(repos, project, to);
  const before = repos.archiveCopies(project.id);
  appendFileSync(archive.indexFile, "first");
  appendFileSync(archive.specPath, "second");
  const write = ArchiveWrites.prototype.write;
  let count = 0;
  vi.spyOn(ArchiveWrites.prototype, "write").mockImplementation(function (this: ArchiveWrites, ...args) {
    if (++count === 2) {
      if (failure === "failure") throw new Error("second write");
      writeFileSync(failure === "target" ? dest.specPath : archive.specPath, "late edit");
    }
    write.apply(this, args);
  });
  expect(() => migrateArchive(repos, project, to)).toThrow(/变化|second write/);
  expect(repos.archiveCopies(project.id)).toEqual(before);
  expect(text(dest.indexFile)).not.toContain("first");
  expect(text(archive.indexFile)).toContain("first");
  expect(text(dest.specPath)).toBe(failure === "target" ? "late edit" : "start\n");
  expect(text(archive.specPath)).toBe(failure === "source" ? "late edit" : "start\nsecond");
});

it("local-26 托管目录改名前整批拒绝嵌套目录链接，外部和旧树不动", () => {
  seed("twig");
  const old = join(home, "archives/1-old");
  mkdirSync(old);
  writeFileSync(join(old, "first.md"), "first");
  writeFileSync(join(root, "outside.md"), "outside");
  symlinkSync(root, join(old, "nested"));
  expect(() => reconcileManagedArchives(project)).toThrow(/链接/);
  expect(text(join(old, "first.md"))).toBe("first");
  expect(text(join(root, "outside.md"))).toBe("outside");
  expect(existsSync(join(archiveBase(project), "first.md"))).toBe(false);
});

async function withMcp(run: (call: (name: string, args?: Record<string, unknown>) => Promise<any>) => Promise<void>) {
  const [clientSide, serviceSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(repos).connect(serviceSide);
  const client = new Client({ name: "fixture", version: "1" });
  await client.connect(clientSide);
  try { await run((name, args) => client.callTool({ name, arguments: { root, ...args } })); }
  finally { await client.close(); }
}

it("local-10 MCP 拒绝非布尔 all、force，两个登记项目无写入", async () => {
  seed();
  const other = join(dir, "other");
  mkdirSync(other);
  const second = repos.upsertProject("other", other, "notes", "guide.md");
  writeFileSync(join(other, "guide.md"), "other");
  const before = repos.listProjects().map(p => repos.projectRecords(p.id));
  await withMcp(async call => {
    for (const args of [{ all: "false", force: true }, { all: "true" }, { all: 1 }, { all: true, force: "true" }]) {
      expect((await call("upgrade_spec", args)).isError).toBe(true);
    }
  });
  expect(repos.listProjects().map(p => repos.projectRecords(p.id))).toEqual(before);
  expect(text(archive.specPath)).toBe("start\n");
  expect(text(new ArchiveService(second).specPath)).toBe("other");
});

it("local-27/34 带版本释放锁与读取规范先核对配置，无迁移副作用", async () => {
  seed();
  features.acquireLock("api", "A");
  const revision = new Collaboration(repos, project).overview().features[0].revision;
  const before = repos.listLocks(project.id);
  configure({ name: "new", archiveLocation: "twig", specFile: "next.md" });
  writeFileSync(join(root, "next.md"), "新规范");
  expect(cli(1, "get-spec")).toContain("配置与登记不一致");
  expect(cli(1, "lock", "release", "--key", "api", "--session", "A", "--revision", revision)).toContain("配置与登记不一致");
  await withMcp(async call => {
    expect((await call("get_spec")).isError).toBe(true);
    expect((await call("release_lock", { feature_key: "api", session_id: "A", revision })).isError).toBe(true);
  });
  expect(repos.listProjects()).toEqual([project]);
  expect(repos.listLocks(project.id)).toEqual(before);
  expect(existsSync(join(home, "archives"))).toBe(false);
  expect(text(archive.specPath)).toBe("start\n");
  expect(text(join(root, "next.md"))).toBe("新规范");
});

it("local-28/29 MCP 在刷新前拒绝错误依赖、缺项、空白、无效操作和保留键", async () => {
  git("init", "-qb", "main");
  seed();
  commit();
  const before = repos.projectRecords(project.id);
  configure({ archiveLocation: "twig" });
  await withMcp(async call => {
    const common = { feature_key: "api", title: "record" };
    const start = { feature_key: "api", task_type: "新需求", session_id: "A" };
    for (const depends_on of ["x", {}, [true], [""], ["bad.key"]]) {
      expect((await call("start_feature", { ...start, depends_on })).isError).toBe(true);
    }
    expect((await call("start_feature", { ...start, feature_key: SPEC_UPGRADE_FEATURE_KEY })).isError).toBe(true);
    for (const [name, valid] of [
      ["append_session", { ...common, content: "text", started_at: "now" }],
      ["record_decision", { ...common, body: "text" }],
      ["update_feature_status", { feature_key: "api", status: "开发中" }],
      ["start_feature", start],
    ] as const) {
      for (const key of Object.keys(valid)) {
        for (const invalid of [undefined, " ", 1]) expect((await call(name, { ...valid, [key]: invalid })).isError).toBe(true);
      }
    }
    for (const check of [undefined, [], 1, [" "], [null]]) {
      expect((await call("update_checklist", { feature_key: "api", check })).isError).toBe(true);
    }
  });
  expect(repos.listProjects()).toEqual([project]);
  expect(repos.listLocks(project.id)).toEqual([]);
  expect(repos.projectRecords(project.id)).toEqual(before);
  expect(existsSync(join(home, "archives"))).toBe(false);
  expect(git("branch", "--show-current")).toBe("main");
});

it("local-30 长连接读取事实与基线中间另一个连接交接，当前快照不混入下一次交接", async () => {
  seed();
  features.updateStatus("api", "开发中");
  expect(handoff(repos, root, "api", note).ok).toBe(true);
  const second = openDb();
  try {
    const latest = repos.latestHandoff.bind(repos);
    vi.spyOn(repos, "latestHandoff").mockImplementationOnce((id, key) => {
      expect(handoff(new Repositories(second), root, key, { ...note, progress: "新版" }).ok).toBe(true);
      return latest(id, key);
    });
    await withMcp(async call => {
      expect((await call("resume", { feature_key: "api" })).structuredContent.last.note.progress).toBe("第一版");
      expect((await call("resume", { feature_key: "api" })).structuredContent.last.note.progress).toBe("新版");
    });
  } finally { second.close(); }
});

it.skipIf(process.platform === "win32")("local-31 超时进程组中独立 stdio 且忽略 TERM 的孙进程仍被清理", async () => {
  seed();
  writeFileSync(join(root, "ignore.cjs"), [
    "process.on('SIGTERM',()=>{});",
    "require('fs').writeFileSync('child.pid',String(process.pid));",
    "setTimeout(()=>{},30000);",
  ].join("\n"));
  writeFileSync(join(root, "parent.cjs"), [
    "require('child_process').spawn(process.execPath, ['ignore.cjs'], {stdio:'ignore'});",
    "setTimeout(()=>{},30000);",
  ].join("\n"));
  configure({ qualityCommands: { slow: "node parent.cjs" }, qualityTimeoutSeconds: 1 });
  const result = await new QualityService(repos, project).run();
  expect(result.results[0].timedOut).toBe(true);
  const pid = Number(text(join(root, "child.pid")));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 30 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(alive()).toBe(false);
}, 15000);

it("local-32 托管项目同名业务 Markdown 变化使质量证据过期", async () => {
  git("init", "-q");
  seed("twig");
  mkdirSync(join(root, "notes"));
  const docs = [join(root, "notes/docs.md"), join(root, "guide.md")];
  for (const file of docs) writeFileSync(file, "site");
  configure({ qualityCommands: { build: "true" } });
  git("add", ".");
  commit();
  const quality = new QualityService(repos, project);
  const report = await quality.run();
  expect(quality.evidence(report).state).toBe("current");
  for (const file of docs) {
    writeFileSync(file, "changed");
    expect(quality.evidence(report).state).toBe("stale");
    writeFileSync(file, "site");
  }
});

it("local-33/36 子目录钩子只同步本次提交的内容，保留部分暂存和无关提交的漂移", () => {
  git("init", "-q");
  root = join(root, "apps/web's project");
  mkdirSync(root, { recursive: true });
  config = join(root, ".twig.json");
  seed();
  cli(0, "hook", "install");
  const wrapper = join(dir, "twig-test");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" --import "${resolve("node_modules/tsx/dist/loader.mjs")}" "${resolve("src/cli.ts")}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv("TWIG_BIN", wrapper);
  writeFileSync(archive.specPath, "已提交");
  git("add", "guide.md");
  writeFileSync(archive.specPath, "工作区");
  commit();
  expect(repos.getFileHash(project.id, "guide.md")).toBe(sha1("已提交"));
  writeFileSync(join(root, "source"), "code");
  git("add", "source");
  commit();
  expect(repos.getFileHash(project.id, "guide.md")).toBe(sha1("已提交"));
  expect(new SyncService(repos, project).findDrift()).toContain("guide.md");
  cli(0, "sync");
  expect(repos.getFileHash(project.id, "guide.md")).toBe(sha1("工作区"));
}, 15000);

it("local-37 旧克隆省略 archiveLocation 时允许预检及恢复并保留配置", () => {
  seed();
  const backupFile = join(dir, "backup.json");
  backup(root, backupFile, repos);
  vi.stubEnv("TWIG_HOME", join(dir, "target-home"));
  const legacy = '{"name":"demo","archiveRoot":"notes","specFile":"guide.md","custom":1}\n';
  writeFileSync(config, legacy);
  cli(0, "restore", "--input", backupFile, "--dry-run");
  cli(0, "restore", "--input", backupFile);
  expect(text(config)).toBe(legacy);
  expect(cli(0, "get-spec")).toContain("start");
}, 10000);

it("local-38 仅索引登记的 300 项功能一次列队或协作快照仅读一次索引", () => {
  seed();
  appendFileSync(archive.indexFile, Array.from({ length: 300 }, (_, i) => `| a${i} | features/a${i}/ | 开发中 | 无 |\n`).join(""));
  const spy = vi.spyOn(ArchiveService.prototype, "indexRows");
  expect(features.listSummaries()).toHaveLength(300);
  expect(spy).toHaveBeenCalledTimes(1);
  spy.mockClear();
  expect(new Collaboration(repos, project).overview().features).toHaveLength(300);
  expect(spy).toHaveBeenCalledTimes(1);
});

it("local-39 超过 10 MiB 的质量日志保留末尾 UTF-8 错误和入库证据", async () => {
  seed();
  writeFileSync(join(root, "log.cjs"), [
    "process.stdout.write('x'.repeat(11 * 1024 * 1024));",
    "const tail = Buffer.from('末尾标记');",
    "process.stdout.write(tail.subarray(0, 2));",
    "setTimeout(() => { process.stdout.write(tail.subarray(2)); process.exitCode = 1; }, 20);",
  ].join("\n"));
  configure({ qualityCommands: { test: "node log.cjs" } });
  const quality = new QualityService(repos, project);
  const report = await quality.run();
  expect(report.ok).toBe(false);
  expect(report.results[0].outputTail).toContain("末尾标记");
  expect(quality.latestRun()?.summary).toContain("末尾标记");
});

it("local-40 CLI 和 MCP 均拒绝不存在的起止版本，空版本内容可比较", async () => {
  seed();
  repos.saveSpec(project.id, "1.0.1", "");
  expect(new SpecService(repos).diffVersions(project, "1.0.0", "1.0.1")).toContain("- start");
  await withMcp(async call => {
    for (const key of ["from", "to"]) {
      expect(cli(1, "diff-spec", "--" + key, "missing")).toContain("版本不存在");
      const r = await call("diff_spec", { [key + "_version"]: "missing" });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("版本不存在");
    }
  });
}, 10000);

it("local-41 可直接执行 check / doctor 的僵尸锁恢复命令", () => {
  git("init", "-q");
  seed();
  configure({ staleLockHours: 0.000000001 });
  for (const command of ["check", "doctor"]) {
    features.acquireLock("api", "A");
    const output = cli(0, command);
    const recovery = output.match(/twig (lock release --force --key api --session [A-Za-z0-9_-]+)/)?.[1];
    expect(recovery, output).toBeTruthy();
    cli(0, ...recovery!.split(" "));
    expect(repos.listLocks(project.id)).toEqual([]);
  }
}, 15000);

it("local-04 两个进程并发追加时，库和文件中编号、标题顺序一致", async () => {
  seed();
  await Promise.all(["甲", "乙"].map(title => promisify(execFile)(process.execPath,
    cmd("append-session", "--key", "api", "--title", title, "--started-at", "now", "--content", "text"))));
  const rows = repos.projectRecords(project.id).sessions.sort((a, b) => a.seq - b.seq);
  expect(rows.map(r => r.seq)).toEqual([1, 2]);
  const path = join(archive.featureDir("api"), "会话记录.md");
  expect(text(path).match(/^## S-\d+：.*$/gm)).toEqual(rows.map(r => `## S-${r.seq}：${r.title}`));
  expect(repos.getFileHash(project.id, relative(root, path))).toBe(sha1(text(path)));
}, 15000);

it("local-11 解析后用户插入行时拒绝按旧行号写入，原暂存树和基线不动", () => {
  git("init", "-q");
  seed();
  features.updateStatus("api", "开发中");
  const path = join(archive.featureDir("api"), "验收清单.md");
  const before = text(path);
  const records = repos.projectRecords(project.id);
  const tree = git("write-tree");
  const write = ArchiveWrites.prototype.write;
  vi.spyOn(ArchiveWrites.prototype, "write").mockImplementationOnce(function (this: ArchiveWrites, ...args) {
    writeFileSync(path, "- [ ] 外部编辑\n" + before);
    write.apply(this, args);
  });
  expect(() => features.updateChecklist("api", { check: ["1"] })).toThrow(/变化/);
  expect(text(path)).toBe("- [ ] 外部编辑\n" + before);
  expect(git("write-tree")).toBe(tree);
  expect(repos.projectRecords(project.id)).toEqual(records);
});

it.each([
  ["原有本地条款\n", "原有本地条款\n", "新条款\n"],
  ["首行\n原有本地条款\n末行\n", "首行\n原有本地条款\n末行手动编辑\n", "首行\n新条款\n末行\n"],
])("local-07 旧库单行与别处已编辑的替换块均保留本地条款（%s）", (snapshot, disk, template) => {
  seed();
  repos.saveSpec(project.id, "1.0.1", snapshot);
  writeFileSync(archive.specPath, disk);
  const result = new SpecService(repos).upgrade(project, { template });
  expect(result.upgraded).toBe(true);
  const content = text(archive.specPath);
  expect(content).toContain("原有本地条款");
  expect(content).toContain("新条款");
  if (disk !== snapshot) expect(content).toContain("末行手动编辑");
  expect(repos.latestSpec(project.id)?.content).toBe(content);
  expect(repos.getSpecVersion(project.id, "1.0.1")?.content).toBe(snapshot);
});
