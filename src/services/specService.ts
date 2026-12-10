import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repositories } from "../storage/repositories.js";
import type { Project, SpecUpgradeProjectResult, SpecUpgradeResult } from "../domain/types.js";
import { ArchiveService } from "./archiveService.js";
import { FeatureService } from "./featureService.js";
import { SyncService } from "./syncService.js";

/** 规范升级决策记录归属的功能标识：项目级决策统一归档在 features/规范升级/ 下。 */
export const SPEC_UPGRADE_FEATURE_KEY = "规范升级";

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
   * 物化覆盖仓库规范文件、自动追加含 diff 摘要的决策记录（写入穿透：库 + 文件双落）。
   * 模板与项目当前版本一致时不产生任何写入（幂等，返回「已是最新」）。
   * opts.template 仅供测试注入模板；opts.to 显式指定新版本号（默认修订号 +1）。
   */
  upgrade(project: Project, opts: { to?: string; template?: string } = {}): SpecUpgradeResult {
    if (!this.repos.latestSpec(project.id)) this.seedFor(project);
    const current = this.repos.latestSpec(project.id)!;
    const rendered = render(opts.template ?? loadTemplate("spec/通用开发工作流规范.md"), {
      archive_root: project.archiveRoot,
    });
    // 幂等判定：模板版本行归一到当前版本号后与现行内容比对，完全一致即已是最新
    if (stampSpecVersion(rendered, current.version) === current.content) {
      return { upgraded: false, status: "已是最新", fromVersion: current.version, version: current.version };
    }
    const version = nextSpecVersion(current.version, opts.to);
    const content = stampSpecVersion(rendered, version);
    this.repos.saveSpec(project.id, version, content);

    // 物化到仓库文件（与 init 同款路径），并刷新同步基线避免漂移误报
    const archive = new ArchiveService(project);
    const specPath = archive.specPath;
    mkdirSync(dirname(specPath), { recursive: true });
    writeFileSync(specPath, content, "utf8");
    archive.gitAdd([specPath]);
    new SyncService(this.repos, project).recordFile(specPath);

    // 段落/条目级 diff 摘要 + 决策记录（复用 record-decision 的写入穿透路径）
    const summary = summarizeSpecDiff(current.content, content);
    const body = [
      `- 升级路径：v${current.version} → v${version}（内置模板已更新，模板先行）`,
      `- 规范文件：${project.specFile}（已被模板版本覆盖；对旧版本的本地修改需先并入 twig 模板）`,
      "",
      "### 变更摘要",
      "",
      summary,
      "",
      `完整行级 diff：twig diff-spec --from ${current.version} --to ${version}`,
    ].join("\n");
    const decision = new FeatureService(this.repos, project).appendDecision(
      SPEC_UPGRADE_FEATURE_KEY,
      `规范升级至 v${version}`,
      body,
    );
    return {
      upgraded: true,
      status: "已升级",
      fromVersion: current.version,
      version,
      specPath,
      decisionPath: decision.path,
      decisionSeq: decision.seq,
      summary,
    };
  }

  /** 批量升级全部已登记项目（upgrade_spec --all）：逐项目独立成败，互不影响。 */
  upgradeAll(opts: { to?: string; template?: string } = {}): SpecUpgradeProjectResult[] {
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

/** 版本号递增：默认修订号 +1（1.0.1-twig → 1.0.2）；当前版本不可解析时必须显式传 to。 */
export function nextSpecVersion(current: string, to?: string): string {
  if (to?.trim()) return to.trim();
  const m = current.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`无法从当前版本「${current}」推导新版本号，请用 --to 显式指定（如 2.0.0）`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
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
