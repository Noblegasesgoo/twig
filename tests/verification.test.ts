import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Repositories } from "../src/storage/repositories.js";
import { withSnapshot } from "../src/storage/db.js";

let sandbox: string;
let home: string;
let root: string;
const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
  encoding: "utf8", env: { ...process.env, TWIG_HOME: home },
});
function git(...args: string[]) {
  execFileSync("git", args, { cwd: root });
}
function init(...args: string[]) {
  const result = cli("init", "--root", root, "--name", "demo", "--no-agents-md", ...args);
  expect(result.status, result.stderr).toBe(0);
}
function config(data: object) {
  const path = join(root, ".twig.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...data }));
}

// 包括空目录、DB/日志、Git index、锁、全部历史/基线、托管和随仓档案；同内容重写也算变化。
function snapshot() {
  return readdirSync(sandbox, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const path = join(sandbox, name);
    const st = statSync(path, { bigint: true });
    return [name, st.ctimeNs, st.isFile() && createHash("sha256").update(readFileSync(path)).digest("hex")];
  });
}
function inspect(...args: string[]) {
  const before = snapshot();
  const result = cli(...args, "--root", root);
  expect(snapshot()).toEqual(before);
  return result.stdout + result.stderr;
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "twig-verify-")));
  home = join(sandbox, "home");
  root = join(sandbox, "repo");
  mkdirSync(root);
  vi.stubEnv("TWIG_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

it("CLI 与独立 MCP 启动时不建目录，不迁移旧库，可诊断非 Git、坏配置和损坏数据库", () => {
  expect(inspect("doctor")).toMatch(/不是 Git 仓库/);
  expect(inspect("upgrade-spec", "--dry-run", "--all")).toContain("数据库不存在");
  for (const entry of ["src/index.ts", "src/cli.ts"]) {
    const rpc = spawnSync(process.execPath, ["--import", "tsx", resolve(entry)], {
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "upgrade_spec", arguments: { all: true, dry_run: true } } }) + "\n",
      encoding: "utf8", env: { ...process.env, TWIG_HOME: home },
    });
    expect(rpc.stdout, rpc.stderr).toContain("数据库不存在");
    expect(existsSync(home)).toBe(false);
  }
  mkdirSync(home);
  const db = new Database(join(home, "twig.db"));
  db.pragma("user_version = 4");
  db.close();
  writeFileSync(join(root, ".twig.json"), "{");
  expect(inspect("doctor")).toMatch(/v4[\s\S]*\.twig\.json/);
  expect(inspect("upgrade-spec", "--dry-run")).toContain("v4");
  writeFileSync(join(home, "twig.db"), "bad");
  expect(inspect("doctor")).toContain("损坏");
}, 20000);

it("真实 CLI 检查自定义路径、锁、hook 和命令，仅在匹配计划后追加历史、决策和基线", () => {
  git("init", "-q");
  git("config", "core.hooksPath", ".custom-hooks");
  init("--archive-root", "notes", "--spec-file", "guide.md", "--hook");
  config({ qualityCommands: { test: "touch ran" }, staleLockHours: 0.000001 });
  expect(cli("lock", "acquire", "--root", root, "--key", "demo", "--session", "S").status).toBe(0);
  const file = join(root, "guide.md");
  writeFileSync(file, "edit");
  const report = inspect("doctor");
  expect(report).toContain(".custom-hooks/post-commit");
  expect(report).toContain("已安装且可执行");
  expect(report).toContain("异常锁 demo");
  expect(report).toContain("guide.md");
  expect(existsSync(join(root, "ran"))).toBe(false);
  const args = ["upgrade-spec", "--force", "--to", "2.0.0"];
  expect(inspect(...args, "--dry-run", "--all")).toMatch(/2\.0\.0[\s\S]*覆盖本地修改/);
  const token = () => inspect(...args, "--dry-run").match(/--plan ([a-f0-9]{64})/)![1];
  const first = token();
  writeFileSync(file, "changed");
  expect(inspect(...args, "--plan", first)).toContain("重新预演");
  const applied = cli(...args, "--root", root, "--plan", token());
  expect(applied.stdout, applied.stderr).toContain("已升级");
  withSnapshot(db => {
    const repos = new Repositories(db);
    const project = repos.getProjectByRoot(root)!;
    const spec = repos.latestSpec(project.id)!;
    expect(spec.version).toBe("2.0.0");
    expect(spec.content).toBe(readFileSync(file, "utf8"));
    expect(repos.getFileHash(project.id, "guide.md")).toBe(createHash("sha1").update(spec.content).digest("hex"));
    const decision = "notes/features/规范升级/决策记录.md";
    expect(readFileSync(join(root, decision), "utf8")).toContain(repos.listDecisions(project.id, "规范升级")[0].body);
    expect(repos.getFileHash(project.id, decision)).toBeTruthy();
  });
  writeFileSync(file, "<<<<<<< local\n=======\n>>>>>>> twig\n");
  expect(inspect(...args, "--dry-run")).toContain("待人工裁决");
  rmSync(file);
  expect(inspect("upgrade-spec", "--dry-run")).toContain("跳过物化");
  expect(inspect("upgrade-spec", "--dry-run", "--force")).toContain("重建已删除");
  expect(inspect("doctor")).toContain("缺失");
}, 25000);

it("托管档案、位置冲突、项目改名与失踪目录均不触发自动迁移或重建", () => {
  init("--archive-location", "twig", "--spec-file", "custom.md");
  const path = join(home, "archives/1-demo/custom.md");
  writeFileSync(path, "managed");
  expect(inspect("upgrade-spec", "--dry-run", "--force")).toContain(path);
  writeFileSync(join(root, "custom.md"), "local");
  config({ archiveLocation: "project", qualityCommands: { invalid: 9 } });
  expect(inspect("doctor")).toMatch(/档案迁移冲突[\s\S]*qualityCommands/);
  expect(inspect("upgrade-spec", "--dry-run", "--all")).toContain("档案迁移冲突");
  config({ archiveLocation: "twig", name: "renamed" });
  expect(inspect("doctor")).toContain("1-demo");
  expect(inspect("upgrade-spec", "--dry-run")).toContain("待对齐");
  rmSync(root, { recursive: true });
  expect(inspect("upgrade-spec", "--dry-run", "--all")).toContain("目录不存在");
}, 15000);

it("WAL 活动时读取已提交帧，不创建或修改 SHM，拒绝使用损坏帧", () => {
  init();
  const db = new Database(join(home, "twig.db"));
  try {
    const repos = new Repositories(db);
    const project = repos.getProjectByRoot(root)!;
    repos.saveSpec(project.id, "1.2.0", "old version");
    const wal = join(home, "twig.db-wal");
    expect(statSync(wal).size).toBeGreaterThan(32);
    expect(inspect("upgrade-spec", "--dry-run")).toContain("1.2.0");
    expect(inspect("doctor")).toContain("数据库可读");
    // 只损坏独立副本，绝不改动活动连接持有的 DB。
    const source = home;
    home = join(sandbox, "corrupt");
    mkdirSync(home);
    writeFileSync(join(home, "twig.db"), readFileSync(join(source, "twig.db")));
    const bytes = readFileSync(wal);
    bytes[64] ^= 1;
    writeFileSync(join(home, "twig.db-wal"), bytes);
    expect(inspect("upgrade-spec", "--dry-run")).toContain("无法验证 WAL");
  } finally {
    db.close();
  }
}, 10000);
