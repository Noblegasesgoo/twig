import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchiveService } from "../src/services/archiveService.js";
import { BranchService } from "../src/services/branchService.js";
import { FeatureService } from "../src/services/featureService.js";
import { SyncService } from "../src/services/syncService.js";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";

let root: string;
let repos: Repositories;
let archive: ArchiveService;
let features: FeatureService;
let branches: BranchService;
let progress: string;
const key = "报价";
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-status-"));
  git("init", "-qb", "main");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
  repos = new Repositories(openMemoryDb());
  const project = repos.upsertProject("shop", root, "notes", "notes/spec.md");
  archive = new ArchiveService(project);
  progress = join(archive.featureDir(key), "当前进度.md");
  features = new FeatureService(repos, project);
  branches = new BranchService(repos, project);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it("开工、更新清单、改状态后仅凭 Git 快照重建状态和标题，不继承会话或锁", () => {
  branches.startFeature(key, "新需求", "S1", "计算价格", [], "main");
  expect(archive.indexStatus(key)).toBe("开发中");
  expect(archive.progressStatus(key)).toBe("开发中");
  features.updateChecklist(key, { append: ["验算折扣"] });
  features.updateStatus(key, "验证中", "S2");
  expect(readFileSync(progress, "utf8")).toContain("当前主处理 Session：S2");
  expect(readFileSync(archive.indexFile, "utf8")).toContain("| 验证中 | S2 |");
  expect(git("diff", "--name-only")).toBe("");
  expect(new SyncService(repos, repos.getProjectByRoot(root)!).findDrift()).toEqual([]);

  const target = join(root, "copy");
  mkdirSync(target);
  git("checkout-index", "-a", "--prefix=" + target + "/");
  const fresh = new Repositories(openMemoryDb());
  const project = fresh.upsertProject("copy", target, "notes", "notes/spec.md");
  const other = new FeatureService(fresh, project);
  expect(other.rebuildFromArchive().restored).toEqual([{ key, title: "计算价格", status: "验证中" }]);
  expect(other.getState(key)).toMatchObject({ mainSession: "", branch: "", lock: null });
  expect(new ArchiveService(project).progressStatus(key)).toBe("验证中");
});

it("保留手写内容、换行、关联行和暂存区，不将已有漂移静默纳入基线", () => {
  features.updateStatus(key, "开发中", "S1");
  const related = "| other | features/other/ | 已完成 | 无 | 昨天 | features/报价/ | 留下 |";
  const body = "\r\n## 旧记录\r\n- 当前状态：待确认\r\n价格待核对\r\n";
  writeFileSync(progress, "# 价格\r\n- 当前状态：开发中" + body);
  writeFileSync(archive.indexFile, related + "\r\n" + readFileSync(archive.indexFile, "utf8").replaceAll("\n", "\r\n"));
  const staged = git("write-tree");
  features.updateStatus(key, "验证中");
  expect(git("write-tree")).toBe(staged);
  expect(readFileSync(progress, "utf8")).toBe("# 价格\r\n- 当前状态：验证中" + body);
  expect(readFileSync(archive.indexFile, "utf8")).toContain(related + "\r\n");
  expect(archive.indexStatus(key)).toBe("验证中");
  expect(new SyncService(repos, repos.getProjectByRoot(root)!).findDrift()).toHaveLength(2);
});

it("第二份基线写失败时，登记状态、两份档案和暂存区均保留原值", () => {
  features.updateStatus(key, "开发中");
  const staged = git("write-tree");
  const write = repos.upsertFileHash.bind(repos);
  vi.spyOn(repos, "upsertFileHash").mockImplementation((id, path, hash) => {
    if (path.endsWith("开发索引.md")) throw new Error("模拟基线写入失败");
    write(id, path, hash);
  });
  expect(() => features.updateStatus(key, "验证中")).toThrow("模拟基线写入失败");
  expect(features.getState(key).status).toBe("开发中");
  expect(git("diff", "--name-only")).toBe("");
  expect(git("write-tree")).toBe(staged);
  expect(new SyncService(repos, repos.getProjectByRoot(root)!).findDrift()).toEqual([]);
});

it("旧库首次补档沿用已登记的状态、会话和标题，后续改清单不会覆盖手工进度", () => {
  const project = repos.getProjectByRoot(root)!;
  repos.upsertFeature(project.id, key, { status: "开发中", mainSession: "A", title: "折扣" });
  features.updateChecklist(key, { append: ["计价"] });
  expect(archive.indexRow(key)).toEqual({ title: "折扣", status: "开发中" });
  expect(readFileSync(progress, "utf8")).toContain("当前主处理 Session：A");
  writeFileSync(progress, "- 当前状态：待确认\n");
  features.updateChecklist(key, { append: ["优惠券"] });
  expect(archive.progressStatus(key)).toBe("待确认");
});

it("排队不在其他功能的工作分支上新建档案，就绪后再登记", () => {
  expect(branches.startFeature(key, "缺陷", "A", "折扣", ["税率"]).queued).toBe(true);
  expect(git("status", "--porcelain")).toBe("");
  features.updateStatus("税率", "已完成");
  expect(branches.startFeature(key, "缺陷", "A").queued).toBe(false);
  expect(archive.progressStatus(key)).toBe("开发中");
  expect(archive.indexRow(key)).toEqual({ title: "折扣", status: "开发中" });
});
