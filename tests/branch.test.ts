import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { BranchService, featureBranchName } from "../src/services/branchService.js";
import { Collaboration } from "../src/services/collaboration.js";
import { FeatureService } from "../src/services/featureService.js";
import { FEATURE_STATUSES, TASK_TYPES } from "../src/domain/types.js";

let root: string;
let repos: Repositories;
let initialBranch: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-branch-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["-C", root, "config", "user.email", "test@twig.local"]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "init"]);
  initialBranch = currentBranch();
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

function currentBranch(): string {
  return execFileSync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
}

/** 测试仓库的开发分支名（git init 默认 master/main 因环境而异） */
function devBranch(): string {
  return initialBranch;
}

describe("BranchService 新需求临时分支规则", () => {
  it("新需求：未指定源分支时默认以当前分支为源，拉 <源分支>-<key> 临时分支并加锁", () => {
    const svc = new BranchService(repos, project());
    const r = svc.startFeature("user-export", "新需求", "S-1", "用户导出");
    expect(r.queued).toBe(false);
    expect(r.branch).toBe(`${devBranch()}-user-export`);
    expect(r.base).toBe(devBranch());
    expect(r.message).toContain("未指定源分支");
    expect(currentBranch()).toBe(`${devBranch()}-user-export`);
    expect(svc.currentBranch()).toBe(`${devBranch()}-user-export`);
    const meta = repos.getFeature(project().id, "user-export")!;
    expect(meta.status).toBe("开发中");
    expect(meta.taskType).toBe("新需求");
    expect(meta.branch).toBe(`${devBranch()}-user-export`);
  });

  it("新需求：--base 指定源分支时从其拉分支，基于源分支最新提交", () => {
    // 源分支上有一个领先开发分支的提交
    execFileSync("git", ["-C", root, "checkout", "-q", "-b", "feature/财务工资报表开发"]);
    writeFileSync(join(root, "base-marker.txt"), "base\n");
    execFileSync("git", ["-C", root, "add", "base-marker.txt"]);
    execFileSync("git", ["-C", root, "commit", "-q", "-m", "base work"]);
    const baseHead = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);

    const svc = new BranchService(repos, project());
    const r = svc.startFeature("奖励配置", "新需求", "S-1", "奖励配置", [], "feature/财务工资报表开发");
    expect(r.queued).toBe(false);
    expect(r.branch).toBe(featureBranchName("feature/财务工资报表开发", "奖励配置"));
    expect(r.branch).toBe("feature/财务工资报表开发-奖励配置");
    expect(r.base).toBe("feature/财务工资报表开发");
    expect(r.message).not.toContain("未指定源分支");
    expect(currentBranch()).toBe("feature/财务工资报表开发-奖励配置");
    // 新分支基于源分支最新提交，而非当前所在分支
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(head).toBe(baseHead);
  });

  it("锁被其他 Session 持有：不建分支、不切分支、不写 db，报出持有者与指引", () => {
    const svc = new BranchService(repos, project());
    repos.acquireLock(project().id, "locked-feat", "S-other");
    const branchBefore = currentBranch();
    expect(() => svc.startFeature("locked-feat", "新需求", "S-me")).toThrow(/主处理锁被 S-other 持有/);
    expect(currentBranch()).toBe(branchBefore); // 工作区分支未变
    const branchList = execFileSync("git", ["-C", root, "branch", "--list", `${devBranch()}-locked-feat`], { encoding: "utf8" }).trim();
    expect(branchList).toBe(""); // 临时分支未创建
    expect(repos.getFeature(project().id, "locked-feat")).toBeUndefined(); // db 无登记
    expect(repos.getLock(project().id, "locked-feat")!.sessionId).toBe("S-other"); // 原持有者锁不受影响
  });

  it("取锁成功但拉分支失败：回滚释放主处理锁，不留残留", () => {
    // 预先手动创建同名分支，使 checkout -b 失败
    execFileSync("git", ["-C", root, "branch", featureBranchName(devBranch(), "clash")]);
    const svc = new BranchService(repos, project());
    expect(() => svc.startFeature("clash", "新需求", "S-1")).toThrow(/创建临时分支/);
    expect(repos.getLock(project().id, "clash")).toBeUndefined(); // 锁已回滚
    expect(repos.getFeature(project().id, "clash")).toBeUndefined();
    expect(currentBranch()).toBe(devBranch());
  });

  it("同一 Session 重复 start_feature：锁幂等可重入，失败重试不破坏既有锁", () => {
    const svc = new BranchService(repos, project());
    svc.startFeature("repeat", "新需求", "S-1");
    expect(repos.getLock(project().id, "repeat")!.sessionId).toBe("S-1");
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);
    // 同名分支已存在，checkout -b 会失败——既有锁（本 Session 持有）不得被回滚
    expect(() => svc.startFeature("repeat", "新需求", "S-1")).toThrow(/创建临时分支/);
    expect(repos.getLock(project().id, "repeat")!.sessionId).toBe("S-1");
  });

  it("源分支不存在：报错提示先与开发者确认，不拉分支、不改状态", () => {
    const svc = new BranchService(repos, project());
    expect(() => svc.startFeature("ghost", "新需求", "S-1", undefined, [], "no-such-branch")).toThrow(/源分支不存在/);
    expect(currentBranch()).toBe(devBranch());
    expect(repos.getFeature(project().id, "ghost")).toBeUndefined();
  });

  it("拼接后分支名不合法（key 含 ..）：报清晰错误", () => {
    const svc = new BranchService(repos, project());
    expect(() => svc.startFeature("bad..key", "新需求", "S-1")).toThrow(/不合法/);
    expect(currentBranch()).toBe(devBranch());
  });

  it("非新需求类型：复用当前分支，不新建分支", () => {
    const svc = new BranchService(repos, project());
    const before = currentBranch();
    const r = svc.startFeature("hotfix-x", "缺陷", "S-2");
    expect(r.branch).toBe(before);
    expect(r.base).toBeNull();
    expect(currentBranch()).toBe(before);
  });

  it("依赖未完成的其他需求：排队，不拉分支、不改分支", () => {
    const svc = new BranchService(repos, project());
    svc.startFeature("feat-a", "新需求", "S-1");
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]); // 模拟回到开发分支处理别的任务
    const r = svc.startFeature("feat-b", "新需求", "S-2", undefined, ["feat-a"]);
    expect(r.queued).toBe(true);
    expect(r.blockers).toEqual(["feat-a"]);
    expect(r.branch).toBeNull();
    expect(currentBranch()).toBe(devBranch()); // 没切分支
    expect(repos.getFeature(project().id, "feat-b")!.status).toBe("排队中");
  });

  it("依赖置「已完成」后重新 start_feature：解除排队并拉新临时分支", () => {
    const svc = new BranchService(repos, project());
    svc.startFeature("feat-a", "新需求", "S-1");
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);
    expect(svc.startFeature("feat-b", "新需求", "S-2", undefined, ["feat-a"]).queued).toBe(true);
    repos.upsertFeature(project().id, "feat-a", { status: "已完成" });
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);
    const r = svc.startFeature("feat-b", "新需求", "S-2", undefined, ["feat-a"]);
    expect(r.queued).toBe(false);
    expect(r.branch).toBe(`${devBranch()}-feat-b`);
    expect(currentBranch()).toBe(`${devBranch()}-feat-b`);
  });

  it("状态视图：branch/blockedBy/排队中对其他 Agent 可见（广播）", () => {
    const svc = new BranchService(repos, project());
    svc.startFeature("feat-a", "新需求", "S-1");
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);
    svc.startFeature("feat-b", "新需求", "S-2", undefined, ["feat-a"]);
    const state = new FeatureService(repos, project()).getState("feat-b");
    expect(state.status).toBe("排队中");
    expect(state.blockedBy).toEqual(["feat-a"]);
    const a = new FeatureService(repos, project()).getState("feat-a");
    expect(a.branch).toBe(`${devBranch()}-feat-a`);
    expect(a.lock?.sessionId).toBe("S-1");
  });

  it("上游重开时按直接依赖的实际排队状态阻止开工和新锁，已有锁可重入", () => {
    const p = project();
    const branch = new BranchService(repos, p);
    const features = new FeatureService(repos, p);
    const collab = new Collaboration(repos, p);
    features.updateStatus("a", "已完成");
    repos.upsertFeature(p.id, "b", { status: "已完成", dependsOn: ["a"] });
    branch.startFeature("c", "延续", "owner", undefined, ["b"]);
    const old = collab.overview().features.find(f => f.key === "c")!;
    const lock = repos.getLock(p.id, "c");
    features.updateStatus("a", "开发中");
    expect(features.getState("b").status).toBe("排队中");
    expect(features.getState("c")).toMatchObject({ status: "排队中", blockedBy: ["b"] });
    expect(collab.overview().features.find(f => f.key === "c")?.blockedBy).toEqual(["b"]);
    expect(() => collab.release("c", "owner", old.revision)).toThrow(/变化/);
    expect(features.acquireLock("c", "owner").acquired).toBe(true);
    expect(repos.getLock(p.id, "c")).toEqual(lock);
    features.releaseLock("c", "owner");
    expect(() => features.acquireLock("c", "new")).toThrow(/重新开工/);
    const before = currentBranch();
    expect(branch.startFeature("c", "新需求", "new")).toMatchObject({ queued: true, blockers: ["b"] });
    expect(currentBranch()).toBe(before);
    expect(repos.getLock(p.id, "c")).toBeUndefined();
    features.updateStatus("a", "已完成");
    expect(features.getState("c")).toMatchObject({ status: "排队中", blockedBy: [] });
    expect(() => features.acquireLock("c", "new")).toThrow(/重新开工/);
    expect(branch.startFeature("c", "延续", "new").queued).toBe(false);
    expect(features.getState("c")).toMatchObject({ status: "开发中", dependsOn: ["b"] });
  });

  it("已完成的依赖环可终止遍历，环外未登记依赖照常阻塞，自依赖仍忽略", () => {
    const p = project();
    const branch = new BranchService(repos, p);
    repos.upsertFeature(p.id, "a", { status: "已完成", dependsOn: ["b", "missing"] });
    repos.upsertFeature(p.id, "b", { status: "已完成", dependsOn: ["a"] });
    const result = branch.startFeature("c", "延续", "owner", undefined, ["a", "b", "c"]);
    expect(result.blockers).toEqual(["a", "b"]);
    expect(branch.blockedBy("c")).toEqual(["a", "b"]);
    repos.upsertFeature(p.id, "missing", { status: "已完成" });
    expect(branch.blockedBy("c")).toEqual([]);
    expect(branch.startFeature("c", "延续", "owner").queued).toBe(false);
  });

  it("startFeature 全程不产生 commit（提交权归开发者）", () => {
    const headBefore = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    new BranchService(repos, project()).startFeature("feat-c", "新需求", "S-3");
    const headAfter = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    expect(headAfter).toBe(headBefore);
  });
});

describe("枚举校验（review 中-4/中-5）", () => {
  it("非法 taskType（错字）：报错列出合法值，不建分支、不切分支、不写 db", () => {
    const svc = new BranchService(repos, project());
    const before = currentBranch();
    expect(() => svc.startFeature("typo-feat", "新需", "S-1")).toThrow(/非法任务类型：「新需」；合法值：/);
    expect(() => svc.startFeature("typo-feat", "新需", "S-1")).toThrow(/新需求\/延续\/变更\/缺陷\/重构\/验证续作/);
    expect(currentBranch()).toBe(before);
    expect(repos.getFeature(project().id, "typo-feat")).toBeUndefined(); // 未登记，不可能落"复用当前分支"
    expect(repos.getLock(project().id, "typo-feat")).toBeUndefined();
  });

  it("合法 taskType 全部通过：「新需求」拉临时分支，其余复用当前分支并如实登记", () => {
    const svc = new BranchService(repos, project());
    for (const [i, t] of TASK_TYPES.entries()) {
      if (t === "新需求") {
        const r = svc.startFeature(`loop-${i}`, t, "S-1");
        expect(r.branch).toBe(`${devBranch()}-loop-${i}`);
        execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);
      } else {
        const before = currentBranch();
        const r = svc.startFeature(`loop-${i}`, t, "S-1");
        expect(r.branch).toBe(before);
        expect(currentBranch()).toBe(before); // 复用，不拉分支
      }
      expect(repos.getFeature(project().id, `loop-${i}`)!.taskType).toBe(t);
    }
  });

  it("taskType 首尾空白：宽容剔除后按合法值走新需求分支规则", () => {
    const svc = new BranchService(repos, project());
    const r = svc.startFeature("spaced", " 新需求 ", "S-1");
    expect(r.branch).toBe(`${devBranch()}-spaced`);
    expect(repos.getFeature(project().id, "spaced")!.taskType).toBe("新需求"); // 落库为剔除空白后的精确值
  });

  it("updateStatus 非法状态（漏「已」字）：报错且不写库", () => {
    const features = new FeatureService(repos, project());
    expect(() => features.updateStatus("st-feat", "完成")).toThrow(/非法状态值：「完成」；合法值：/);
    expect(() => features.updateStatus("st-feat", "完成")).toThrow(/待澄清\/待确认\/排队中\/开发中\/验证中\/阻塞\/已完成/);
    expect(repos.getFeature(project().id, "st-feat")).toBeUndefined();
  });

  it("updateStatus 合法值全部通过（含「排队中」），「已完成 」空白被剔除后落库", () => {
    const features = new FeatureService(repos, project());
    for (const s of FEATURE_STATUSES) {
      const f = features.updateStatus("st-feat", s);
      expect(f.status).toBe(s);
    }
    expect(repos.getFeature(project().id, "st-feat")!.status).toBe("已完成");
    const f = features.updateStatus("st-feat", " 已完成 ");
    expect(f.status).toBe("已完成"); // 带空格不再落库成死状态
  });

  it("依赖置「已完成 」（带空格笔误）：落库为精确值，依赖者重新 start_feature 立即解除排队", () => {
    const svc = new BranchService(repos, project());
    svc.startFeature("dep-feat", "新需求", "S-1");
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);
    expect(svc.startFeature("waiter", "新需求", "S-2", undefined, ["dep-feat"]).queued).toBe(true);
    new FeatureService(repos, project()).updateStatus("dep-feat", " 已完成 ");
    expect(repos.getFeature(project().id, "dep-feat")!.status).toBe("已完成");
    execFileSync("git", ["-C", root, "checkout", "-q", devBranch()]);
    const r = svc.startFeature("waiter", "新需求", "S-2", undefined, ["dep-feat"]);
    expect(r.queued).toBe(false);
    expect(r.branch).toBe(`${devBranch()}-waiter`);
  });
});
