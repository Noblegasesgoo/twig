import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { QualityService } from "../src/services/qualityService.js";
import { HandoffService } from "../src/services/handoffService.js";
import type { ProjectFile } from "../src/domain/types.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-quality-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("demo", root, "doc/development", "doc/development/spec.md");
  mkdirSync(join(root, "doc/development"), { recursive: true });
  writeFileSync(join(root, "doc/development/spec.md"), "# spec\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function project() {
  return repos.getProjectByRoot(root)!;
}

function writeConfig(file: Partial<ProjectFile>) {
  writeFileSync(join(root, ".twig.json"), JSON.stringify({ name: "demo", archiveRoot: "doc/development", specFile: "doc/development/spec.md", ...file }, null, 2));
}

describe("QualityService.run", () => {
  it("命令成功：exit code 0、输出尾部摘要、结果入库", async () => {
    writeConfig({ qualityCommands: { test: "node -e \"console.log('all tests passed')\"" } });
    const svc = new QualityService(repos, project());
    const r = await svc.run();
    expect(r.configured).toBe(true);
    expect(r.ok).toBe(true);
    expect(r.results).toHaveLength(1);
    expect(r.results[0].exitCode).toBe(0);
    expect(r.results[0].outputTail).toContain("all tests passed");
    // 入库：check 检查项与看板趋势消费同一份记录
    expect(repos.listQualityRuns(project().id)).toHaveLength(1);
    expect(svc.latestRun()?.ok).toBe(true);
  });

  it("命令失败：捕获非零 exit code，ok=false，摘要留痕定位", async () => {
    writeConfig({ qualityCommands: { build: "node -e \"console.error('boom'); process.exit(3)\"" } });
    const r = await new QualityService(repos, project()).run();
    expect(r.ok).toBe(false);
    expect(r.results[0].exitCode).toBe(3);
    expect(r.results[0].outputTail).toContain("boom");
    expect(repos.listQualityRuns(project().id)[0].ok).toBe(0);
  });

  it("多条命令逐条执行，任一失败则整体未通过", async () => {
    writeConfig({
      qualityCommands: {
        lint: "node -e \"\"",
        test: "node -e \"process.exit(1)\"",
        build: "node -e \"\"",
      },
    });
    const r = await new QualityService(repos, project()).run();
    expect(r.results.map((x) => x.name)).toEqual(["lint", "test", "build"]);
    expect(r.ok).toBe(false);
    expect(r.results.filter((x) => x.exitCode === 0)).toHaveLength(2);
  });

  it("超时强杀整组：shell 拉起的孙进程不残留成孤儿", async () => {
    const pidFile = join(root, "grandchild.pid");
    // 命令本身起一个会存活 30s 的孙进程（node），并把自己的 pid 落盘供断言
    const script =
      "const{spawn}=require('node:child_process');const{writeFileSync}=require('node:fs');" +
      "const c=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});" +
      "writeFileSync(process.argv[1],String(c.pid));setTimeout(()=>{},30000)";
    writeConfig({
      qualityCommands: { slow: `node -e "${script}" "${pidFile}"` },
      qualityTimeoutSeconds: 1,
    });
    const started = Date.now();
    const r = await new QualityService(repos, project()).run();
    expect(r.results[0].timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8000);
    if (process.platform === "win32") return; // 进程组强杀仅 POSIX；Windows 退化为只杀直接子进程（原行为）
    const pid = Number(readFileSync(pidFile, "utf8"));
    // 孙进程与 shell 同进程组，应随组一起收到 SIGTERM；轮询防时序抖动
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (alive) await new Promise((res) => setTimeout(res, 100));
    }
    expect(alive).toBe(false); // 仍存活即超时强杀漏掉的孤儿
  }, 15000);

  it("单条超时保护：超时强杀并标记 timedOut", async () => {
    writeConfig({
      qualityCommands: { slow: "node -e \"setTimeout(() => {}, 10000)\"" },
      qualityTimeoutSeconds: 1,
    });
    const started = Date.now();
    const r = await new QualityService(repos, project()).run();
    expect(Date.now() - started).toBeLessThan(8000);
    expect(r.ok).toBe(false);
    expect(r.results[0].timedOut).toBe(true);
    expect(r.results[0].exitCode).toBeNull();
  }, 10000); // 命令限时 1 秒，进程组清理最多再等 5 秒。实际耗时仍须低于 8 秒。

  it("qualityCommands 未配置/为空：明确返回未配置，不报错、不入库", async () => {
    const r = await new QualityService(repos, project()).run();
    expect(r.configured).toBe(false);
    expect(r.ok).toBe(true);
    expect(r.results).toEqual([]);
    expect(repos.listQualityRuns(project().id)).toHaveLength(0);
  });
});

describe("check_handoff 质量检查项分级", () => {
  function qualityIssues() {
    return new HandoffService(repos, project()).check().issues.filter((i) => i.check === "quality");
  }

  it("已配置但从未执行：warn（启发式提醒），不阻断自检", () => {
    writeConfig({ qualityCommands: { test: "node -e \"\"" } });
    const issues = qualityIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0].level).toBe("warn");
    expect(issues[0].message).toContain("尚未执行");
  });

  it("最近一次执行失败：error（exit code 是客观证据），阻断自检", async () => {
    writeConfig({ qualityCommands: { test: "node -e \"process.exit(1)\"" } });
    await new QualityService(repos, project()).run();
    const report = new HandoffService(repos, project()).check();
    const issues = report.issues.filter((i) => i.check === "quality");
    expect(issues).toHaveLength(1);
    expect(issues[0].level).toBe("error");
    expect(issues[0].message).toContain("test");
    expect(report.ok).toBe(false);
  });

  it("最近一次执行通过：无质量检查项", async () => {
    writeConfig({ qualityCommands: { test: "node -e \"\"" } });
    await new QualityService(repos, project()).run();
    expect(qualityIssues()).toHaveLength(0);
  });

  it("未配置：跳过本检查项（无 quality issue）", () => {
    expect(qualityIssues()).toHaveLength(0);
  });
});

describe("run-quality CLI", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "twig-home-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function runCli(args: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: repoRoot,
      env: { ...process.env, TWIG_HOME: home },
      encoding: "utf8",
    });
  }

  it("成功 exit 0、失败 exit 1、未配置 exit 0 且明示", async () => {
    const init = runCli(["init", "--root", root, "--no-agents-md"]);
    expect(init.status, init.stderr).toBe(0);
    writeConfig({ qualityCommands: { test: "node -e \"\"" } });
    const ok = runCli(["run-quality", "--root", root]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("全部通过");

    writeConfig({ qualityCommands: { test: "node -e \"process.exit(1)\"" } });
    const bad = runCli(["run-quality", "--root", root]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("失败（exit 1）");

    writeConfig({});
    const none = runCli(["run-quality", "--root", root]);
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).toContain("未配置");
  });

  it("check --with-quality：顺带执行质量命令并进入自检报告", async () => {
    const init = runCli(["init", "--root", root, "--no-agents-md"]);
    expect(init.status, init.stderr).toBe(0);
    writeConfig({ qualityCommands: { test: "node -e \"process.exit(1)\"" } });
    const r = runCli(["check", "--with-quality", "--root", root]);
    expect(r.stdout).toContain("质量命令执行");
    expect(r.stdout).toContain("[FAIL] [quality]");
    expect(r.status).toBe(1);
  });
});

describe("质量证据与执行结果独立", () => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
  const check = () => new HandoffService(repos, project()).check();

  it("已提交、暂存、未暂存、未跟踪、删除及命令配置变化均提示重跑，重跑可刷新", async () => {
    const path = join(root, "file with space.ts");
    writeFileSync(path, "A");
    writeFileSync(join(root, ".gitignore"), "build/\n");
    writeConfig({ qualityCommands: { test: "exit 0" } });
    git("add", ".");
    git("commit", "-qm", "base");
    const quality = new QualityService(repos, project());
    const run = async () => expect((await quality.run()).evidence?.state).toBe("current");
    const stale = () => {
      const report = check();
      expect(report.evidence?.state).toBe("stale");
      expect(report.issues.find(i => i.check === "quality-evidence")).toMatchObject({ level: "warn" });
      expect(report.issues.find(i => i.check === "quality")).toBeUndefined();
    };
    await run();
    mkdirSync(join(root, "build"));
    writeFileSync(join(root, "build/out.js"), "ignored");
    const checklist = "doc/development/features/one/验收清单.md";
    mkdirSync(dirname(join(root, checklist)), { recursive: true });
    writeFileSync(join(root, checklist), "- [x] OK");
    git("add", checklist);
    git("commit", "-qm", "checklist");
    expect(check().evidence?.state).toBe("current");
    writeFileSync(path, "B");
    stale();
    await run();
    writeFileSync(path, "C");
    stale();
    git("add", ".");
    writeFileSync(path, "B");
    stale(); // 工作区内容恢复，但暂存内容不同
    git("commit", "-qm", "source");
    git("restore", ".");
    stale();
    await run();
    writeFileSync(join(root, "new.ts"), "new");
    stale();
    await run();
    rmSync(path);
    stale();
    await run();
    writeConfig({ qualityCommands: { test: "exit 1" } });
    stale();
    expect((await quality.run()).ok).toBe(false);
    writeFileSync(path, "D");
    expect(check()).toMatchObject({ ok: false, evidence: { state: "stale" } });
    expect(check().issues.some(i => i.check === "quality" && i.level === "error")).toBe(true);
    expect(repos.listQualityRuns(project().id)).toHaveLength(6);
  });

  it("跳过工作树、假定不变、形似索引的未跟踪文件仍按实际内容与执行位取证", async () => {
    writeConfig({ qualityCommands: { test: "exit 0" } });
    const names = ["skip", "assumed", process.platform === "win32" ? "H fake.ts" : "? 100644 fake 0\tname\n.ts"];
    for (const name of names) writeFileSync(join(root, name), "A");
    git("add", "skip", "assumed");
    git("commit", "-qm", "base");
    git("update-index", "--skip-worktree", "skip");
    git("update-index", "--assume-unchanged", "assumed");
    const quality = new QualityService(repos, project());
    const report = await quality.run();
    expect(report.evidence?.state).toBe("current");
    for (const name of names) {
      const path = join(root, name);
      const { atime, mtime } = statSync(path);
      writeFileSync(path, "B");
      utimesSync(path, atime, mtime);
      expect(quality.evidence(report).state).toBe("stale");
      writeFileSync(path, "A");
      expect(quality.evidence(report).state).toBe("current");
    }
    if (process.platform === "win32") return;
    chmodSync(join(root, "skip"), 0o755);
    expect(quality.evidence(report).state).toBe("stale");
  });

  it("被忽略的目录链接不能代替已跟踪源码的上级目录", async () => {
    writeConfig({ qualityCommands: { test: "exit 0" } });
    writeFileSync(join(root, ".gitignore"), "src\n");
    mkdirSync(join(root, "src/nested"), { recursive: true });
    writeFileSync(join(root, "src/nested/file.ts"), "A");
    git("add", "-f", "src/nested/file.ts");
    const quality = new QualityService(repos, project());
    const report = await quality.run();
    expect(report.evidence?.state).toBe("current");
    const moved = join(root, ".git/moved");
    renameSync(join(root, "src"), moved);
    expect(quality.evidence(report).state).toBe("stale");
    symlinkSync(moved, join(root, "src"), "junction");
    expect(quality.evidence(report).state).toBe("unknown");
  });

  it("无提交仓可留证，同名冲突每一阶段独立参与指纹，HEAD 对象损坏不能视作初始仓", async () => {
    writeConfig({ qualityCommands: { test: "exit 0" } });
    writeFileSync(join(root, "file"), "A");
    const a = git("hash-object", "-w", "file").toString().trim();
    const b = git("hash-object", "-w", ".twig.json").toString().trim();
    const stages = (ids: string[]) => execFileSync("git", ["update-index", "--index-info"], {
      cwd: root, input: ids.map((id, i) => `100644 ${id} ${i + 1}\tfile\n`).join(""),
    });
    stages([a, a, a]);
    const quality = new QualityService(repos, project());
    const report = await quality.run();
    expect(report.evidence?.state).toBe("current");
    for (const ids of [[b, a, a], [a, b, a], [a, a, b]]) {
      stages(ids);
      expect(quality.evidence(report).state).toBe("stale");
    }
    stages([a, a, a]);
    expect(quality.evidence(report).state).toBe("current");
    writeFileSync(join(root, ".git/HEAD"), "1".repeat(a.length) + "\n");
    expect(quality.evidence(report).state).toBe("unknown");
  });

  it("HEAD 所指分支的引用内容损坏时不能沿用无提交仓的证据", async () => {
    writeConfig({ qualityCommands: { test: "exit 0" } });
    const quality = new QualityService(repos, project());
    const report = await quality.run();
    expect(report.evidence?.state).toBe("current");
    git("symbolic-ref", "HEAD", "refs/heads/broken");
    writeFileSync(join(root, ".git/refs/heads/broken"), "broken\n");
    expect(quality.evidence(report).state).toBe("unknown");
  });

  it("旧摘要、非 Git 及命令执行中改动均不能给出仍有效", async () => {
    writeConfig({ qualityCommands: { test: "echo changed > file.ts", lint: "exit 0" } });
    repos.recordQualityRun(project().id, true, JSON.stringify({ results: [{ name: "test" }] }));
    expect(check().evidence?.state).toBe("unknown");
    expect(check().evidence?.message).toContain("旧记录");
    const quality = new QualityService(repos, project());
    const result = await quality.run();
    expect(result.ok).toBe(true);
    expect(result.results[0].fingerprint?.source).not.toBe(result.results[1].fingerprint?.source);
    expect(check().evidence?.message).toContain("执行期间");
    rmSync(join(root, ".git"), { recursive: true });
    expect((await quality.run()).evidence?.state).toBe("unknown");
  });
});
