import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { FeatureService } from "../src/services/featureService.js";
import { BranchService } from "../src/services/branchService.js";

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-key-"));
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

/** 穿越/非法 key 全集：相对与绝对穿越、点段、分隔符（两种）、空白、控制字符 */
const BAD_KEYS = ["../escape", "..", ".", "/tmp/twig-escape", "a/b", "a\\b", "", "a b", "逃逸..key", "a\x01b"];

describe("功能 key 路径穿越防护（review M1）", () => {
  it("initFeature 拒绝非法 key，且不在 features/ 外创建任何目录或文件", () => {
    const archive = new ArchiveService(project());
    for (const key of BAD_KEYS) {
      expect(() => archive.initFeature(key, "t"), `应拒绝 ${JSON.stringify(key)}`).toThrow(/功能 key 不合法/);
    }
    // 全部拒绝：features/ 及其上级目录都不得产生穿越产物
    expect(existsSync(join(root, "escape"))).toBe(false);
    expect(existsSync(join(root, "doc/development/escape"))).toBe(false);
    expect(existsSync(join(root, "doc/development/features"))).toBe(false);
  });

  it("updateChecklist 拒绝穿越 key（实证场景 update-checklist --key ../escape）", () => {
    const svc = new FeatureService(repos, project());
    expect(() => svc.updateChecklist("../escape", { append: ["越界条目"] })).toThrow(/功能 key 不合法/);
    expect(existsSync(join(root, "doc/development/escape/验收清单.md"))).toBe(false);
    expect(existsSync(join(root, "doc/development/features"))).toBe(false);
  });

  it("appendSession / appendDecision 拒绝穿越 key，无文件无 db 记录", () => {
    const svc = new FeatureService(repos, project());
    expect(() => svc.appendSession("../../escape", "会话", "内容", "2026-12-10T10:00:00+08:00", null)).toThrow(/功能 key 不合法/);
    expect(() => svc.appendDecision("../escape", "决策", "正文")).toThrow(/功能 key 不合法/);
    expect(existsSync(join(root, "doc/development/features"))).toBe(false);
    expect(repos.listFeatures(project().id)).toHaveLength(0);
    expect(repos.listDecisions(project().id, "../escape")).toHaveLength(0);
  });

  it("startFeature 全任务类型统一拒绝穿越 key（缺陷等复用当前分支类型原本不经 check-ref-format）", () => {
    const svc = new BranchService(repos, project());
    for (const taskType of ["新需求", "缺陷", "延续", "变更", "重构", "验证续作"]) {
      expect(() => svc.startFeature("../escape", taskType, "S-1"), taskType).toThrow(/功能 key 不合法/);
    }
    expect(existsSync(join(root, "doc/development/features"))).toBe(false);
    expect(repos.listFeatures(project().id)).toHaveLength(0);
    expect(repos.listLocks(project().id)).toHaveLength(0);
  });

  it("startFeature 合法 key 行为不变：bad..key 仍被 git ref 规范拒绝并提示", () => {
    const svc = new BranchService(repos, project());
    expect(() => svc.startFeature("bad..key", "新需求", "S-1")).toThrow(/不合法/);
  });

  it("合法 key 全通过：中文、连字符、下划线、数字及组合（官方中文场景不误杀）", () => {
    const svc = new FeatureService(repos, project());
    for (const key of ["奖励配置", "feat-x", "loop_1", "功能A-1_b", "S-1", "MVP2"]) {
      expect(() => svc.updateChecklist(key, { append: [`${key} 条目`] }), key).not.toThrow();
    }
    const dirs = readdirSync(join(root, "doc/development/features")).sort();
    expect(dirs).toEqual(["S-1", "MVP2", "feat-x", "loop_1", "奖励配置", "功能A-1_b"].sort());
  });
});
