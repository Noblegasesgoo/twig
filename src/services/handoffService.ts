import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HandoffIssue, HandoffReport, Project } from "../domain/types.js";
import { SIX_FILES } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { ArchiveService } from "./archiveService.js";
import { SyncService } from "./syncService.js";

/** 交接自检：对应通用规范 §11/§14.2。结构客观项为 error，启发式为 warn。 */
export class HandoffService {
  constructor(
    private repos: Repositories,
    private project: Project,
  ) {}

  check(): HandoffReport {
    const issues: HandoffIssue[] = [];
    const archive = new ArchiveService(this.project);

    // 1. 规范文件存在
    if (!existsSync(archive.specPath)) {
      issues.push({ level: "error", check: "spec-exists", message: `规范文件缺失：${this.project.specFile}` });
    }

    // 2. 索引存在
    if (!existsSync(archive.indexFile)) {
      issues.push({ level: "error", check: "index-exists", message: `开发索引缺失：${this.project.archiveRoot}/开发索引.md` });
    }

    // 3. 磁盘上每个功能目录六件套齐全
    for (const key of archive.listFeatureKeysOnDisk()) {
      const status = archive.sixFileStatus(key);
      for (const name of SIX_FILES) {
        if (!status[name]) {
          issues.push({ level: "error", check: "six-files", message: `六件套缺失：features/${key}/${name}` });
        }
      }
    }

    // 4. 索引登记的功能目录存在
    for (const key of archive.listFeatureKeysInIndex()) {
      if (!existsSync(archive.featureDir(key))) {
        issues.push({ level: "error", check: "index-consistency", message: `索引登记的功能目录不存在：features/${key}/` });
      }
    }

    // 5. 磁盘目录均已在索引登记（防漏登记）
    const indexed = new Set(archive.listFeatureKeysInIndex());
    for (const key of archive.listFeatureKeysOnDisk()) {
      if (!indexed.has(key)) {
        issues.push({ level: "error", check: "index-consistency", message: `目录未在开发索引登记：features/${key}/` });
      }
    }

    // 6. 档案 .md 暂存状态
    if (archive.isGitRepo()) {
      const unstaged = archive.unstagedMarkdown();
      for (const f of unstaged) {
        issues.push({ level: "error", check: "git-staged", message: `档案未显式暂存：${f}` });
      }
    } else {
      issues.push({ level: "warn", check: "git-staged", message: "非 Git 仓库，跳过暂存状态检查" });
    }

    // 7. 验收清单启发式：已勾选 [x] 的条目不应含明显否定/待办措辞
    for (const key of archive.listFeatureKeysOnDisk()) {
      const target = join(archive.featureDir(key), "验收清单.md");
      if (!existsSync(target)) continue;
      const lines = readFileSync(target, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/^- \[x\].*(未完成|未执行|待执行|待验证|待联调|尚未)/.test(line.trim())) {
          issues.push({
            level: "warn",
            check: "checklist-heuristic",
            message: `已勾选项含否定/待办措辞（features/${key}/验收清单.md:${i + 1}）：${line.trim().slice(0, 80)}`,
          });
        }
      });
    }

    // 8. 漂移检测：有基线的档案文件被仓库侧外部修改
    const drift = new SyncService(this.repos, this.project).findDrift();
    for (const rel of drift) {
      issues.push({
        level: "warn",
        check: "drift",
        message: `档案在 devguard 之外被修改（${rel}），运行 devguard sync 重建基线前请确认内容应保留`,
      });
    }

    const errors = issues.filter((i) => i.level === "error").length;
    const report: HandoffReport = {
      project: this.project.name,
      checkedAt: new Date().toISOString(),
      ok: errors === 0,
      errors,
      warnings: issues.length - errors,
      issues,
    };
    this.repos.recordHandoff(this.project.id, report.ok, JSON.stringify(report));
    return report;
  }
}
