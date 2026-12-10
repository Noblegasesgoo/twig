import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { FeatureService } from "../src/services/featureService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { SyncService } from "../src/services/syncService.js";

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-checklist-"));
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

function checklistPath(key: string) {
  return join(root, "doc/development/features", key, "验收清单.md");
}

function checklistText(key: string) {
  return readFileSync(checklistPath(key), "utf8");
}

/** 写功能契约并指定任务级别（模板占位符「S／M／L」不算数） */
function setTaskLevel(key: string, level: "S" | "M" | "L" | null) {
  const contract = join(root, "doc/development/features", key, "功能契约.md");
  writeFileSync(contract, level ? `# 契约\n\n- 任务级别：${level}，理由：测试\n` : "# 契约\n\n- 任务级别：S／M／L，理由：<依据>\n");
}

describe("update_checklist 写入穿透", () => {
  it("按序号勾选：文件为源更新 checkbox，刷新同步基线并暂存", () => {
    const svc = new FeatureService(repos, project());
    svc.updateChecklist("f1", { check: ["1"] });
    expect(checklistText("f1")).toMatch(/^- \[x\] 需求复述/m);
    // 其余项保持未勾
    expect(checklistText("f1")).toMatch(/^- \[ \] 实际改动/m);
    // 基线已刷新：不产生漂移
    expect(new SyncService(repos, project()).findDrift()).toEqual([]);
    // 文件已暂存
    const status = execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" });
    expect(status).not.toMatch(/^\?\?.*验收清单\.md/m);
  });

  it("按文本取消勾选：模糊匹配唯一条目", () => {
    const svc = new FeatureService(repos, project());
    svc.updateChecklist("f1", { check: ["权限、安全"] });
    expect(checklistText("f1")).toMatch(/^- \[x\] 权限、安全/m);
    const r = svc.updateChecklist("f1", { uncheck: ["权限、安全"] });
    expect(checklistText("f1")).toMatch(/^- \[ \] 权限、安全/m);
    expect(r.updated).toBe(1);
  });

  it("追加新验收项：以未勾状态追加到文件末尾", () => {
    const svc = new FeatureService(repos, project());
    const r = svc.updateChecklist("f1", { append: ["压测报告已归档", "  含前导空白的条目 "] });
    expect(r.appended).toBe(2);
    const text = checklistText("f1");
    expect(text.trim().endsWith("- [ ] 含前导空白的条目")).toBe(true);
    expect(text).toContain("- [ ] 压测报告已归档");
    // 追加项也可立即按文本勾选
    svc.updateChecklist("f1", { check: ["压测报告"] });
    expect(checklistText("f1")).toContain("- [x] 压测报告已归档");
  });

  it("文本匹配到多个候选：报错并列出候选与序号", () => {
    const svc = new FeatureService(repos, project());
    // 模板中含「测试」的条目 ≥2（测试/构建项、数据库真实执行项）
    let message = "";
    try {
      svc.updateChecklist("f1", { check: ["测试"] });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain("匹配到多个验收项");
    expect(message).toMatch(/5\.\s*测试、构建/);
  });

  it("无匹配与序号越界：明确报错", () => {
    const svc = new FeatureService(repos, project());
    expect(() => svc.updateChecklist("f1", { check: ["完全不存在的条目"] })).toThrow(/无匹配/);
    expect(() => svc.updateChecklist("f1", { check: ["99"] })).toThrow(/无第 99 项/);
  });

  it("清单文件缺失时自动按模板建档（幂等）", () => {
    const svc = new FeatureService(repos, project());
    svc.updateChecklist("brand-new", { check: ["1"] });
    const archive = new ArchiveService(project());
    expect(archive.sixFileStatus("brand-new")["验收清单.md"]).toBe(true);
    expect(checklistText("brand-new")).toMatch(/^- \[x\] 需求复述/m);
  });
});

describe("check_handoff 验收清单分级", () => {
  function checklistOpenIssues() {
    return new HandoffService(repos, project()).check().issues.filter((i) => i.check === "checklist-open");
  }

  it("M/L 级功能存在未勾验收项：warn，不阻断", () => {
    const svc = new FeatureService(repos, project());
    svc.updateChecklist("feat-m", { append: ["M 功能待办"] });
    setTaskLevel("feat-m", "M");
    const issues = checklistOpenIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0].level).toBe("warn");
    expect(issues[0].message).toContain("feat-m");
  });

  it("S 级维持现状：不告警", () => {
    const svc = new FeatureService(repos, project());
    svc.updateChecklist("feat-s", { check: [] });
    setTaskLevel("feat-s", "S");
    expect(checklistOpenIssues()).toHaveLength(0);
  });

  it("任务级别未知（占位符/缺契约）：不告警", () => {
    const svc = new FeatureService(repos, project());
    svc.updateChecklist("feat-unknown", { check: [] });
    // 模板占位符「S／M／L」不解析为具体级别
    expect(checklistOpenIssues()).toHaveLength(0);
    setTaskLevel("feat-unknown", null);
    expect(checklistOpenIssues()).toHaveLength(0);
  });

  it("M/L 级全部勾完：不告警", () => {
    const svc = new FeatureService(repos, project());
    svc.updateChecklist("feat-done", {});
    setTaskLevel("feat-done", "L");
    expect(checklistOpenIssues()).toHaveLength(1); // 模板 9 项未勾 → warn
    // 全部勾掉
    const items = new ArchiveService(project()).checklistItems("feat-done");
    for (const i of items) svc.updateChecklist("feat-done", { check: [String(i.index)] });
    expect(checklistOpenIssues()).toHaveLength(0);
  });
});
