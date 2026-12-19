import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { FeatureService } from "../src/services/featureService.js";
import { SIX_FILES } from "../src/domain/types.js";

let root: string;
let db: ReturnType<typeof openMemoryDb>;
let repos: Repositories;
let projectId: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-test-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  db = openMemoryDb();
  repos = new Repositories(db);
  const p = repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
  projectId = p.id;
  mkdirSync(join(root, "doc/development"), { recursive: true });
  writeFileSync(join(root, "doc/development/通用开发工作流规范.md"), "# spec\n");
  execFileSync("git", ["-C", root, "add", "-f", "--", "doc/development/通用开发工作流规范.md"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function project() {
  return repos.getProjectByRoot(root)!;
}

describe("ArchiveService", () => {
  it("initFeature 创建六件套并登记索引，重复调用幂等", () => {
    const archive = new ArchiveService(project());
    const first = archive.initFeature("user-export", "用户导出");
    expect(first.created).toHaveLength(SIX_FILES.length);
    const again = archive.initFeature("user-export", "用户导出");
    expect(again.created).toHaveLength(0);
    for (const f of SIX_FILES) {
      expect(archive.sixFileStatus("user-export")[f as (typeof SIX_FILES)[number]]).toBe(true);
    }
    expect(archive.listFeatureKeysInIndex()).toContain("user-export");
    // 文件已进入暂存区
    const status = execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" });
    expect(status).not.toMatch(/^\?\?.*user-export/m);
  });

  it("checklistUnchecked 只返回未勾选项", () => {
    const archive = new ArchiveService(project());
    archive.initFeature("f1", "f1");
    const items = archive.checklistUnchecked("f1");
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.includes("[ ]"))).toBe(true);
  });
});

describe("HandoffService", () => {
  it("完整档案通过自检", () => {
    new ArchiveService(project()).initFeature("f1", "功能一");
    const report = new HandoffService(repos, project()).check();
    expect(report.errors).toBe(0);
    expect(report.ok).toBe(true);
  });

  it("缺索引登记、缺六件套、档案未暂存均报 error", () => {
    const archive = new ArchiveService(project());
    const { created } = archive.initFeature("f2", "功能二");
    // 制造三类问题：目录不在索引（改名）、缺一个文件、档案未暂存
    execFileSync("git", ["-C", root, "reset", "-q", "--", "."], {});
    const dir = archive.featureDir("f2");
    rmSync(join(dir, "验收清单.md"));
    mkdirSync(archive.featureDir("orphan"));
    const report = new HandoffService(repos, project()).check();
    const checks = report.issues.map((i) => i.check);
    expect(report.ok).toBe(false);
    expect(checks).toContain("six-files");
    expect(checks).toContain("index-consistency");
    expect(checks).toContain("git-staged");
    void created;
  });

  it("已勾选项含否定措辞只报 warn", () => {
    const archive = new ArchiveService(project());
    archive.initFeature("f3", "功能三");
    const checklist = join(archive.featureDir("f3"), "验收清单.md");
    writeFileSync(checklist, "- [x] 测试已执行（对数未完成）\n");
    archive.gitAdd([checklist]); // 仅测试否定措辞，不引入未暂存修改
    const report = new HandoffService(repos, project()).check();
    expect(report.issues.filter((i) => i.check === "checklist-heuristic" && i.level === "warn").length).toBe(1);
    expect(report.ok).toBe(true); // warn 不阻断
  });

  it("中文 key 不误报漏登记（check #4/#5 索引解析支持中文）", () => {
    new ArchiveService(project()).initFeature("奖励配置", "奖励配置");
    const report = new HandoffService(repos, project()).check();
    expect(report.issues.filter((i) => i.check === "index-consistency")).toHaveLength(0);
    expect(report.errors).toBe(0);
    expect(report.ok).toBe(true);
  });
});

describe("FeatureService 写入穿透", () => {
  it("appendSession 写文件并登记 db，seq 递增", () => {
    const svc = new FeatureService(repos, project());
    const r1 = svc.appendSession("feat-x", "首次会话", "操作内容", "2026-12-08T10:00:00+08:00", null);
    const r2 = svc.appendSession("feat-x", "二次会话", "更多内容", "2026-12-08T11:00:00+08:00", "2026-12-08T12:00:00+08:00");
    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(2);
    const state = svc.getState("feat-x");
    expect(state.latestSession?.seq).toBe(2);
    expect(state.openChecklistItems.length).toBeGreaterThan(0);
  });

  it("appendDecision 写文件并登记 db", () => {
    const svc = new FeatureService(repos, project());
    svc.appendDecision("feat-y", "选方案A", "背景/选项/理由");
    expect(svc.getState("feat-y").decisionCount).toBe(1);
  });
});


function sqliteLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function acquireBackdated(key: string, sessionId: string, msAgo: number) {
  repos.acquireLock(projectId, key, sessionId);
  db.prepare("UPDATE session_locks SET acquired_at = ? WHERE project_id = ? AND feature_key = ?").run(
    sqliteLocal(new Date(Date.now() - msAgo)),
    projectId,
    key,
  );
}

/** 齐套最小档案：规范 + 开发索引，全部暂存，使 check 无 error（隔离僵尸锁变量）。 */
function makeCheckClean() {
  writeFileSync(join(root, "doc/development/开发索引.md"), "# 开发索引\n");
  execFileSync("git", ["-C", root, "add", "-f", "--", "doc/development"]);
}

describe("僵尸锁提示（stale-lock warn）", () => {
  it("持有超过 24h 给 warn（含持有者/时长/force_release 指引），未超时无 warn", () => {
    acquireBackdated("feat-old", "S-2026-12-08-01", 25 * 3600 * 1000);
    repos.acquireLock(projectId, "feat-new", "S-2026-12-09-01"); // 刚获取，未超时
    const report = new HandoffService(repos, project()).check();
    const staleWarns = report.issues.filter((i) => i.check === "stale-lock");
    expect(staleWarns).toHaveLength(1);
    expect(staleWarns[0].level).toBe("warn");
    expect(staleWarns[0].message).toContain("S-2026-12-08-01");
    expect(staleWarns[0].message).toContain("lock release --force");
    expect(staleWarns[0].message).toContain("决策记录");
    expect(staleWarns[0].message).toContain("feat-old");
  });

  it("边界：不足 24h 不算超时，24h 过 1 分钟算超时", () => {
    acquireBackdated("feat-edge-ok", "S-1", 24 * 3600 * 1000 - 10 * 1000); // 差 10 秒满 24h
    acquireBackdated("feat-edge-stale", "S-2", 24 * 3600 * 1000 + 60 * 1000);
    const report = new HandoffService(repos, project()).check();
    expect(report.issues.filter((i) => i.check === "stale-lock" && i.message.includes("feat-edge-ok"))).toHaveLength(0);
    expect(report.issues.filter((i) => i.check === "stale-lock" && i.message.includes("feat-edge-stale"))).toHaveLength(1);
  });

  it("阈值可被构造参数覆盖：1h 阈值对 2h 锁告警，48h 阈值对 25h 锁不告警", () => {
    acquireBackdated("feat-2h", "S-1", 2 * 3600 * 1000);
    const strict = new HandoffService(repos, project(), 1).check();
    expect(strict.issues.filter((i) => i.check === "stale-lock")).toHaveLength(1);
    const loose = new HandoffService(repos, project(), 48).check();
    expect(loose.issues.filter((i) => i.check === "stale-lock")).toHaveLength(0);
  });

  it("非法阈值（0/负数/非数）回退默认 24h", () => {
    acquireBackdated("feat-25h", "S-1", 25 * 3600 * 1000);
    for (const bad of [0, -1, Number.NaN, "abc" as unknown as number]) {
      const report = new HandoffService(repos, project(), bad).check();
      expect(report.issues.filter((i) => i.check === "stale-lock")).toHaveLength(1);
    }
  });

  it("僵尸锁 warn 不阻断自检（ok=true、无 error）", () => {
    makeCheckClean();
    acquireBackdated("feat-zombie", "S-失联-01", 30 * 3600 * 1000);
    const report = new HandoffService(repos, project()).check();
    expect(report.ok).toBe(true);
    expect(report.errors).toBe(0);
    expect(report.issues.filter((i) => i.check === "stale-lock" && i.level === "warn")).toHaveLength(1);
  });

  it("FeatureService.getState 对超时锁给 stale 标记与持有时长", () => {
    acquireBackdated("feat-state", "S-1", 26 * 3600 * 1000);
    const state = new FeatureService(repos, project()).getState("feat-state");
    expect(state.lock?.stale).toBe(true);
    expect(state.lock?.heldMs).toBeGreaterThan(24 * 3600 * 1000);
    const fresh = new FeatureService(repos, project()).getState("feat-state");
    expect(fresh.lock?.sessionId).toBe("S-1");
  });
});

describe("只读 CI 自检", () => {
  it.each(["file", "link"])("已登记的功能目录变成 %s 时，即使已暂存也不能绕过自检", kind => {
    const archive = new ArchiveService(project());
    const { dir } = archive.initFeature("api", "接口");
    rmSync(dir, { recursive: true });
    if (kind === "file") writeFileSync(dir, "非目录");
    else symlinkSync(root, dir, "dir");
    archive.gitAdd([dir]);
    for (const report of [new HandoffService(repos, project()).check(), HandoffService.checkCheckout(root)]) {
      expect(report.ok).toBe(false);
      expect(report.issues.some(i => i.check === "index-consistency" && i.message.includes("features/api/"))).toBe(true);
    }
  });

  it("不补缺失文件，不暂存本地修改，不创建配置", () => {
    const spec = join(root, project().specFile);
    const status = () => execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" });
    writeFileSync(spec, "changed");
    const before = status();
    expect(before).toMatch(/^AM /m);
    const report = HandoffService.checkCheckout(root);
    expect(report.issues.map(i => i.check)).toEqual(expect.arrayContaining(["index-exists", "git-staged"]));
    expect(status()).toBe(before);
    rmSync(spec);
    expect(HandoffService.checkCheckout(root).issues.some(i => i.check === "spec-exists")).toBe(true);
    expect(existsSync(spec)).toBe(false);
    expect(existsSync(join(root, ".twig.json"))).toBe(false);
  });

  it("无法验证托管档案时明确失败", () => {
    writeFileSync(join(root, ".twig.json"), JSON.stringify({ archiveLocation: "twig" }));
    expect(() => HandoffService.checkCheckout(root)).toThrow(/无法验证.*托管档案/);
  });
});
