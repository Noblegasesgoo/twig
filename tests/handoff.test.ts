import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
let repos: Repositories;
let projectId: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devguard-test-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  repos = new Repositories(openMemoryDb());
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
