import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { SyncService } from "../src/services/syncService.js";
import { FeatureService } from "../src/services/featureService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { SpecService, diffLines } from "../src/services/specService.js";

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devguard-sync-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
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

describe("SyncService 漂移检测", () => {
  it("写入穿透的文件不漂移；外部修改漂移；sync 后恢复基线", () => {
    const features = new FeatureService(repos, project());
    const { path } = features.appendSession("feat-a", "会话一", "内容", "2026-12-08T10:00:00+08:00", null);
    const sync = new SyncService(repos, project());
    expect(sync.findDrift()).toEqual([]); // 穿透写入即建基线

    writeFileSync(path, "被人工直接改写\n", { flag: "a" }); // 绕过 devguard 的外部修改
    expect(sync.findDrift()).toEqual([expect.stringContaining("会话记录.md")]);

    const r = sync.scan();
    expect(r.changed).toBeGreaterThan(0);
    expect(sync.findDrift()).toEqual([]); // 重新建基线
  });

  it("check_handoff 对漂移报 warn 且不阻断", () => {
    const features = new FeatureService(repos, project());
    const { path } = features.appendSession("feat-b", "会话", "内容", "2026-12-08T10:00:00+08:00", null);
    execFileSync("git", ["-C", root, "add", "-A"]); // 消除暂存 error，隔离漂移变量
    writeFileSync(path, "外部修改\n", { flag: "a" });
    const report = new HandoffService(repos, project()).check();
    expect(report.ok).toBe(true);
    expect(report.issues.filter((i) => i.check === "drift" && i.level === "warn").length).toBe(1);
  });

  it("从未建基线的文件不算漂移（首次接入零误报）", () => {
    const features = new FeatureService(repos, project());
    features.appendSession("feat-c", "会话", "内容", "2026-12-08T10:00:00+08:00", null);
    // 不建基线，直接 check：不应有 drift 告警
    const drift = new SyncService(repos, project()).findDrift();
    expect(drift).toEqual([]);
  });
});

describe("Session 并发锁", () => {
  it("同功能互斥、持有者重入幂等、仅持有者可释放、force 兜底", () => {
    const svc = new FeatureService(repos, project());
    expect(svc.acquireLock("feat-x", "S-1").acquired).toBe(true);
    const again = svc.acquireLock("feat-x", "S-2");
    expect(again.acquired).toBe(false);
    expect(again.holder).toBe("S-1");
    expect(svc.acquireLock("feat-x", "S-1").acquired).toBe(true); // 重入
    expect(svc.releaseLock("feat-x", "S-2")).toBe(false); // 非持有者
    expect(svc.releaseLock("feat-x", "S-1")).toBe(true);
    expect(svc.acquireLock("feat-x", "S-2").acquired).toBe(true);
    svc.forceReleaseLock("feat-x");
    expect(svc.getState("feat-x").lock).toBeNull();
  });

  it("锁状态在 get_feature_state 中可见", () => {
    const svc = new FeatureService(repos, project());
    svc.acquireLock("feat-y", "S-9");
    const state = svc.getState("feat-y");
    expect(state.lock?.sessionId).toBe("S-9");
  });
});

describe("SpecService 版本 diff", () => {
  it("listVersions / diffVersions 对比首尾版本", () => {
    const p = project();
    const spec = new SpecService(repos);
    spec.seedFor(p);
    repos.saveSpec(p.id, "1.1.0", "# 规范\n\n新条款\n");
    expect(spec.listVersions(p).map((v) => v.version)).toEqual(["1.0.0-generalized", "1.1.0"]);
    const diff = spec.diffVersions(p);
    expect(diff).toContain("--- 1.0.0-generalized");
    expect(diff).toContain("+++ 1.1.0");
    expect(diff).toContain("+ 新条款");
  });

  it("diffLines 基础场景", () => {
    expect(diffLines(["a", "b"], ["a", "c"])).toBe("  a\n- b\n+ c\n");
  });
});
