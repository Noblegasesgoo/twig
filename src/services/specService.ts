import { maxDecision } from "./decisionService.js";
import { createHash } from "node:crypto";
import { archiveTransaction, readOptional, type ArchiveWrites } from "./archiveTransaction.js";
import { readText } from "./dataPaths.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repositories } from "../storage/repositories.js";
import type { Project, SpecUpgradeProjectResult, SpecUpgradeResult, UpgradeOptions } from "../domain/types.js";
import { SPEC_UPGRADE_FEATURE_KEY } from "../domain/types.js";
import { ArchiveService } from "./archiveService.js";
import { SyncService } from "./syncService.js";
import { archiveRel, oldArchiveDirs, planArchiveMigration } from "./archivePaths.js";
import { configuredProject, ProjectResolver, readProjectFile } from "./projectResolver.js";
import { diffHunks, merge3, pendingConflicts } from "./merge3.js";

export { SPEC_UPGRADE_FEATURE_KEY };
export const INITIAL_SPEC_VERSION = "1.0.1-twig";

/** 模板与打包后 dist 的位置解析：开发时取 ../templates，发布后取包根 templates。 */
export function templatesDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "..", "..", "templates"), join(here, "..", "templates")];
  for (const c of candidates) {
    try {
      readFileSync(join(c, "spec", "通用开发工作流规范.md"));
      return c;
    } catch {
      // try next
    }
  }
  throw new Error("templates 目录未找到，请确认以 npm 包形式安装或从源码运行");
}

export function loadTemplate(relativePath: string): string {
  return readFileSync(join(templatesDir(), relativePath), "utf8");
}

/** 用项目配置替换模板占位符。 */
export function render(content: string, vars: Record<string, string>): string {
  return content.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? `{{${k}}}`);
}

const normalize = (text: string) => text.replace(/\r\n/g, "\n");

// v5 及更早的快照可能包含冲突块。仅还原明确标为 twig 模板的一侧，绝不修改历史行。
function legacyBase(snapshot: string, target: string, local: string | null): string {
  const base = normalize(snapshot).replace(
    /^<<<<<<< 本地修改（基于 v[^\n]*\n[\s\S]*?^=======\n([\s\S]*?)^>>>>>>> twig 模板 v[^\n]*(?:\n|$)/gm, "$1",
  );
  if (pendingConflicts(base)) throw new Error("旧版冲突基线无法安全还原，请备份人工裁决结果并检查历史版本");
  // 无冲突的旧快照也可能混有本地增补。仅在旧侧出现的行无法证明是模板删除，
  // 从共同祖先剔除，让本地侧继续保留这些行。
  const lines = base.split("\n");
  // 快照后用户已改动的行仍作为比较点，使同处改写产生显式冲突。
  // 未改动而只在快照出现的行一律视作本地增补，即使新模板刚好在同处插入新条款。
  const edited = new Set<number>();
  if (local !== null && normalize(local) !== base) {
    for (const h of diffHunks(lines, normalize(local).split("\n"))) {
      for (let i = h.baseStart; i < h.baseEnd; i++) edited.add(i);
    }
  }
  const unproven = new Set<number>();
  for (const h of diffHunks(lines, target.split("\n"))) {
    for (let i = h.baseStart; i < h.baseEnd; i++) if (!edited.has(i)) unproven.add(i);
  }
  return lines.filter((_, i) => !unproven.has(i)).join("\n");
}

function seedSnapshot(project: Project, disk?: string) {
  const template = render(loadTemplate("spec/通用开发工作流规范.md"), { archive_root: project.archiveRoot });
  const content = disk ?? template;
  const version = content.match(/^(?:>\s*)?规范版本[:：]\s*(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?)(?=[（\s]|$)/m)?.[1] ?? INITIAL_SPEC_VERSION;
  return { content, version, template: normalize(content) === normalize(template) ? template : null };
}

export class SpecService {
  constructor(private repos: Repositories) {}

  /** 接入已有文件时只保存可核实的快照和版本，完整匹配内置模板才登记干净基线。 */
  seedFor(project: Project): string {
    const existing = this.repos.latestSpec(project.id);
    if (existing) return existing.version;
    const path = new ArchiveService(project).existingSpecPath(true);
    const { version, content, template } = seedSnapshot(project, path && readText(path));
    this.repos.saveSpec(project.id, version, content, template);
    return version;
  }

  getSpec(project: Project): { version: string; content: string } {
    const spec = this.repos.latestSpec(project.id);
    // 文件是实际生效的规范，历史快照和三方合并基线不随本地编辑而变。
    const path = new ArchiveService(project).existingSpecPath();
    const content = path ? readText(path)
      : spec?.content ?? render(loadTemplate("spec/通用开发工作流规范.md"), { archive_root: project.archiveRoot });
    return { version: spec?.version ?? seedSnapshot(project, content).version, content };
  }

  /** 把指定版本规范写回仓库 specFile（档案载体保持文件形态）。 */
  materialize(project: Project): string {
    const { content } = this.getSpec(project);
    return content;
  }

  listVersions(project: Project): { version: string; createdAt: string }[] {
    return this.repos.listSpecVersions(project.id);
  }

  getVersion(project: Project, version: string): string | undefined {
    return this.repos.getSpecVersion(project.id, version)?.content;
  }

  /** 行级 diff（LCS），返回统一差异文本（- 旧 / + 新）。 */
  diffVersions(project: Project, fromVersion?: string, toVersion?: string): string {
    const versions = this.repos.listSpecVersions(project.id);
    for (const version of [fromVersion, toVersion]) {
      if (version !== undefined && !versions.some(v => v.version === version)) throw new Error(`规范版本不存在：${version}`);
    }
    if (versions.length === 0) return "（该项目尚无规范版本）";
    const from = fromVersion ?? versions[0].version;
    const to = toVersion ?? versions[versions.length - 1].version;
    const a = this.repos.getSpecVersion(project.id, from)!.content.split("\n");
    const b = this.repos.getSpecVersion(project.id, to)!.content.split("\n");
    const header = `--- ${from}\n+++ ${to}\n`;
    return header + diffLines(a, b);
  }

  /** 物化快照用于历史与 diff，只有干净模板参与下一次三方合并。 */
  upgrade(project: Project, opts: UpgradeOptions = {}): SpecUpgradeResult {
    if (opts.dryRun) return this.applyUpgrade(project, opts);
    const { result, paths } = archiveTransaction(this.repos, writes => this.applyUpgrade(project, opts, writes));
    if (paths.length) new ArchiveService(project).gitAdd(paths);
    return result;
  }

  private applyUpgrade(project: Project, opts: UpgradeOptions, writes?: ArchiveWrites): SpecUpgradeResult {
    // M3：项目目录已被删除/移走时绝不重建目录树（upgrade --all 批量场景的红线）
    if (!existsSync(project.rootPath)) {
      throw new Error(`目录不存在：${project.rootPath}（项目可能已删除或移走，跳过升级，未做任何写入）`);
    }
    const previous = this.repos.latestSpec(project.id);
    const rendered = render(opts.template ?? loadTemplate("spec/通用开发工作流规范.md"), {
      archive_root: project.archiveRoot,
    });
    const archive = new ArchiveService(project);
    const specPath = archive.specPath;
    const sync = new SyncService(this.repos, project);
    const diskExists = archive.existingSpecPath(true) !== undefined;
    const onDisk = diskExists ? readText(specPath) : null;
    const current = previous ?? seedSnapshot(project, onDisk ?? undefined);
    const baseline = this.repos.getFileHash(project.id, archiveRel(project, specPath));
    const deadFile = !diskExists && baseline !== undefined;
    const decisionFile = join(archive.featureDir(SPEC_UPGRADE_FEATURE_KEY), "决策记录.md");
    const decisionBefore = readOptional(decisionFile);
    const plan = opts.dryRun || opts.plan !== undefined ? createHash("sha256").update(JSON.stringify([
      project, previous, rendered, opts.to, !!opts.force, specPath, onDisk, baseline,
      decisionBefore ?? null,
      this.repos.getFileHash(project.id, archiveRel(project, decisionFile)),
      this.repos.listDecisions(project.id, SPEC_UPGRADE_FEATURE_KEY),
      ...[".twig.json", ".devguard.json"].map(name => {
        const path = join(project.rootPath, name);
        return readOptional(path) ?? null;
      }),
    ])).digest("hex") : undefined;
    const preview = opts.dryRun ? { dryRun: true, wouldUpgrade: false, wouldSeed: !previous, plan, specPath } : {};
    if (opts.plan !== undefined && !opts.plan.split(",").includes(plan!)) {
      return { upgraded: false, fromVersion: current.version, version: current.version,
        status: "输入已变化，已跳过，请重新预演（--dry-run）" };
    }
    if (!previous && writes) this.repos.saveSpec(project.id, current.version, current.content, current.template);
    const revive = deadFile && opts.force === true;
    const pending = pendingConflicts(normalize(onDisk ?? ""));
    const unchanged = { ...preview, upgraded: false, fromVersion: current.version, version: current.version };
    if (pending) {
      return { ...unchanged, status: "待人工裁决", conflictCount: pending, specPath };
    }
    const target = normalize(stampSpecVersion(rendered, current.version));
    const base = normalize(current.template ?? legacyBase(current.content, target, onDisk));
    if (base === target && !revive && !(opts.force && onDisk !== null && normalize(onDisk) !== target)) {
      return { ...unchanged, status: deadFile ? "已跳过" : "已是最新", deadFileSkipped: deadFile };
    }
    const version = nextSpecVersion(current.version, opts.to);
    const incoming = normalize(stampSpecVersion(rendered, version));

    let content: string;
    let conflictCount = 0;
    let localEditsOverridden = false;
    if (opts.force) {
      // --force：放弃合并，直接采用模板内容（覆盖本地修改，正文留痕）
      content = onDisk?.includes("\r\n") ? incoming.replace(/\n/g, "\r\n") : incoming;
      localEditsOverridden = onDisk !== null && normalize(onDisk) !== base;
    } else {
      const merged = merge3(base.split("\n"), (onDisk ?? base).split("\n"), incoming.split("\n"), {
        local: `本地修改（基于 v${current.version}）`,
        incoming: `twig 模板 v${version}`,
      });
      content = merged.lines.join("\n");
      conflictCount = merged.conflicts.length;
    }
    const summary = summarizeSpecDiff(current.content, content);
    if (!writes) {
      const existing = this.repos.getSpecVersion(project.id, version);
      if (existing && existing.content !== content) throw new Error(`规范版本 ${version} 已存在，拒绝覆盖历史`);
      return {
        ...unchanged, status: "将升级", wouldUpgrade: true, version, decisionPath: decisionFile,
        summary, localEditsOverridden, conflictCount, deadFileSkipped: deadFile && !revive, revive,
      };
    }
    this.repos.saveSpec(project.id, version, content, incoming);

    // 物化到仓库文件（死文件不复活：仅库内版本递增；--force 显式恢复），并刷新同步基线避免漂移误报
    if (!deadFile || revive) {
      writes.write(specPath, onDisk ?? undefined, content);
      sync.recordFile(specPath);
    }

    // 段落/条目级 diff 摘要 + 合并裁决 + 决策记录（库 + 文件双落；单文件落盘，不建六件套/索引行）
    const bodyLines = [
      `- 升级路径：v${current.version} → v${version}（模板先行）`,
      `- 规范文件：${project.specFile}（三方合并物化：基线 v${current.version} × 本地文件 × 模板 v${version}，本地增量保留、模板修正落入）`,
    ];
    if (deadFile && !revive) {
      bodyLines.push(
        `- 规范文件此前已被本地删除（存在同步基线），按「死文件不复活」原则本次不重建文件，仅库内版本递增；如需恢复请显式 --force`,
      );
    }
    if (revive) {
      bodyLines.push(`- ⚠️ 本次升级使用 --force 重建了此前被本地删除的规范文件（死文件显式复活）`);
    }
    if (localEditsOverridden) {
      bodyLines.push(`- ⚠️ 本次升级使用 --force 覆盖了对规范文件的本地修改（磁盘内容此前与模板基线 v${current.version} 不一致）`);
    }
    if (conflictCount > 0) {
      bodyLines.push(
        `- ⚠️ 合并存在 ${conflictCount} 处冲突，已在规范文件中用 <<<<<<< / >>>>>>> 标记标出（两侧内容并存），请人工裁决并保存文件，后续升级会保留裁决；twig 未做任何静默取舍`,
      );
    }
    const body = [
      ...bodyLines,
      "",
      "### 变更摘要",
      "",
      summary,
      "",
      `完整行级 diff：twig diff-spec --from ${current.version} --to ${version}`,
    ].join("\n");
    const title = `规范升级至 v${version}`;
    const decisionEntry = this.repos.appendDecision(project.id, SPEC_UPGRADE_FEATURE_KEY, title, body, maxDecision(decisionFile, decisionBefore ?? ""));
    const decisionSeq = decisionEntry.seq;
    const decisionPath = archive.appendToFile(
      SPEC_UPGRADE_FEATURE_KEY,
      "决策记录.md",
      [`## D-${decisionSeq}：${title}`, ``, body, ``].join("\n"), writes, decisionBefore ?? null,
    );
    sync.recordFile(decisionPath);
    return {
      upgraded: true,
      status: "已升级",
      fromVersion: current.version,
      version,
      specPath,
      decisionPath,
      decisionSeq,
      summary,
      localEditsOverridden,
      revive,
      conflictCount,
      deadFileSkipped: deadFile && !revive,
    };
  }

  /** 只读路径不能调用 refresh。待迁移项目需先核对冲突，不能拿旧路径的内容预测新路径。 */
  upgradeRegistered(registered: Project, opts: UpgradeOptions): SpecUpgradeResult {
    if (!opts.dryRun && opts.plan === undefined) {
      return this.upgrade(new ProjectResolver(this.repos).refresh(registered).project, opts);
    }
    const next = configuredProject(registered, readProjectFile(registered));
    if (next.archiveLocation !== registered.archiveLocation) {
      planArchiveMigration(this.repos, registered, next);
      throw new Error("档案位置待迁移，已跳过，请核对后运行 twig init 再重新预演");
    }
    if (next.archiveLocation === "twig" && oldArchiveDirs(next).length) {
      throw new Error("托管目录待对齐，已跳过，请用 twig doctor 核对后运行 twig init 再重新预演");
    }
    if (next.name !== registered.name || next.archiveRoot !== registered.archiveRoot || next.specFile !== registered.specFile) {
      throw new Error("项目登记与配置不同，已跳过，请核对后运行 twig init 再重新预演");
    }
    return this.upgrade(next, opts);
  }

  /** 批量升级全部已登记项目（upgrade_spec --all）：逐项目独立成败，互不影响；目录不存在的项目单独标注跳过。 */
  upgradeAll(opts: UpgradeOptions = {}): SpecUpgradeProjectResult[] {
    return this.repos.listProjects().map((p) => {
      try {
        if (opts.dryRun || opts.plan !== undefined) {
          return { name: p.name, rootPath: p.rootPath, ok: true, result: this.upgradeRegistered(p, opts) };
        }
        const project = new ProjectResolver(this.repos).refresh(p).project;
        return { name: project.name, rootPath: project.rootPath, ok: true, result: this.upgrade(project, opts) };
      } catch (e) {
        return { name: p.name, rootPath: p.rootPath, ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
  }
}

/** 把规范内容「规范版本：X.Y.Z」行改写为指定版本号（模板渲染结果的版本归一，供幂等比对与物化）。 */
export function stampSpecVersion(content: string, version: string): string {
  return content.includes("规范版本：")
    ? content.replace(/(规范版本：)[^（\s]+/, `$1${version}`)
    : content;
}

/** 版本号递增：默认修订号 +1（1.0.1-twig → 1.0.2）；当前版本不可解析时必须显式传 to。
 *  L2 守卫：显式 to 必须可解析为 X.Y.Z 语义化版本且大于当前版本（拒绝降级/重复），
 *  已存在的历史版本由 repositories.saveSpec 在写入时二次拒绝覆盖。 */
export function nextSpecVersion(current: string, to?: string): string {
  if (to?.trim()) {
    const t = to.trim();
    const target = parseVersionTriple(t);
    if (!target) throw new Error(`--to 版本号「${t}」无法解析（需为 X.Y.Z 语义化版本，如 1.0.2）`);
    const cur = parseVersionTriple(current);
    if (cur && compareVersionTriple(target, cur) <= 0) {
      throw new Error(`--to ${t} 必须大于当前版本 v${current}（拒绝降级或重复升级）`);
    }
    return t;
  }
  const m = current.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`无法从当前版本「${current}」推导新版本号，请用 --to 显式指定（如 2.0.0）`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** 解析版本号前导 X.Y.Z 数值三元组（容忍 -twig/-generalized 等后缀）；不可解析返回 null。 */
export function parseVersionTriple(version: string): [number, number, number] | null {
  const m = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 语义化比较两个版本三元组：大于返回正数、小于负数、相等 0。 */
export function compareVersionTriple(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * 段落/条目级 diff 摘要：按章节聚合新增/删除行，不做全文 diff 堆砌。
 * 每个章节最多列出 8 条变更，超出部分指引 diff-spec 看全文。
 */
export function summarizeSpecDiff(fromContent: string, toContent: string): string {
  const diff = diffLines(fromContent.split("\n"), toContent.split("\n"));
  const sections: { title: string; added: string[]; removed: string[] }[] = [];
  let current: { title: string; added: string[]; removed: string[] } = {
    title: "（文首）",
    added: [],
    removed: [],
  };
  sections.push(current);
  for (const line of diff.split("\n")) {
    if (line.startsWith("  ")) {
      const text = line.slice(2);
      if (/^#{1,4}\s/.test(text)) {
        current = { title: text.trim(), added: [], removed: [] };
        sections.push(current);
      }
    } else if (line.startsWith("+ ")) {
      current.added.push(line.slice(2));
    } else if (line.startsWith("- ")) {
      current.removed.push(line.slice(2));
    }
  }
  const changed = sections.filter((s) => s.added.length > 0 || s.removed.length > 0);
  const totalAdded = changed.reduce((n, s) => n + s.added.length, 0);
  const totalRemoved = changed.reduce((n, s) => n + s.removed.length, 0);
  const lines = [`共 ${changed.length} 个章节变更：新增 ${totalAdded} 行、删除 ${totalRemoved} 行`];
  const CAP = 8;
  for (const s of changed) {
    lines.push(`- ${s.title}（+${s.added.length}/-${s.removed.length}）`);
    const shown = [...s.added.map((l) => `+ ${l}`), ...s.removed.map((l) => `- ${l}`)];
    for (const l of shown.slice(0, CAP)) lines.push(`  ${l}`);
    if (shown.length > CAP) lines.push(`  …… 其余 ${shown.length - CAP} 行执行 twig diff-spec 查看`);
  }
  return lines.join("\n");
}

/** 简单 LCS 行级 diff；规范文件数百行规模，O(n·m) 可接受。 */
export function diffLines(a: string[], b: string[]): string {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push(`- ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < n) out.push(`- ${a[i++]}`);
  while (j < m) out.push(`+ ${b[j++]}`);
  return out.join("\n") + "\n";
}
