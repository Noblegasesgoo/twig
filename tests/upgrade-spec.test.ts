import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  SPEC_UPGRADE_FEATURE_KEY,
  SpecService,
  loadTemplate,
  nextSpecVersion,
  stampSpecVersion,
  summarizeSpecDiff,
} from "../src/services/specService.js";
import { SyncService } from "../src/services/syncService.js";

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-upgrade-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
  mkdirSync(join(root, "doc/development"), { recursive: true });
  writeFileSync(specFile(), "# spec\n");
  execFileSync("git", ["-C", root, "add", "-f", "--", "doc/development/通用开发工作流规范.md"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function specFile(): string {
  return join(root, "doc/development/通用开发工作流规范.md");
}

function decisionFile(): string {
  return join(root, "doc/development/features", SPEC_UPGRADE_FEATURE_KEY, "决策记录.md");
}

function project() {
  return repos.getProjectByRoot(root)!;
}

/** 模拟模板更新：在真实模板「## 1. 总则」后加一条新条目（模板先行）。 */
function updatedTemplate(): string {
  return loadTemplate("spec/通用开发工作流规范.md").replace(
    "## 1. 总则",
    "## 1. 总则\n\n- 模板新增条目（upgrade_spec 测试）",
  );
}

describe("upgrade_spec 单项目升级", () => {
  it("版本递增 + 物化 + 决策记录三件套：文件与库双断言", () => {
    const p = project();
    const r = new SpecService(repos).upgrade(p, { template: updatedTemplate() });

    // 库断言：spec_versions 递增、决策记录落库
    expect(r.upgraded).toBe(true);
    expect(r.status).toBe("已升级");
    expect(r.fromVersion).toBe("1.0.1-twig");
    expect(r.version).toBe("1.0.2");
    expect(repos.listSpecVersions(p.id).map((v) => v.version)).toEqual(["1.0.1-twig", "1.0.2"]);
    expect(repos.latestSpec(p.id)!.content).toContain("模板新增条目");
    const decisions = repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].title).toBe("规范升级至 v1.0.2");
    expect(decisions[0].body).toContain("变更摘要");
    expect(decisions[0].body).toContain("模板新增条目"); // diff 摘要进决策正文
    expect(decisions[0].body).toContain("1.0.1-twig → v1.0.2");

    // 文件断言：规范物化（版本行同步更新）+ 决策记录穿透
    const onDisk = readFileSync(specFile(), "utf8");
    expect(onDisk).toContain("模板新增条目");
    expect(onDisk).toContain("规范版本：1.0.2");
    const onDiskDecision = readFileSync(decisionFile(), "utf8");
    expect(onDiskDecision).toContain("## D-1：规范升级至 v1.0.2");
    expect(onDiskDecision).toContain("模板新增条目");

    // 写入穿透即建同步基线，不产生漂移；档案全部进入暂存区
    expect(new SyncService(repos, p).findDrift()).toEqual([]);
    const status = execFileSync("git", ["-C", root, "status", "--porcelain"], { encoding: "utf8" });
    expect(status).not.toMatch(/\?\?/);
  });

  it("幂等：模板与现行版本一致时不产生任何写入，明确返回「已是最新」", () => {
    const p = project();
    const spec = new SpecService(repos);
    const first = spec.upgrade(p, { template: updatedTemplate() });
    expect(first.upgraded).toBe(true);
    const specContent = readFileSync(specFile(), "utf8");
    const decisionContent = readFileSync(decisionFile(), "utf8");

    const again = spec.upgrade(p, { template: updatedTemplate() });
    expect(again.upgraded).toBe(false);
    expect(again.status).toBe("已是最新");
    expect(again.version).toBe("1.0.2");
    // 库无新增
    expect(repos.listSpecVersions(p.id)).toHaveLength(2);
    expect(repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY)).toHaveLength(1);
    // 文件无变动
    expect(readFileSync(specFile(), "utf8")).toBe(specContent);
    expect(readFileSync(decisionFile(), "utf8")).toBe(decisionContent);
  });

  it("从未升级过的项目（模板未变）直接判定已是最新，零写入", () => {
    const p = project();
    const r = new SpecService(repos).upgrade(p);
    expect(r.upgraded).toBe(false);
    expect(r.status).toBe("已是最新");
    expect(repos.listSpecVersions(p.id)).toHaveLength(1); // 仅播种的一版
    expect(repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY)).toHaveLength(0);
  });

  it("--to 显式版本号优先于自动递增；不可解析的当前版本必须显式指定", () => {
    const p = project();
    const spec = new SpecService(repos);
    const r = spec.upgrade(p, { template: updatedTemplate(), to: "2.0.0" });
    expect(r.version).toBe("2.0.0");
    expect(readFileSync(specFile(), "utf8")).toContain("规范版本：2.0.0");
    expect(repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY)[0].title).toBe("规范升级至 v2.0.0");

    repos.saveSpec(p.id, "custom-tag", "Arbitrary\n");
    expect(() => spec.upgrade(p, { template: updatedTemplate() })).toThrow(/无法从当前版本/);
  });
});

describe("upgrade_spec 批量（--all）", () => {
  it("逐项目独立成败互不影响，汇总报告每个项目结果", () => {
    const spec = new SpecService(repos);
    repos.saveSpec(project().id, "1.0.0", "# old\n"); // demo：预置与当前模板不同的旧版本 → 升级
    // fresh：无任何规范版本（批量中首次播种 → 与模板一致 → 已是最新）
    const rootFresh = realpathSync(mkdtempSync(join(tmpdir(), "twig-fresh-")));
    repos.upsertProject("fresh", rootFresh, "doc/development", "doc/development/spec.md");
    // broken：specFile 是已存在目录，物化时 writeFileSync 抛 EISDIR
    const rootBroken = realpathSync(mkdtempSync(join(tmpdir(), "twig-broken-")));
    repos.upsertProject("broken", rootBroken, "doc/development", "doc/development/spec.md");
    mkdirSync(join(rootBroken, "doc/development/spec.md"), { recursive: true });
    repos.saveSpec(repos.getProjectByRoot(rootBroken)!.id, "1.0.0", "# old\n");

    const results = spec.upgradeAll();
    expect(results).toHaveLength(3);
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));

    expect(byName.demo.ok).toBe(true);
    expect(byName.demo.result!.upgraded).toBe(true);
    expect(byName.demo.result!.fromVersion).toBe("1.0.0");
    expect(byName.demo.result!.version).toBe("1.0.1");
    // demo 的写入不受 broken 失败影响
    expect(readFileSync(specFile(), "utf8")).toContain("通用开发工作流规范");

    expect(byName.fresh.ok).toBe(true);
    expect(byName.fresh.result!.upgraded).toBe(false);
    expect(byName.fresh.result!.status).toBe("已是最新");

    expect(byName.broken.ok).toBe(false);
    expect(byName.broken.error).toBeTruthy();
    expect(byName.broken.result).toBeUndefined();

    rmSync(rootFresh, { recursive: true, force: true });
    rmSync(rootBroken, { recursive: true, force: true });
  });
});

describe("upgrade_spec 版本号与摘要辅助", () => {
  it("nextSpecVersion：默认修订号 +1，显式 to 优先，不可解析时报错", () => {
    expect(nextSpecVersion("1.0.1-twig")).toBe("1.0.2");
    expect(nextSpecVersion("2.3.9")).toBe("2.3.10");
    expect(nextSpecVersion("1.0.1", "2.0.0")).toBe("2.0.0");
    expect(nextSpecVersion("1.0.1", "  ")).toBe("1.0.2");
    expect(() => nextSpecVersion("custom")).toThrow(/无法从当前版本/);
  });

  it("stampSpecVersion：替换版本行 token，无版本行时原样返回", () => {
    expect(stampSpecVersion("> 规范版本：1.0.1-twig（由 twig 生成）", "1.0.2")).toBe("> 规范版本：1.0.2（由 twig 生成）");
    expect(stampSpecVersion("# 无版本行\n", "9.9.9")).toBe("# 无版本行\n");
  });

  it("summarizeSpecDiff：按章节聚合变更并计数，不堆砌全文 diff", () => {
    const from = "# T\n\n## A\n\nkeep\n- old\n\n## B\n\nunchanged\n";
    const to = "# T\n\n## A\n\nkeep\n- new\n\n## B\n\nunchanged\n";
    const s = summarizeSpecDiff(from, to);
    expect(s).toContain("1 个章节变更：新增 1 行、删除 1 行");
    expect(s).toContain("## A（+1/-1）");
    expect(s).not.toContain("## B（");
    expect(s).toContain("+ - new");
    expect(s).toContain("- - old");
  });

  it("summarizeSpecDiff：单章节超过 8 条截断并指引 diff-spec", () => {
    const from = "# T\n\n## A\n\n";
    const to = `# T\n\n## A\n\n${Array.from({ length: 12 }, (_, i) => `+ 条目${i}`).join("\n")}\n`;
    const s = summarizeSpecDiff(from, to);
    expect(s).toContain("其余 4 行执行 twig diff-spec 查看");
  });
});
