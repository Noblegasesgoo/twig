import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
import { FeatureService } from "../src/services/featureService.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { SyncService } from "../src/services/syncService.js";

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-upgrade-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
  mkdirSync(join(root, "doc/development"), { recursive: true });
  // 与 init 落地行为一致：播种库内首版并物化到磁盘（磁盘 == 库内当前版本 = 无本地修改基线）
  const p = repos.getProjectByRoot(root)!;
  new SpecService(repos).seedFor(p);
  writeFileSync(specFile(), repos.latestSpec(p.id)!.content);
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

describe("upgrade_spec 三方合并（本地增量保留 / 模板修正落入 / 死文件不复活 / 冲突标记）", () => {
  const TARGET_LINE = "先理解项目，再设计方案，最后修改代码；";

  /** 模拟模板第二版更新：在真实模板「## 2. 三层规则模型」后加一条新条目（模板先行）。 */
  function updatedTemplateV2(): string {
    return updatedTemplate().replace("## 2. 三层规则模型", "## 2. 三层规则模型\n\n- 模板第二版新增条目（upgrade_spec 测试）");
  }

  it("旧内容被新版修正更新：模板改写的行落入物化文件，旧行消失，无冲突零标记", () => {
    const p = project();
    const fixed = loadTemplate("spec/通用开发工作流规范.md").replace(TARGET_LINE, "模板修正：先理解、再方案、后修改；");
    const r = new SpecService(repos).upgrade(p, { template: fixed });
    expect(r.upgraded).toBe(true);
    expect(r.conflictCount).toBe(0);
    const onDisk = readFileSync(specFile(), "utf8");
    expect(onDisk).toContain("模板修正：先理解、再方案、后修改；");
    expect(onDisk).not.toContain(TARGET_LINE);
    expect(onDisk).not.toContain("<<<<<<<");
    // 写入穿透：库内新版本与文件逐字一致
    expect(repos.latestSpec(p.id)!.content).toBe(onDisk);
  });

  it("人工增量保留：本地增补与模板新增互不冲突时同时落入（文件 + 库双断言）", () => {
    const p = project();
    writeFileSync(specFile(), `${readFileSync(specFile(), "utf8")}\n本地增补一行（未并回模板）\n`);
    const r = new SpecService(repos).upgrade(p, { template: updatedTemplate() });
    expect(r.upgraded).toBe(true);
    expect(r.conflictCount).toBe(0);
    const onDisk = readFileSync(specFile(), "utf8");
    expect(onDisk).toContain("本地增补一行");
    expect(onDisk).toContain("模板新增条目");
    expect(onDisk).not.toContain("<<<<<<<");
    expect(repos.latestSpec(p.id)!.content).toBe(onDisk);
  });

  it("冲突标记：本地与模板改写同一行时写入 <<<<<<< / >>>>>>> 双侧内容，库与决策记录留痕，不静默取舍", () => {
    const p = project();
    writeFileSync(specFile(), readFileSync(specFile(), "utf8").replace(TARGET_LINE, "本地改写的工作原则；"));
    const tpl = loadTemplate("spec/通用开发工作流规范.md").replace(TARGET_LINE, "模板改写的工作原则；");
    const r = new SpecService(repos).upgrade(p, { template: tpl });
    expect(r.upgraded).toBe(true);
    expect(r.conflictCount).toBe(1);
    const onDisk = readFileSync(specFile(), "utf8");
    expect(onDisk).toContain("<<<<<<< 本地修改（基于 v1.0.1-twig）");
    expect(onDisk).toContain("本地改写的工作原则；");
    expect(onDisk).toContain("=======");
    expect(onDisk).toContain("模板改写的工作原则；");
    expect(onDisk).toContain(">>>>>>> twig 模板 v1.0.2");
    // 写入穿透：库内与文件逐字一致（含冲突标记本身）
    expect(repos.latestSpec(p.id)!.content).toBe(onDisk);
    // 决策记录留痕（库 + 文件双断言）
    expect(repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY)[0].body).toContain("1 处冲突");
    expect(readFileSync(decisionFile(), "utf8")).toContain("<<<<<<<");
  });

  it("死文件不复活：曾被物化（有同步基线）后删除的规范文件，升级仅库内版本递增、不重建文件；--force 显式恢复", () => {
    const p = project();
    const spec = new SpecService(repos);
    spec.upgrade(p, { template: updatedTemplate() }); // v1.0.2 物化并建同步基线
    rmSync(specFile());
    // 模板再更新：死文件不得复活
    const r = spec.upgrade(p, { template: updatedTemplateV2() });
    expect(r.upgraded).toBe(true);
    expect(r.deadFileSkipped).toBe(true);
    expect(existsSync(specFile())).toBe(false);
    expect(repos.latestSpec(p.id)!.version).toBe("1.0.3");
    expect(repos.latestSpec(p.id)!.content).toContain("模板第二版新增条目");
    expect(readFileSync(decisionFile(), "utf8")).toContain("死文件不复活");
    // 模板未变时重复升级仍零写入（不借机构建文件）
    const again = spec.upgrade(p, { template: updatedTemplateV2() });
    expect(again.upgraded).toBe(false);
    expect(existsSync(specFile())).toBe(false);
    // --force 显式恢复文件
    const tpl3 = updatedTemplateV2().replace("## 3. 入口与工具", "## 3. 入口与工具\n\n- 模板第三版新增条目");
    const revived = spec.upgrade(p, { template: tpl3, force: true });
    expect(revived.upgraded).toBe(true);
    expect(revived.deadFileSkipped).toBeFalsy();
    expect(existsSync(specFile())).toBe(true);
    expect(readFileSync(specFile(), "utf8")).toContain("模板第三版新增条目");
  });

  it("从未物化过的缺失文件（无同步基线）不视为死文件，正常重建", () => {
    const p = project();
    rmSync(specFile()); // 测试 beforeEach 未建同步基线 → 等价「从未物化」
    const r = new SpecService(repos).upgrade(p, { template: updatedTemplate() });
    expect(r.upgraded).toBe(true);
    expect(r.deadFileSkipped).toBeFalsy();
    expect(existsSync(specFile())).toBe(true);
    expect(readFileSync(specFile(), "utf8")).toContain("模板新增条目");
  });
});

describe("upgrade_spec 加固（M3 目录不存在 / M4 本地修改守卫 / L2 版本守卫）", () => {
  it("M3：项目目录已删除时升级报错「目录不存在」且不复活目录树（零写入）", () => {
    const p = project();
    rmSync(root, { recursive: true, force: true });
    expect(() => new SpecService(repos).upgrade(p, { template: updatedTemplate() })).toThrow(/目录不存在/);
    expect(existsSync(root)).toBe(false); // 不重建目录
    expect(repos.listSpecVersions(p.id)).toHaveLength(1); // 库无新版本
    expect(repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY)).toHaveLength(0);
  });

  it("M3：--all 批量对目录不存在的项目单独标注「目录不存在」，不影响其他项目", () => {
    const p = project();
    rmSync(root, { recursive: true, force: true });
    const results = new SpecService(repos).upgradeAll({ template: updatedTemplate() });
    const demo = results.find((r) => r.name === "demo")!;
    expect(demo.ok).toBe(false);
    expect(demo.error).toMatch(/目录不存在/);
    expect(existsSync(root)).toBe(false);
    expect(repos.listSpecVersions(p.id)).toHaveLength(1);
  });

  it("M4 演进：磁盘规范文件与库内当前版本不一致（本地有修改）时不再拒绝，而是三方合并（行为见三方合并用例组）", () => {
    const p = project();
    writeFileSync(specFile(), `${readFileSync(specFile(), "utf8")}\n本地增补一行（未并回模板）\n`);
    const r = new SpecService(repos).upgrade(p, { template: updatedTemplate() });
    expect(r.upgraded).toBe(true);
    expect(r.conflictCount).toBe(0);
    expect(readFileSync(specFile(), "utf8")).toContain("本地增补一行");
    expect(readFileSync(specFile(), "utf8")).toContain("模板新增条目");
  });

  it("M4：--force 覆盖本地修改，并在决策记录正文注明覆盖了本地修改", () => {
    const p = project();
    writeFileSync(specFile(), `${readFileSync(specFile(), "utf8")}\n本地增补一行（未并回模板）\n`);
    const r = new SpecService(repos).upgrade(p, { template: updatedTemplate(), force: true });
    expect(r.upgraded).toBe(true);
    expect(r.localEditsOverridden).toBe(true);
    // 文件被模板版本覆盖
    const onDisk = readFileSync(specFile(), "utf8");
    expect(onDisk).toContain("模板新增条目");
    expect(onDisk).not.toContain("本地增补一行");
    // 决策记录正文留痕（库 + 文件双断言）
    const decisions = repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY);
    expect(decisions[0].body).toContain("--force 覆盖了对规范文件的本地修改");
    expect(readFileSync(decisionFile(), "utf8")).toContain("--force 覆盖了对规范文件的本地修改");
  });

  it("L2：--to 降级/平级/不可解析均报错且零写入；saveSpec 拒绝覆盖历史版本", () => {
    const p = project();
    const spec = new SpecService(repos);
    expect(() => spec.upgrade(p, { template: updatedTemplate(), to: "1.0.0" })).toThrow(/必须大于当前版本/);
    expect(() => spec.upgrade(p, { template: updatedTemplate(), to: "1.0.1-twig" })).toThrow(/必须大于当前版本/);
    expect(() => spec.upgrade(p, { template: updatedTemplate(), to: "beta" })).toThrow(/无法解析/);
    // 全部零写入
    expect(repos.listSpecVersions(p.id)).toHaveLength(1);
    expect(readFileSync(specFile(), "utf8")).toBe(repos.latestSpec(p.id)!.content);

    // saveSpec：同版本号内容不同拒绝覆盖、相同幂等跳过
    repos.saveSpec(p.id, "9.9.9", "A\n");
    expect(() => repos.saveSpec(p.id, "9.9.9", "B\n")).toThrow(/拒绝覆盖历史版本/);
    repos.saveSpec(p.id, "9.9.9", "A\n");
    expect(repos.getSpecVersion(p.id, "9.9.9")!.content).toBe("A\n");
  });
});

describe("upgrade_spec 决策记录不建六件套（M5 伪功能治理）", () => {
  it("升级后本机与 CI 均允许交接，保留目录中的决策记录仍须暂存", () => {
    const p = project();
    new ArchiveService(p).initFeature("api", "接口");
    new SpecService(repos).upgrade(p, { template: updatedTemplate() });
    expect(new HandoffService(repos, p).check().issues).toEqual([]);
    expect(HandoffService.checkCheckout(root).issues).toEqual([]);
    writeFileSync(decisionFile(), "\n人工补充\n", { flag: "a" });
    expect(HandoffService.checkCheckout(root).issues.map(i => i.check)).toEqual(["git-staged"]);
  });

  it("规范冲突即使已经暂存也阻断交接，人工裁决后恢复", () => {
    const p = project();
    const archive = new ArchiveService(p);
    archive.initFeature("api", "接口");
    const content = readFileSync(specFile(), "utf8");
    writeFileSync(specFile(), content.replace("## 1. 总则", "## 本地总则"));
    const template = content.replace("## 1. 总则", "## 模板总则");
    expect(new SpecService(repos).upgrade(p, { template }).conflictCount).toBe(1);
    for (const report of [new HandoffService(repos, p).check(), HandoffService.checkCheckout(root)]) {
      expect(report.ok).toBe(false);
      expect(report.issues.map(i => i.check)).toEqual(["spec-conflict"]);
    }
    writeFileSync(specFile(), template);
    archive.gitAdd([specFile()]);
    new SyncService(repos, p).scan();
    expect(new HandoffService(repos, p).check().ok).toBe(true);
    expect(HandoffService.checkCheckout(root).ok).toBe(true);
  });

  it("M5：升级只落盘 features/规范升级/决策记录.md 单文件，不建六件套/索引行", () => {
    const p = project();
    new SpecService(repos).upgrade(p, { template: updatedTemplate() });
    const dir = join(root, "doc/development/features", SPEC_UPGRADE_FEATURE_KEY);
    expect(existsSync(decisionFile())).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["决策记录.md"]);
    // 不污染功能队列/看板：listFeatures 与 rebuildFromArchive 均排除保留 key
    const features = new FeatureService(repos, p);
    expect(features.listFeatures().map((f) => f.key)).not.toContain(SPEC_UPGRADE_FEATURE_KEY);
    const rebuild = features.rebuildFromArchive();
    expect(rebuild.restored.map((f) => f.key)).not.toContain(SPEC_UPGRADE_FEATURE_KEY);
    expect(rebuild.skipped).toContain(SPEC_UPGRADE_FEATURE_KEY);
    expect(repos.getFeature(p.id, SPEC_UPGRADE_FEATURE_KEY)).toBeUndefined();
    // 决策记录仍写入穿透到库
    expect(repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY)).toHaveLength(1);
  });

  it("M5 兜底：存量六件套目录（旧版本产物）也不回写为功能", () => {
    const p = project();
    const dir = join(root, "doc/development/features", SPEC_UPGRADE_FEATURE_KEY);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "验收清单.md"), "- [ ] 旧占位\n");
    const features = new FeatureService(repos, p);
    const rebuild = features.rebuildFromArchive();
    expect(rebuild.restored.map((f) => f.key)).not.toContain(SPEC_UPGRADE_FEATURE_KEY);
    expect(repos.getFeature(p.id, SPEC_UPGRADE_FEATURE_KEY)).toBeUndefined();
    expect(features.listFeatures().map((f) => f.key)).not.toContain(SPEC_UPGRADE_FEATURE_KEY);
  });
});

describe("upgrade_spec 批量（--all）", () => {
  it("逐项目独立成败互不影响，汇总报告每个项目结果", () => {
    const spec = new SpecService(repos);
    repos.saveSpec(project().id, "1.0.0", "# old\n"); // demo：预置与当前模板不同的旧版本 → 升级
    writeFileSync(specFile(), "# old\n"); // 旧版本已物化在磁盘（磁盘 == 库内当前版本）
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
    // L2 守卫：显式 to 必须可解析且大于当前版本（拒绝降级/平级）
    expect(nextSpecVersion("1.0.2", "1.1.0")).toBe("1.1.0");
    expect(() => nextSpecVersion("1.0.2", "1.0.1")).toThrow(/必须大于当前版本/);
    expect(() => nextSpecVersion("1.0.2", "1.0.2")).toThrow(/必须大于当前版本/);
    expect(() => nextSpecVersion("1.0.2", "beta")).toThrow(/无法解析/);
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

describe("干净模板基线", () => {
  it("未决零写入，人工裁决后单项和批量重复执行不涨版，下次升级保留 CRLF 与裁决", () => {
    const p = project();
    const spec = new SpecService(repos);
    repos.saveSpec(p.id, "2.0.0", "old\nanchor\nend\n");
    writeFileSync(specFile(), "local\r\nanchor\r\nend\r\n");
    const template = "new\nanchor\nend\n";
    expect(spec.upgrade(p, { template }).conflictCount).toBe(1);
    const snapshot = readFileSync(specFile(), "utf8");
    expect(snapshot).toContain("<<<<<<<");
    expect(repos.latestSpec(p.id)?.template).toBe(template);
    const decision = readFileSync(decisionFile(), "utf8");
    expect(spec.upgradeAll({ template })[0].result).toMatchObject({ upgraded: false, conflictCount: 1 });
    expect(spec.upgrade(p, { template: template + "more\n" }).upgraded).toBe(false);
    expect(readFileSync(specFile(), "utf8")).toBe(snapshot);
    const resolved = "chosen\r\nanchor\r\nend\r\n";
    writeFileSync(specFile(), resolved);
    expect(spec.upgrade(p, { template }).upgraded).toBe(false);
    expect(spec.upgradeAll({ template })[0].result?.upgraded).toBe(false);
    expect(spec.getSpec(p).content).toBe(resolved);
    expect(repos.latestSpec(p.id)?.version).toBe("2.0.1");
    expect(repos.listDecisions(p.id, SPEC_UPGRADE_FEATURE_KEY)).toHaveLength(1);
    expect(readFileSync(decisionFile(), "utf8")).toBe(decision);
    expect(spec.upgrade(p, { template: template.replace("end", "later") }).conflictCount).toBe(0);
    expect(readFileSync(specFile(), "utf8")).toBe("chosen\r\nanchor\r\nlater\r\n");
    expect(repos.latestSpec(p.id)?.content).toBe(readFileSync(specFile(), "utf8"));
  });

  it("旧库冲突快照恢复模板侧，历史保持不变", () => {
    const p = project();
    const spec = new SpecService(repos);
    const polluted = "<<<<<<< 本地修改（基于 v1.0.1）\nold\n=======\nnew\n>>>>>>> twig 模板 v1.0.2\nanchor\nmanual\n";
    repos.saveSpec(p.id, "1.0.2", polluted);
    writeFileSync(specFile(), "choice\nanchor\nmanual\n");
    expect(spec.upgrade(p, { template: "new\nanchor\n" }).upgraded).toBe(false);
    spec.upgrade(p, { template: "extra\nnew\nanchor\n" });
    expect(readFileSync(specFile(), "utf8")).toBe("extra\nchoice\nanchor\nmanual\n");
    expect(spec.getVersion(p, "1.0.2")).toBe(polluted);
  });

  it("不变模板仅 --force 恢复曾物化后删除的文件", () => {
    const p = project();
    const spec = new SpecService(repos);
    const template = updatedTemplate();
    spec.upgrade(p, { template });
    rmSync(specFile());
    expect(spec.upgrade(p, { template })).toMatchObject({ upgraded: false, deadFileSkipped: true });
    expect(existsSync(specFile())).toBe(false);
    expect(spec.upgrade(p, { template, force: true }).upgraded).toBe(true);
    expect(readFileSync(specFile(), "utf8")).toBe(repos.latestSpec(p.id)?.content);
    expect(readFileSync(decisionFile(), "utf8")).toContain("--force 重建");
  });
});

it("预演与实际三方合并共用冲突计数和摘要，预演不改文件、基线或历史", () => {
  const p = project();
  const service = new SpecService(repos);
  const base = repos.latestSpec(p.id)!.content;
  const local = base.replace("## 1. 总则", "## local");
  writeFileSync(specFile(), local);
  const template = base.replace("## 1. 总则", "## incoming");
  const before = repos.listSpecVersions(p.id);
  const preview = service.upgrade(p, { template, dryRun: true });
  expect(preview).toMatchObject({ upgraded: false, wouldUpgrade: true, conflictCount: 1 });
  expect(readFileSync(specFile(), "utf8")).toBe(local);
  expect(existsSync(decisionFile())).toBe(false);
  expect(repos.listSpecVersions(p.id)).toEqual(before);
  expect(repos.getFileHash(p.id, p.specFile)).toBeUndefined();
  const actual = service.upgrade(p, { template, plan: preview.plan });
  expect(actual).toMatchObject({ upgraded: true, version: preview.version, conflictCount: 1, summary: preview.summary });
  expect(repos.latestSpec(p.id)?.content).toBe(readFileSync(specFile(), "utf8"));
});
