import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { SyncService } from "../src/services/syncService.js";
import { backup, collectFiles } from "../src/services/backupService.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { FeatureService, lockHeldMs } from "../src/services/featureService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { SpecService, diffLines } from "../src/services/specService.js";

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-sync-"));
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
  it.each([["Guide.md", "guide.md"], ["Cafe\u0301.md", "Café.md"]])(
    "同步与备份按实际文件区分规范别名 %s 和 %s，优先配置拼写", (disk, configured) => {
      const p = repos.upsertProject("demo", root, "notes", "notes/" + configured);
      const spec = join(root, p.specFile);
      mkdirSync(join(root, "notes"));
      writeFileSync(join(root, "notes", disk), "原文");
      // 不依赖平台名称：在大小写或规范化敏感的卷上，创建两个独立文件。
      const alias = existsSync(spec);
      if (!alias) writeFileSync(spec, "独立规范", { flag: "wx" });
      const sync = new SyncService(repos, p);
      expect.soft(sync.scan().scanned).toBe(alias ? 1 : 2);
      expect.soft(repos.getFileHash(p.id, p.specFile)).toBeTruthy();
      expect.soft(Boolean(repos.getFileHash(p.id, "notes/" + disk))).toBe(!alias);
      expect.soft(collectFiles(p)).toEqual(alias ? [{ path: p.specFile, content: "原文" }] : [
        { path: "notes/" + disk, content: "原文" }, { path: p.specFile, content: "独立规范" },
      ]);
      writeFileSync(spec, "规范变更");
      expect.soft(sync.findDrift()).toEqual([p.specFile]);
      if (alias) expect(backup(root, undefined, repos).files).toBe(1);
      else expect(() => backup(root, undefined, repos)).toThrow("重复路径");
    },
  );

  it("独立规范的外部编辑可检测、同步，读取实际内容且不改写模板历史", () => {
    const p = repos.upsertProject("demo", root, "doc/development", "./guide.md");
    const spec = new SpecService(repos);
    spec.seedFor(p);
    const version = repos.latestSpec(p.id)!;
    const path = join(root, "guide.md");
    writeFileSync(path, version.content);
    const sync = new SyncService(repos, p);
    sync.scan();
    const local = version.content + "\n本地约定\n";
    writeFileSync(path, local);
    expect(sync.findDrift()).toEqual(["guide.md"]);
    expect(sync.scan()).toEqual({ scanned: 2, changed: 1, unchanged: 1 });
    expect(sync.findDrift()).toEqual([]);
    expect(spec.getSpec(p).content).toBe(local);
    expect(repos.latestSpec(p.id)).toEqual(version);
  });

  it("档案列表与同步跳过链接目录、链接文件及失效链接，不误建基线", () => {
    const p = project();
    const dir = join(root, p.archiveRoot);
    const elsewhere = join(root, "external");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "other.md"), "other");
    symlinkSync(elsewhere, join(dir, "linked"), "dir");
    symlinkSync(join(elsewhere, "other.md"), join(dir, "alias.md"));
    symlinkSync(join(root, "missing"), join(dir, "gone.md"));
    expect(new ArchiveService(p).listArchiveFiles()).toEqual([p.specFile]);
    const sync = new SyncService(repos, p);
    expect(sync.scan()).toEqual({ scanned: 1, changed: 1, unchanged: 0 });
    expect(sync.findDrift()).toEqual([]);
    expect(repos.getFileHash(p.id, join(p.archiveRoot, "alias.md"))).toBeUndefined();
  });

  it("写入穿透的文件不漂移；外部修改漂移；sync 后恢复基线", () => {
    const features = new FeatureService(repos, project());
    const { path } = features.appendSession("feat-a", "会话一", "内容", "2026-12-08T10:00:00+08:00", null);
    const sync = new SyncService(repos, project());
    expect(sync.findDrift()).toEqual([]); // 穿透写入即建基线

    writeFileSync(path, "被人工直接改写\n", { flag: "a" }); // 绕过 twig 的外部修改
    expect(sync.findDrift()).toEqual([expect.stringContaining("会话记录.md")]);

    const r = sync.scan();
    expect(r.changed).toBeGreaterThan(0);
    expect(sync.findDrift()).toEqual([]); // 重新建基线
  });

  it("check_handoff 对漂移报 warn 且不阻断", () => {
    const features = new FeatureService(repos, project());
    const { path } = features.appendSession("feat-b", "会话", "内容", "2026-12-08T10:00:00+08:00", null);
    writeFileSync(path, "外部修改\n", { flag: "a" });
    execFileSync("git", ["-C", root, "add", "--", path]); // 暂存修改，隔离漂移变量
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

  it("新锁 acquired_at 存 epoch 毫秒（时区无关），heldMs 以写入时刻起算", () => {
    const before = Date.now();
    repos.acquireLock(project().id, "feat-epoch", "S-1");
    const lock = repos.getLock(project().id, "feat-epoch")!;
    const epoch = Number(lock.acquiredAt);
    expect(lock.acquiredAt).toMatch(/^\d{13}$/); // epoch 毫秒字符串
    expect(epoch).toBeGreaterThanOrEqual(before);
    expect(epoch).toBeLessThanOrEqual(Date.now());
    // 换机跨时区场景：epoch 与读取机器时区无关，heldMs 无误差
    expect(lockHeldMs(lock.acquiredAt, epoch + 3600_000)).toBe(3600_000);
  });
});

describe("lockHeldMs 多格式兼容解析", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");

  it("新格式 epoch 毫秒：时区无关", () => {
    expect(lockHeldMs(String(now - 60_000), now)).toBe(60_000);
  });

  it("ISO 8601 UTC：时区无关", () => {
    expect(lockHeldMs("2026-12-10T11:59:00.000Z", now)).toBe(60_000);
  });

  it("旧格式 localtime 字符串：按读取机器本地时区解释（维持现状行为）", () => {
    // "2026-12-10 20:00:00" 按本机时区解析； Asia/Shanghai 下 = UTC 12:00
    const local = new Date("2026-12-10T20:00:00").getTime();
    expect(lockHeldMs("2026-12-10 20:00:00", local + 60_000)).toBe(60_000);
  });

  it("无法解析的字符串按刚获取处理（heldMs 0），未来时间不产生负值", () => {
    expect(lockHeldMs("not-a-date", now)).toBe(0);
    expect(lockHeldMs(String(now + 60_000), now)).toBe(0);
  });
});

describe("SpecService 版本 diff", () => {
  it("listVersions / diffVersions 对比首尾版本", () => {
    const p = project();
    const spec = new SpecService(repos);
    spec.seedFor(p);
    repos.saveSpec(p.id, "1.1.0", "# 规范\n\n新条款\n");
    expect(spec.listVersions(p).map((v) => v.version)).toEqual(["1.0.1-twig", "1.1.0"]);
    const diff = spec.diffVersions(p);
    expect(diff).toContain("--- 1.0.1-twig");
    expect(diff).toContain("+++ 1.1.0");
    expect(diff).toContain("+ 新条款");
  });

  it("diffLines 基础场景", () => {
    expect(diffLines(["a", "b"], ["a", "c"])).toBe("  a\n- b\n+ c\n");
  });
});
