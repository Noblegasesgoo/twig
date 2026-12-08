import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repositories } from "../storage/repositories.js";
import type { Project } from "../domain/types.js";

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
    const version = "1.0.0-generalized";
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
