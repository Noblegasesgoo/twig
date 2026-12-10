import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repositories } from "../storage/repositories.js";
import type { Project, SpecUpgradeProjectResult, SpecUpgradeResult } from "../domain/types.js";
import { SPEC_UPGRADE_FEATURE_KEY } from "../domain/types.js";
import { ArchiveService } from "./archiveService.js";
import { SyncService } from "./syncService.js";
import { archiveRel } from "./archivePaths.js";
import { merge3 } from "./merge3.js";

export { SPEC_UPGRADE_FEATURE_KEY };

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

export class SpecService {
  constructor(private repos: Repositories) {}

  /** 项目首次登记时，从内置模板播种一版"已通用化"的规范。 */
  seedFor(project: Project): string {
    const existing = this.repos.latestSpec(project.id);
    if (existing) return existing.version;
    const template = loadTemplate("spec/通用开发工作流规范.md");
    const content = render(template, { archive_root: project.archiveRoot });
    const version = "1.0.1-twig";
    this.repos.saveSpec(project.id, version, content);
    return version;
  }

  getSpec(project: Project): { version: string; content: string } {
    const spec = this.repos.latestSpec(project.id);
    if (spec) return { version: spec.version, content: spec.content };
    this.seedFor(project);
    return this.getSpec(project);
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
    if (versions.length === 0) return "（该项目尚无规范版本）";
    const from = fromVersion ?? versions[0].version;
    const to = toVersion ?? versions[versions.length - 1].version;
    const a = (this.repos.getSpecVersion(project.id, from)?.content ?? "").split("\n");
    const b = (this.repos.getSpecVersion(project.id, to)?.content ?? "").split("\n");
    const header = `--- ${from}\n+++ ${to}\n`;
    return header + diffLines(a, b);
  }

  /**
   * 规范升级助手：以 templates/spec 当前模板为新版本——版本号递增写入 spec_versions、
   * 三方合并物化仓库规范文件（基线 = 库内当前版本 × 本地文件 × 新模板：本地增量尽量保留、
   * 模板修正尽量落入，无法裁决处写入 <<<<<<< / >>>>>>> 显式冲突标记）、自动追加含 diff 摘要
   * 与合并裁决的决策记录（写入穿透：库 + 文件双落盘，决策记录为 features/规范升级/决策记录.md
   * 单文件，不建六件套）。
   * 幂等：以当前版本号为版本戳做三方合并探测，合并结果与现行内容一致即「已是最新」，零写入。
   * 守卫：项目目录不存在直接报错跳过（不复活目录树）；--force 放弃合并、直接采用模板内容
   * （本地修改被覆盖，决策记录正文留痕）；opts.to 必须大于当前版本（语义化比较），且不得命中
   * 已有历史版本；死文件不复活——规范文件曾被物化（存在同步基线）后被本地删除时，仅库内版本
   * 递增，不重建文件（从未物化过的缺失文件正常创建）。
   * opts.template 仅供测试注入模板；opts.to 显式指定新版本号（默认修订号 +1）。
   */
  upgrade(project: Project, opts: { to?: string; template?: string; force?: boolean } = {}): SpecUpgradeResult {
    // M3：项目目录已被删除/移走时绝不重建目录树（upgrade --all 批量场景的红线）
    if (!existsSync(project.rootPath)) {
      throw new Error(`目录不存在：${project.rootPath}（项目可能已删除或移走，跳过升级，未做任何写入）`);
    }
    if (!this.repos.latestSpec(project.id)) this.seedFor(project);
    const current = this.repos.latestSpec(project.id)!;
    const rendered = render(opts.template ?? loadTemplate("spec/通用开发工作流规范.md"), {
      archive_root: project.archiveRoot,
    });
    const archive = new ArchiveService(project);
    const specPath = archive.specPath;
    const sync = new SyncService(this.repos, project);
    const diskExists = existsSync(specPath);
    const onDisk = diskExists ? readFileSync(specPath, "utf8") : null;
    const baseLines = current.content.split("\n");
    // 死文件判定：文件不在磁盘但存在同步基线 = 曾经物化后被有意删除，升级不得使其复活（--force 显式恢复除外）
    const deadFile = !diskExists && this.repos.getFileHash(project.id, archiveRel(project, specPath)) !== undefined;
    const revive = deadFile && opts.force === true;
    // 本地侧缺失（死文件/从未物化）时以基线为本地侧，等价于纯模板落地
    const localLines = (onDisk ?? current.content).split("\n");

    // 幂等判定：模板按当前版本号归一后做合并探测，结果与现行内容一致即已是最新
    const probe = merge3(baseLines, localLines, stampSpecVersion(rendered, current.version).split("\n"), {
      local: "本地",
      incoming: "模板",
    });
    if (probe.lines.join("\n") === current.content) {
      return { upgraded: false, status: "已是最新", fromVersion: current.version, version: current.version };
    }
    const version = nextSpecVersion(current.version, opts.to);
    const incoming = stampSpecVersion(rendered, version);

    let content: string;
    let conflictCount = 0;
    let localEditsOverridden = false;
    if (opts.force) {
      // --force：放弃合并，直接采用模板内容（覆盖本地修改，正文留痕）
      content = incoming;
      localEditsOverridden = onDisk !== null && onDisk !== current.content;
    } else {
      const merged = merge3(baseLines, localLines, incoming.split("\n"), {
        local: `本地修改（基于 v${current.version}）`,
        incoming: `twig 模板 v${version}`,
      });
      content = merged.lines.join("\n");
      conflictCount = merged.conflicts.length;
    }
    this.repos.saveSpec(project.id, version, content);

    // 物化到仓库文件（死文件不复活：仅库内版本递增；--force 显式恢复），并刷新同步基线避免漂移误报
    if (!deadFile || revive) {
      mkdirSync(dirname(specPath), { recursive: true });
      writeFileSync(specPath, content, "utf8");
      archive.gitAdd([specPath]);
      sync.recordFile(specPath);
    }

    // 段落/条目级 diff 摘要 + 合并裁决 + 决策记录（库 + 文件双落；单文件落盘，不建六件套/索引行）
    const summary = summarizeSpecDiff(current.content, content);
    const bodyLines = [
      `- 升级路径：v${current.version} → v${version}（内置模板已更新，模板先行）`,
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
      bodyLines.push(`- ⚠️ 本次升级使用 --force 覆盖了对规范文件的本地修改（磁盘内容此前与库内 v${current.version} 不一致）`);
    }
    if (conflictCount > 0) {
      bodyLines.push(
        `- ⚠️ 合并存在 ${conflictCount} 处冲突，已在规范文件中用 <<<<<<< / >>>>>>> 标记标出（两侧内容并存），需人工裁决后再次升级；twig 未做任何静默取舍`,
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
    const decisionEntry = this.repos.appendDecision(project.id, SPEC_UPGRADE_FEATURE_KEY, title, body);
    const decisionSeq = decisionEntry.seq;
    const decisionPath = archive.appendToFile(
      SPEC_UPGRADE_FEATURE_KEY,
      "决策记录.md",
      [`## D-${decisionSeq}：${title}`, ``, body, ``].join("\n"),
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
      conflictCount,
      deadFileSkipped: deadFile && !revive,
    };
  }

  /** 批量升级全部已登记项目（upgrade_spec --all）：逐项目独立成败，互不影响；目录不存在的项目单独标注跳过。 */
  upgradeAll(opts: { to?: string; template?: string; force?: boolean } = {}): SpecUpgradeProjectResult[] {
    return this.repos.listProjects().map((p) => {
      try {
        return { name: p.name, rootPath: p.rootPath, ok: true, result: this.upgrade(p, opts) };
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
