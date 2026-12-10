import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { FeatureService } from "../src/services/featureService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { ProjectResolver } from "../src/services/projectResolver.js";
import { SpecService } from "../src/services/specService.js";
import { archiveDirFor, copyMissingArchiveFiles } from "../src/services/archivePaths.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let root: string;
let home: string;
let repos: Repositories;
let prevTwigHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-loc-repo-"));
  home = mkdtempSync(join(tmpdir(), "twig-loc-home-"));
  prevTwigHome = process.env.TWIG_HOME;
  process.env.TWIG_HOME = home; // twig 托管目录必须落在隔离 home，不能碰真实 ~/.twig
  repos = new Repositories(openMemoryDb());
});

afterEach(() => {
  if (prevTwigHome === undefined) delete process.env.TWIG_HOME;
  else process.env.TWIG_HOME = prevTwigHome;
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function register(location: "project" | "twig" = "twig") {
  return repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md", location);
}

function project() {
  return repos.getProjectByRoot(root)!;
}

/** twig 托管根：~/.twig/archives/<id>-demo */
function managedBase(p = project()) {
  return join(home, "archives", `${p.id}-demo`);
}

describe("档案存储位置：twig 托管模式", () => {
  it("ArchiveService 全部路径落在 ~/.twig/archives/<id>-<slug>/ 下，仓库内不产生档案", () => {
    register();
    const archive = new ArchiveService(project());
    expect(archive.baseDir).toBe(managedBase());
    expect(archive.archiveDir).toBe(join(managedBase(), "doc/development"));
    expect(archive.featuresDir).toBe(join(managedBase(), "doc/development/features"));
    expect(archive.specPath).toBe(join(managedBase(), "doc/development/通用开发工作流规范.md"));
    archive.ensureIndex();
    expect(existsSync(archive.indexFile)).toBe(true);
    expect(existsSync(join(root, "doc/development/开发索引.md"))).toBe(false); // 仓库内不产生
  });

  it("initFeature 六件套写入 twig 目录（文件断言），仓库内不存在", () => {
    register();
    const archive = new ArchiveService(project());
    const r = archive.initFeature("支付回调", "支付回调功能");
    expect(r.created).toHaveLength(6);
    for (const abs of r.created) {
      expect(abs.startsWith(managedBase())).toBe(true);
      expect(existsSync(abs)).toBe(true);
    }
    expect(archive.sixFileStatus("支付回调")["会话记录.md"]).toBe(true);
    expect(existsSync(join(root, "doc/development/features/支付回调"))).toBe(false);
  });

  it("写入穿透：appendSession 同时落文件、库与同步基线（文件 + 库双断言）", () => {
    register();
    new SpecService(repos).seedFor(project());
    const r = new FeatureService(repos, project()).appendSession(
      "订单导出",
      "首轮开发",
      "- 目标：导出订单\n- 验证：npm test",
      "2026-12-10T09:00:00+08:00",
      null,
    );
    // 文件：内容在 twig 托管目录且含会话标题
    expect(r.path.startsWith(managedBase())).toBe(true);
    const content = readFileSync(r.path, "utf8");
    expect(content).toContain("## S-1：首轮开发");
    expect(content).toContain("订单导出");
    // 库：sessions 表有序号记录
    expect(repos.listSessions(project().id, "订单导出")).toHaveLength(1);
    // 库：同步基线已建立（相对档案根路径键，与 project 模式一致）
    expect(repos.getFileHash(project().id, "doc/development/features/订单导出/会话记录.md")).toBeDefined();
  });

  it("updateChecklist 穿透：追加 + 勾选写文件并刷新基线", () => {
    register();
    new SpecService(repos).seedFor(project());
    const svc = new FeatureService(repos, project());
    const r1 = svc.updateChecklist("清单功能", { append: ["边界用例"] });
    expect(r1.appended).toBe(1);
    const r = svc.updateChecklist("清单功能", { check: ["边界用例"] });
    expect(r.path.startsWith(managedBase())).toBe(true);
    expect(readFileSync(r.path, "utf8")).toContain("- [x] 边界用例");
    expect(repos.getFileHash(project().id, "doc/development/features/清单功能/验收清单.md")).toBeDefined();
  });

  it("路径穿越防护在 twig 模式下同样生效（只允许档案目录内 .md）", () => {
    register();
    const archive = new ArchiveService(project());
    expect(archive.readArchiveFile("../../etc/passwd.md")).toBeNull();
    expect(archive.readArchiveFile("../outside.md")).toBeNull();
    expect(() => archive.writeArchiveFile("../escape.md", "x")).toThrow(/非法路径/);
    // 合法相对路径（相对档案根）可写
    archive.ensureIndex();
    const abs = archive.writeArchiveFile("doc/development/开发索引.md", "# 开发索引\n");
    expect(existsSync(abs)).toBe(true);
  });

  it("交接自检在 twig 模式下通过：不进仓库，无 git 暂存错误", () => {
    register();
    const archive = new ArchiveService(project());
    // 播种并物化规范（与 init 同款：库 + 文件双落）
    new SpecService(repos).seedFor(project());
    mkdirSync(dirname(archive.specPath), { recursive: true });
    writeFileSync(archive.specPath, new SpecService(repos).getSpec(project()).content);
    archive.ensureIndex();
    archive.initFeature("自检功能", "自检");
    const report = new HandoffService(repos, project()).check();
    expect(report.errors).toBe(0);
    expect(report.issues.filter((i) => i.check === "git-staged" && i.level === "error")).toHaveLength(0);
  });

  it("listArchiveFiles 返回相对档案根路径，与 project 模式键形态一致", () => {
    register();
    const archive = new ArchiveService(project());
    archive.ensureIndex();
    archive.initFeature("列文件", "列文件");
    const files = archive.listArchiveFiles();
    expect(files).toContain("doc/development/开发索引.md");
    expect(files).toContain("doc/development/features/列文件/功能契约.md");
  });
});

describe("档案存储位置：兼容与迁移", () => {
  it("存量项目默认 project 模式：4 参 upsertProject 不破坏现有行为，档案写仓库内", () => {
    repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
    expect(project().archiveLocation).toBe("project");
    const archive = new ArchiveService(project());
    archive.ensureIndex();
    expect(archive.indexFile.startsWith(root)).toBe(true);
    expect(existsSync(join(root, "doc/development/开发索引.md"))).toBe(true);
  });

  it("ProjectResolver 懒同步：手改 .twig.json 的 archiveLocation 后任意命令即回写库", () => {
    repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
    writeFileSync(
      join(root, ".twig.json"),
      JSON.stringify({ name: "demo", archiveRoot: "doc/development", specFile: "doc/development/通用开发工作流规范.md", archiveLocation: "twig" }),
    );
    const { project: resolved } = new ProjectResolver(repos).resolve(root);
    expect(resolved.archiveLocation).toBe("twig");
    expect(project().archiveLocation).toBe("twig"); // 已回写库：status/--all/看板等 listProjects 入口同步生效
  });

  it("非法 archiveLocation 直接报错（防笔误静默落回默认）", () => {
    register();
    writeFileSync(
      join(root, ".twig.json"),
      JSON.stringify({ name: "demo", archiveRoot: "doc/development", specFile: "doc/development/通用开发工作流规范.md", archiveLocation: "twigh" }),
    );
    expect(() => new ProjectResolver(repos).resolve(root)).toThrow(/非法档案存储位置/);
  });

  it("copyMissingArchiveFiles 只补缺不覆盖，旧位置文件原样保留", () => {
    const from = join(root, "from");
    const to = join(root, "to");
    mkdirSync(join(from, "features/a"), { recursive: true });
    writeFileSync(join(from, "开发索引.md"), "# 旧\n");
    writeFileSync(join(from, "features/a/会话记录.md"), "旧内容\n");
    mkdirSync(join(to, "features/a"), { recursive: true });
    writeFileSync(join(to, "开发索引.md"), "# 新\n"); // 目标已有 → 保留
    const copied = copyMissingArchiveFiles(from, to);
    expect(copied).toBe(1); // 仅 features/a/会话记录.md
    expect(readFileSync(join(to, "开发索引.md"), "utf8")).toBe("# 新\n");
    expect(readFileSync(join(to, "features/a/会话记录.md"), "utf8")).toBe("旧内容\n");
    expect(readFileSync(join(from, "开发索引.md"), "utf8")).toBe("# 旧\n"); // 旧位置不动
  });

  it("同步基线键与存储位置无关：切换位置后相对路径键不变", () => {
    const p1 = repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md", "project");
    const dir = archiveDirFor(p1, "twig");
    expect(dir).toBe(join(home, "archives", `${p1.id}-demo`, "doc/development"));
    expect(archiveDirFor(p1, "project")).toBe(join(root, "doc/development"));
  });
});

describe("CLI：init --archive-location", () => {
  function runCli(args: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: repoRoot,
      env: { ...process.env, TWIG_HOME: home },
      encoding: "utf8",
    });
  }

  beforeEach(() => {
    writeFileSync(join(home, "twig.db"), ""); // 预置空库，避免把本机真实项目登记进临时 home
  });

  it("--archive-location twig：档案全部落在 ~/.twig/archives/，.twig.json 记录位置", () => {
    const r = runCli(["init", "--root", root, "--no-agents-md", "--archive-location", "twig"]);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(root, "doc/development"))).toBe(false);
    const dirs = readdirSync(join(home, "archives"));
    expect(dirs).toHaveLength(1);
    const base = join(home, "archives", dirs[0]);
    expect(existsSync(join(base, "doc/development/开发索引.md"))).toBe(true);
    expect(existsSync(join(base, "doc/development/通用开发工作流规范.md"))).toBe(true);
    const cfg = JSON.parse(readFileSync(join(root, ".twig.json"), "utf8")) as { archiveLocation?: string };
    expect(cfg.archiveLocation).toBe("twig");
  });

  it("位置迁移：project → twig 自动复制旧档案（两边文件都在，内容一致），再 init 沿用 twig", () => {
    const first = runCli(["init", "--root", root, "--no-agents-md"]);
    expect(first.status, first.stderr).toBe(0);
    const s = runCli(["append-session", "--key", "迁移功能", "--title", "会话一", "--content", "目标/操作/验证", "--started-at", "2026-12-10T09:00:00+08:00", "--root", root]);
    expect(s.status, s.stderr).toBe(0);
    const repoSession = join(root, "doc/development/features/迁移功能/会话记录.md");
    expect(existsSync(repoSession)).toBe(true);

    const second = runCli(["init", "--root", root, "--no-agents-md", "--archive-location", "twig"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("档案迁移");
    const dirs = readdirSync(join(home, "archives"));
    const managedSession = join(home, "archives", dirs[0], "doc/development/features/迁移功能/会话记录.md");
    expect(existsSync(managedSession)).toBe(true); // 新位置有副本
    expect(existsSync(repoSession)).toBe(true); // 旧位置保留未动
    expect(readFileSync(managedSession, "utf8")).toBe(readFileSync(repoSession, "utf8"));

    const third = runCli(["init", "--root", root, "--no-agents-md"]); // 不带参数：沿用既有位置
    expect(third.status, third.stderr).toBe(0);
    const cfg = JSON.parse(readFileSync(join(root, ".twig.json"), "utf8")) as { archiveLocation?: string };
    expect(cfg.archiveLocation).toBe("twig");
  });

  it("非法 --archive-location 报错退出非 0，不产生档案", () => {
    const r = runCli(["init", "--root", root, "--no-agents-md", "--archive-location", "nowhere"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/非法档案存储位置/);
    expect(existsSync(join(root, "doc/development"))).toBe(false);
  });

  it("twig 模式下 check 通过且仓库内无档案残留", () => {
    const init = runCli(["init", "--root", root, "--no-agents-md", "--archive-location", "twig"]);
    expect(init.status, init.stderr).toBe(0);
    const check = runCli(["check", "--root", root]);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(existsSync(join(root, "doc/development"))).toBe(false);
  });
});
