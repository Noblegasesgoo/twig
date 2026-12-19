import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sha1 } from "../src/services/syncService.js";
import { checksum } from "../src/services/backupFormat.js";
import { Repositories } from "../src/storage/repositories.js";

let dir: string, root: string, home: string, file: string, preload: string;
const env = () => ({ ...process.env, TWIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CEILING_DIRECTORIES: dir, NODE_OPTIONS: preload });
function cli(code: number, ...args: string[]) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, ...(args[0] === "status" ? [] : ["--root", root])],
    { env: env(), encoding: "utf8" });
  expect(result.status, result.stderr + result.stdout).toBe(code);
  return result.stdout + result.stderr;
}
function mcp(name: string, args = {}) {
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: { root, ...args } } }) + "\n";
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], { input, env: env(), encoding: "utf8" });
  const response = JSON.parse(result.stdout).result;
  expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
  return response.structuredContent;
}
function snapshot() {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name)).toString("base64")]);
}
const init = (name: string, location = "project") => cli(0, "init", "--no-agents-md", "--name", name,
  "--archive-root", "notes", "--spec-file", "guide.md", "--archive-location", location);
const decision = (key: string, title: string) => cli(0, "record-decision", "--key", key, "--title", title,
  "--body", "- 背景：限制\n- 选项：甲乙\n- 决策与理由：保留甲\n- 影响：简化\n- 确认依据：评审");
const restore = (code = 0, ...args: string[]) => cli(code, "restore", "--input", file, ...args);
const backup = (code = 0) => cli(code, "backup", "--output", file);
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-data-")));
  home = join(dir, "home");
  root = join(dir, "src");
  file = join(dir, "backup.json");
  preload = "";
  mkdirSync(root);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.each(["project", "twig"])("%s 自定义路径 · WAL 中仅 A → 换机，保留历史、漂移和索引，CLI / stdio 零写预检", location => {
  const source = root;
  root = join(dir, "private-B");
  init("private-B");
  decision("api", "NEVER_EXPORT_B");
  root = source;
  writeFileSync(join(root, ".twig.json"), JSON.stringify({ qualityCommands: { test: "echo PRIVATE_TOKEN" } }));
  init("A", location);
  const db = new Database(join(home, "twig.db"));
  try {
    cli(0, "append-session", "--key", "api", "--title", "接口", "--started-at", "now", "--content", "会话");
    decision("api", "游标");
    decision("other", "另一功能");
    cli(0, "run-quality");
    cli(0, "lock", "acquire", "--key", "api", "--session", "alice");
    cli(0, "declare-scope", "--key", "api", "--session", "alice", "--path", "PRIVATE_SCOPE");
    const sent = JSON.parse(cli(0, "handoff", "--key", "api", "--progress", "完成", "--next", "复核", "--json"));
    const base = location === "twig" ? join(home, "archives", new Repositories(db).getProjectByRoot(root)!.id + "-A") : root;
    const path = join(base, "notes/features/api/决策记录.md");
    appendFileSync(path, "\n## D-7: 早期记录\n历史正文\n~~~\n## D-99: 示例\n~~~\n");
    expect(decision("api", "追加")).toContain("D-8");
    appendFileSync(path, "人工补记\n");
    writeFileSync(join(root, "code.ts"), "SOURCE_SECRET");
    writeFileSync(join(root, ".env"), "ENV_SECRET");
    writeFileSync(join(base, "notes/temp.lock"), "LOCK_SECRET");
    const before = snapshot();
    const preview = mcp("preview_backup");
    expect(snapshot()).toEqual(before);
    expect(backup()).toContain(preview.sha256);
    expect(backup(1)).toContain("存在");
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toMatch(/PRIVATE_SCOPE|private-B|NEVER_EXPORT_B|PRIVATE_TOKEN|SOURCE_SECRET|ENV_SECRET|LOCK_SECRET|qualityCommands/);
    expect(raw).not.toContain(source);
    expect(sent.seq).toBe(2);
    expect(JSON.parse(raw).manifest.records.spec_versions[0].template_content).toBeTruthy();
  } finally { db.close(); }

  home = join(dir, "new-home");
  if (location === "twig") {
    root = join(dir, "C");
    init("C");
    decision("api", "目标原记录");
  }
  root = join(dir, "destination");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env: env() });
  git("init", "-q");
  writeFileSync(join(root, "source.ts"), "keep");
  git("add", "source.ts");
  const index = readFileSync(join(root, ".git/index"));
  const before = snapshot();
  const plan = JSON.parse(restore(0, "--dry-run", "--json"));
  expect(mcp("preview_restore", { input: file })).toEqual(plan);
  expect(snapshot()).toEqual(before);
  const restored = JSON.parse(restore(0, "--json"));
  expect(readFileSync(join(root, ".git/index"))).toEqual(index);
  expect(restored.base).toBe(location === "project" ? root : join(home, "archives", restored.project.id + "-A"));
  expect(readFileSync(join(root, ".twig.json"), "utf8")).not.toContain("qualityCommands");
  const restoredDb = new Database(join(home, "twig.db"), { readonly: true });
  try {
    const repos = new Repositories(restoredDb);
    const id = repos.getProjectByRoot(root)!.id;
    const records = repos.projectRecords(id);
    const key = "notes/features/api/决策记录.md";
    const markdown = readFileSync(join(restored.base, key), "utf8");
    expect(markdown).toContain("人工补记");
    expect(repos.getFileHash(id, key)).toBe(sha1(markdown.replace("人工补记\n", "")));
    expect(records.sessions).toHaveLength(2);
    expect(records.decisions).toHaveLength(3);
    expect(records.quality_runs).toHaveLength(1);
    expect(records.handoff_runs).toHaveLength(1);
    expect(repos.latestHandoff(id, "api")!.seq).toBe(2);
    expect(repos.listLocks(id)).toEqual([]);
    if (location === "twig") expect(repos.projectDecisions(1)[0].title).toBe("目标原记录");
  } finally { restoredDb.close(); }
  const stable = snapshot();
  const all = JSON.parse(cli(0, "decisions", "--json"));
  expect(all.items).toHaveLength(4);
  expect(mcp("trace_decisions")).toEqual(all);
  const hit = mcp("trace_decisions", { feature_key: "api", id: "D-1" }).items;
  expect(hit).toHaveLength(1);
  expect(hit[0]).toMatchObject({ feature: "api", title: "游标", path: "notes/features/api/决策记录.md" });
  expect(hit[0].body).toContain("确认依据：评审");
  const log = join(restored.base, hit[0].path);
  expect(readFileSync(log, "utf8").split("\n")[hit[0].line - 1]).toContain("D-1");
  expect(cli(0, "decisions", "--search", "历史正文")).toContain("D-7");
  expect(cli(1, "decisions", "--id", "D-1")).toContain("key");
  const resumed = mcp("resume", { feature_key: "api" });
  expect(resumed.last.note.next).toBe("复核");
  expect(resumed.last.baseline.spec.path).toBe(join(restored.base, "guide.md"));
  expect(resumed.changes.git.reason).toContain("恢复");
  expect(resumed.current.quality.evidence.state).not.toBe("current");
  cli(0, "upgrade-spec", "--dry-run");
  expect(snapshot()).toEqual(stable);
  expect(cli(0, "status")).toContain("api");
  expect(restore(1)).toContain("冲突");
  rmSync(log);
  expect(mcp("trace_decisions", { feature_key: "api", id: "D-1" }).items[0])
    .toMatchObject({ source: "database", line: null, path: null });
}, 60000);

it("拒绝损坏、不兼容、越界、链接、重复、配置和目标编辑，预检不建库", () => {
  init("A");
  decision("api", "测试");
  symlinkSync(join(root, ".twig.json"), join(root, "notes/link.md"));
  expect(backup(1)).toContain("链接");
  rmSync(join(root, "notes/link.md"));
  backup();
  const raw = readFileSync(file, "utf8");
  const original = root;
  root = join(dir, "dest");
  expect(restore(1)).toContain("冲突");
  home = join(dir, "empty");
  for (const mutate of [
    (m: any) => m.version = "0.8.0",
    (m: any) => m.files.push(m.files[0]),
    (m: any) => m.files[0].path = "../escape.md",
    (m: any) => m.files[0].path = "/escape.md",
    (m: any) => m.files[0].path = "notes/./alias.md",
    (m: any) => m.files[0].path = "notes/features/bad.key/决策记录.md",
    (m: any) => m.project.specFile = ".git/hooks/post-commit",
    (m: any) => m.project.qualityCommands = { t: "touch injected" },
    (m: any) => m.records.decisions.push(m.records.decisions[0]),
  ]) {
    const { manifest } = JSON.parse(raw);
    mutate(manifest);
    writeFileSync(file, JSON.stringify({ manifest, sha256: checksum(manifest) }) + "\n");
    restore(1);
    expect(existsSync(root) || existsSync(home)).toBe(false);
  }
  writeFileSync(file, raw.replace("测试", "破坏"));
  expect(restore(1)).toContain("SHA-256");
  writeFileSync(file, raw);
  mkdirSync(root);
  symlinkSync(original, join(root, "notes"));
  expect(restore(1)).toContain("链接");
  rmSync(join(root, "notes"));
  writeFileSync(join(root, "guide.md"), "local");
  expect(restore(1)).toContain("guide.md");
  expect(readFileSync(join(root, "guide.md"), "utf8")).toBe("local");
  expect(existsSync(home)).toBe(false);
}, 40000);

it.each([false, true])("第二个文件发布失败，回滚新文件与库记录，已有库=%s", existing => {
  init("A");
  backup();
  home = join(dir, "dest-home");
  if (existing) {
    root = join(dir, "unrelated");
    init("C");
  }
  root = join(dir, "target");
  const inject = join(dir, "failure.cjs");
  writeFileSync(inject, `
    const fs = require("node:fs");
    let count = 0;
    const link = fs.linkSync;
    fs.linkSync = (...args) => {
      if (++count === 2) throw Error("injected publish error");
      return link(...args);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  preload = "--require=" + inject;
  expect(restore(1)).toContain("injected publish error");
  expect(existsSync(root)).toBe(false);
  if (!existing) expect(existsSync(home)).toBe(false);
  else {
    const db = new Database(join(home, "twig.db"), { readonly: true });
    try { expect(new Repositories(db).listProjects().map(p => p.name)).toEqual(["C"]); }
    finally { db.close(); }
  }
  preload = "";
  restore();
}, 30000);

it("两次读取间档案变动时拒绝生成包，也不允许包自包含", () => {
  init("A");
  const external = file;
  file = join(root, "notes/export.json");
  expect(backup(1)).toContain("输出不能");
  file = external;
  const inject = join(dir, "edit.cjs");
  writeFileSync(inject, `
    const fs = require("node:fs");
    const read = fs.readFileSync;
    let edited = false;
    fs.readFileSync = (path, ...rest) => {
      const old = read(path, ...rest);
      if (!edited && String(path).endsWith("/guide.md")) {
        edited = true;
        fs.appendFileSync(path, "concurrent edit");
      }
      return old;
    };
    require("node:module").syncBuiltinESMExports();
  `);
  preload = "--require=" + inject;
  expect(backup(1)).toContain("正在变化");
  expect(existsSync(file)).toBe(false);
  expect(readFileSync(join(root, "guide.md"), "utf8")).toContain("concurrent edit");
}, 20000);

it("手改决策记录未留尾换行，追加仍独立成行，保留原文与数据库同步基线", () => {
  init("A");
  decision("api", "最初");
  const path = "notes/features/api/决策记录.md";
  appendFileSync(join(root, path), "\n## D-7：人工记录\n旧正文");
  const before = readFileSync(join(root, path), "utf8");
  expect(decision("api", "追加")).toContain("D-8");
  const after = readFileSync(join(root, path), "utf8");
  expect(after.startsWith(before + "\n## D-8：追加\n")).toBe(true);
  const traced = JSON.parse(cli(0, "decisions", "--key", "api", "--json"));
  expect(traced.warnings).toEqual([]);
  expect(traced.items[1]).toMatchObject({ id: "D-7", body: "旧正文" });
  expect(traced.items[2]).toMatchObject({ id: "D-8", path, source: "markdown" });
  const db = new Database(join(home, "twig.db"), { readonly: true });
  try {
    const repos = new Repositories(db);
    const id = repos.getProjectByRoot(root)!.id;
    expect(repos.projectDecisions(id).at(-1)).toMatchObject({ seq: 8, title: "追加" });
    expect(repos.getFileHash(id, path)).toBe(sha1(after));
  } finally { db.close(); }
}, 20000);

it("相对路径带 ./ 和目录尾斜杠时可追溯、备份及恢复，保留克隆已有配置", () => {
  cli(0, "init", "--no-agents-md", "--name", "A", "--archive-root", "./notes/", "--spec-file", "./guide.md");
  decision("api", "回归");
  const config = readFileSync(join(root, ".twig.json"), "utf8");
  const path = "notes/features/api/决策记录.md";
  const content = readFileSync(join(root, path), "utf8");
  backup();
  const { manifest } = JSON.parse(readFileSync(file, "utf8"));
  expect(manifest.project).toMatchObject({ archiveRoot: "notes", specFile: "guide.md" });
  expect(manifest.files).toContainEqual({ path, content });
  expect(JSON.parse(cli(0, "decisions", "--json")).items[0]).toMatchObject({ path, source: "markdown" });

  home = join(dir, "new-home");
  root = join(dir, "clone");
  mkdirSync(root);
  const target = join(root, ".twig.json");
  writeFileSync(target, config.replace("./notes/", "../notes"));
  expect(restore(1, "--dry-run")).toContain("notes");
  expect(existsSync(home)).toBe(false);
  writeFileSync(target, config);
  restore(0, "--dry-run");
  restore();
  expect(readFileSync(target, "utf8")).toBe(config);
  expect(readFileSync(join(root, path), "utf8")).toBe(content);
  const db = new Database(join(home, "twig.db"), { readonly: true });
  try {
    const repos = new Repositories(db);
    const project = repos.getProjectByRoot(root)!;
    expect(project).toMatchObject({ archiveRoot: "./notes/", specFile: "./guide.md" });
    expect(repos.getFileHash(project.id, path)).toBe(sha1(content));
  } finally { db.close(); }
  file = join(dir, "second.json");
  backup();
}, 30000);

it("features 目录下的 Markdown 索引可随功能原文一同迁移", () => {
  init("A");
  decision("api", "记录");
  const index = "notes/features/README.md";
  writeFileSync(join(root, index), "# 功能列表\n");
  backup();
  home = join(dir, "new-home");
  root = join(dir, "clone");
  restore();
  expect(readFileSync(join(root, index), "utf8")).toBe("# 功能列表\n");
  expect(JSON.parse(cli(0, "decisions", "--key", "api", "--json")).items[0])
    .toMatchObject({ title: "记录", source: "markdown" });
}, 20000);

it("质量命令的 NUL 分隔输出不会阻止备份，命令及日志仍全部移除", () => {
  writeFileSync(join(root, ".twig.json"), JSON.stringify({
    qualityCommands: { list: "printf 'PRIVATE_OUTPUT\\000second'" },
  }));
  init("A");
  cli(0, "run-quality");
  backup();
  const raw = readFileSync(file, "utf8");
  expect(raw).not.toContain("PRIVATE_OUTPUT");
  const summary = JSON.parse(JSON.parse(raw).manifest.records.quality_runs[0].summary);
  expect(summary.results[0]).toMatchObject({ name: "list", command: "", outputTail: "" });
  home = join(dir, "new-home");
  root = join(dir, "clone");
  restore(0, "--dry-run");
}, 20000);
