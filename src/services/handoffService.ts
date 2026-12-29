import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { HandoffIssue, HandoffReport, Project } from "../domain/types.js";
import { assertArchiveLocation, FEATURE_STATUSES, SIX_FILES, SPEC_UPGRADE_FEATURE_KEY, resolveStaleLockHours } from "../domain/types.js";
import { Repositories } from "../storage/repositories.js";
import { openMemoryDb } from "../storage/db.js";
import { ArchiveService } from "./archiveService.js";
import { pendingConflicts } from "./merge3.js";
import { SyncService } from "./syncService.js";
import { QualityService } from "./qualityService.js";
import { FeatureService, formatHeldAge } from "./featureService.js";

/** 交接自检：对应通用规范 §11/§14.2。结构客观项为 error，启发式为 warn。 */
export class HandoffService {
  private staleLockHours: number;

  /** CI 只读检出内容。独立内存库只用于登记与交接报告，不执行 init、迁移或暂存。 */
  static checkCheckout(root: string): HandoffReport {
    const config = [".twig.json", ".devguard.json"].map(name => join(root, name)).find(path => existsSync(path));
    const file = config ? JSON.parse(readFileSync(config, "utf8")) : {};
    if (assertArchiveLocation(file.archiveLocation ?? "project") === "twig") {
      throw new Error("CI 无法验证本机 twig 托管档案，请在持有档案的机器执行 twig check");
    }
    const db = openMemoryDb();
    try {
      const repos = new Repositories(db);
      const archiveRoot = file.archiveRoot ?? "doc/development";
      const project = repos.upsertProject(file.name ?? basename(root), root, archiveRoot,
        file.specFile ?? join(archiveRoot, "通用开发工作流规范.md"));
      return new HandoffService(repos, project, file.staleLockHours).check();
    } finally {
      db.close();
    }
  }

  constructor(
    private repos: Repositories,
    private project: Project,
    staleLockHours?: number,
  ) {
    this.staleLockHours = resolveStaleLockHours(staleLockHours);
  }

  check(qualityPassed = true): HandoffReport {
    const issues: HandoffIssue[] = [];
    const archive = new ArchiveService(this.project);

    // 1. 升级会暂存含标记的规范。即使暂存区干净也须确认已完成裁决。
    const spec = archive.existingSpecPath();
    if (!spec) {
      issues.push({ level: "error", check: "spec-exists", message: `规范文件缺失：${this.project.specFile}` });
    } else if (pendingConflicts(readFileSync(spec, "utf8"))) {
      issues.push({ level: "error", check: "spec-conflict", message: `规范仍有冲突标记，请人工裁决后保存并运行 twig sync：${this.project.specFile}` });
    }

    // 2. 索引存在
    if (!existsSync(archive.indexFile)) {
      issues.push({ level: "error", check: "index-exists", message: `开发索引缺失：${this.project.archiveRoot}/开发索引.md` });
    }

    // 3. 规范升级只存项目决策，不要求六件套或索引行。暂存与漂移仍检查整份档案。
    const features = new Set(archive.listFeatureKeysOnDisk());
    features.delete(SPEC_UPGRADE_FEATURE_KEY);
    const complete = new Set<string>();
    for (const key of features) {
      const status = archive.sixFileStatus(key);
      if (SIX_FILES.every(name => status[name])) complete.add(key);
      for (const name of SIX_FILES) {
        if (!status[name]) {
          issues.push({ level: "error", check: "six-files", message: `六件套缺失：features/${key}/${name}` });
        }
      }
    }

    // 4. 索引登记的功能目录存在
    const indexed = archive.indexRows();
    for (const key of [...indexed.keys()].sort()) {
      if (key === SPEC_UPGRADE_FEATURE_KEY) continue;
      if (!features.has(key)) {
        issues.push({ level: "error", check: "index-consistency", message: `索引登记的功能目录不存在或不是普通目录：features/${key}/` });
      }
    }

    // 5. 磁盘目录均已在索引登记（防漏登记）
    for (const key of features) {
      if (!indexed.has(key)) {
        issues.push({ level: "error", check: "index-consistency", message: `目录未在开发索引登记：features/${key}/` });
      }
    }

    // 6. 档案 .md 暂存状态
    if (archive.isGitRepo()) {
      try {
        for (const f of archive.unstagedMarkdown()) {
          issues.push({ level: "error", check: "git-staged", message: `档案未显式暂存：${f}` });
        }
      } catch (error) {
        issues.push({ level: "error", check: "git-staged", message: String(error) });
      }
    } else {
      issues.push({ level: "warn", check: "git-staged", message: "非 Git 仓库，跳过暂存状态检查" });
    }

    // 7. 验收清单启发式：已勾选 [x] 的条目不应含明显否定/待办措辞
    for (const key of complete) {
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
        message: `档案在 twig 之外被修改（${rel}），运行 twig sync 重建基线前请确认内容应保留`,
      });
    }

    // 9. 质量命令证据：失败=error（exit code 是客观证据，且规范 §1.1 要求测试构建有真实证据）；
    //    已配置但从未执行=warn（启发式提醒，不阻断）；未配置=跳过本检查项
    const quality = new QualityService(this.repos, this.project);
    let qualityNames: string[] = [];
    try {
      qualityNames = Object.keys(quality.config().commands);
    } catch (e) {
      issues.push({ level: "warn", check: "quality", message: `请修复质量配置：${e}` });
    }
    const latest = quality.latestRun();
    const evidence = latest && quality.evidence(latest.summary);
    if (evidence && evidence.state !== "current") {
      issues.push({ level: "warn", check: "quality-evidence", message: evidence.message });
    }
    if (qualityNames.length > 0) {
      if (!latest) {
        issues.push({
          level: "warn",
          check: "quality",
          message: `已配置质量命令（${qualityNames.join("、")}）但尚未执行：运行 twig run-quality（或 twig check --with-quality）留存证据`,
        });
      } else if (!latest.ok) {
        let failed: string[] = [];
        try {
          const parsed = JSON.parse(latest.summary) as { results?: { name: string; exitCode: number | null; timedOut: boolean }[] };
          failed = (parsed.results ?? [])
            .filter((r) => r.exitCode !== 0 || r.timedOut)
            .map((r) => `${r.name}（exit ${r.exitCode ?? "未启动"}${r.timedOut ? "，超时" : ""}）`);
        } catch {
          // 摘要解析失败时退化为笼统表述
        }
        issues.push({
          level: "error",
          check: "quality",
          message: `最近一次质量执行未通过（${latest.createdAt}）：${failed.join("、") || "详见 quality_runs 记录"}；修复后重跑 twig run-quality`,
        });
      }
    }

    if (!qualityPassed && !issues.some(i => i.check === "quality" && i.level === "error")) {
      issues.push({ level: "error", check: "quality", message: "本次质量执行未通过，请修复后重跑" });
    }

    // 10. 验收清单闭环：任务级别 M/L（功能契约）存在未勾验收项=warn（完成度是启发式判断，
    //     对齐 drift/checklist-heuristic 的 warn 惯例，不阻断交接）；S 级与未知级别维持现状
    for (const key of complete) {
      const open = archive.checklistUnchecked(key).length;
      if (open === 0) continue;
      const level = archive.taskLevel(key);
      if (level === "M" || level === "L") {
        issues.push({
          level: "warn",
          check: "checklist-open",
          message: `任务级别 ${level} 的功能有 ${open} 项未勾验收项（features/${key}/验收清单.md），用 update_checklist 逐项闭环`,
        });
      }
    }

    // 11. 僵尸锁提示：持有超阈值（默认 24h，.twig.json 的 staleLockHours 可覆盖）的锁疑似持有者失联；warn 不阻断
    for (const l of new FeatureService(this.repos, this.project, this.staleLockHours).staleLocks()) {
      issues.push({
        level: "warn",
        check: "stale-lock",
        message: `主处理锁疑似僵尸锁：${l.key} 由持有 Session ${l.sessionId} 持有 ${formatHeldAge(l.heldMs)}（超过 ${this.staleLockHours} 小时未释放）。确认持有者失联后执行 twig lock release --force --key ${l.key} --session recovery，并按规范在 决策记录.md 留痕说明理由`,
      });
    }

    // 12. 仅比较明确记录的合法状态，不引入默认值或依赖推导的「排队中」。CI 空库只比较两份档案。
    const stored = new Map(this.repos.listFeatures(this.project.id).map(f => [f.key, f.status]));
    for (const key of complete) {
      const sources = [
        { label: "本地库", status: stored.get(key) },
        { label: "开发索引.md", status: indexed.get(key)?.status },
        { label: `features/${key}/当前进度.md`, status: archive.progressStatus(key) },
      ].filter(({ status }) => FEATURE_STATUSES.some(value => value === status));
      if (new Set(sources.map(source => source.status)).size < 2) continue;
      const details = sources.map(({ label, status }) => `${label}「${status}」`).join("、");
      const stage = this.project.archiveLocation === "twig" ? "" : "并暂存";
      issues.push({
        level: "warn",
        check: "status-consistency",
        message: `功能 ${key} 状态不一致：${details}。核实后用 twig update-status（MCP update_feature_status）统一状态，或手动修正档案${stage}后运行 twig sync`,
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
      evidence,
    };
    this.repos.recordHandoff(this.project.id, report.ok, JSON.stringify(report));
    return report;
  }
}
