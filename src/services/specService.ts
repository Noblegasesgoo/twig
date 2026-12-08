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
}
