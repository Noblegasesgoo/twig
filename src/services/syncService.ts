import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Feature, Project } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { archiveBase } from "./archivePaths.js";
import { ArchiveService } from "./archiveService.js";
import { sameFilePath } from "./dataPaths.js";

export function sha1(content: string): string {
  return createHash("sha1").update(content, "utf8").digest("hex");
}

/** 反向同步：把档案文件的当前哈希建立/更新为基线，供漂移检测比对。
 *  路径键相对「档案根」（project 模式 = 仓库根；twig 模式 = ~/.twig/archives/<id>-<slug>），与存储位置无关。 */
export class SyncService {
  constructor(
    private repos: Repositories,
    private project: Project,
  ) {}

  /** 与档案浏览共用扫描规则，另含可能位于 archiveRoot 外的独立规范。 */
  private files(): string[] {
    const archive = new ArchiveService(this.project);
    const base = archive.baseDir;
    const files = archive.listArchiveFiles().map(rel => join(base, rel));
    const spec = archive.existingSpecPath();
    if (spec) {
      const index = files.findIndex(file => sameFilePath(file, spec));
      if (index < 0) files.push(spec);
      else files[index] = spec;
    }
    return files;
  }

  /** 钩子只记录该提交相对第一父提交发生变化的档案对象，不读取未提交的工作区正文。 */
  scanCommitted() {
    const { rootPath, archiveRoot, specFile, archiveLocation, id } = this.project;
    if (archiveLocation === "twig") return { scanned: 0, changed: 0, unchanged: 0 };
    const git = (...args: string[]) => execFileSync("git", ["--literal-pathspecs", "-C", rootPath, ...args],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    return this.repos.transaction(() => {
      const [head, parent] = git("rev-list", "--parents", "-1", "HEAD").trim().split(" ");
      const files = git("diff-tree", "--root", "--no-commit-id", "--no-renames", "--relative", "-r", "-z",
        "--diff-filter=AM", "--name-only", ...(parent ? [parent] : []), head, "--", archiveRoot, specFile)
        .split("\0").filter(path => path && (path.endsWith(".md") || path === specFile));
      let changed = 0;
      for (const rel of files) {
        const hash = sha1(git("cat-file", "blob", head + ":./" + rel));
        if (this.repos.getFileHash(id, rel) !== hash) changed++;
        this.repos.upsertFileHash(id, rel, hash);
      }
      return { scanned: files.length, changed, unchanged: files.length - changed };
    });
  }

  scan(): { scanned: number; changed: number; unchanged: number } {
    const files = this.files();
    let changed = 0;
    let unchanged = 0;
    for (const abs of files) {
      const rel = relative(archiveBase(this.project), abs);
      const hash = sha1(readFileSync(abs, "utf8"));
      if (this.repos.getFileHash(this.project.id, rel) === hash) {
        unchanged++;
      } else {
        changed++;
      }
      this.repos.upsertFileHash(this.project.id, rel, hash);
    }
    return { scanned: files.length, changed, unchanged };
  }

  /** 调用方持有写事务。已有的手工漂移必须留给用户核对，不能顺带确认。 */
  writeFeature(feature: Feature, stage = true, updateTitle = false) {
    const archive = new ArchiveService(this.project);
    // 未开工的排队任务留在库内，避免在其他功能的工作分支上新建档案。
    if (!stage && !existsSync(archive.featureDir(feature.key))) return;
    archive.initFeature(feature.key, feature.title, {
      state: feature, stage, updateTitle,
      record: (path, before) => {
        const rel = relative(archive.baseDir, path);
        const hash = this.repos.getFileHash(this.project.id, rel);
        if (before !== undefined && hash !== undefined && sha1(before) !== hash) return;
        this.recordFile(path);
      },
    });
  }

  /** 供写入穿透调用：单个文件写入后立即刷新基线。 */
  recordFile(absPath: string): void {
    const rel = relative(archiveBase(this.project), absPath);
    this.repos.upsertFileHash(this.project.id, rel, sha1(readFileSync(absPath, "utf8")));
  }

  /** 漂移检测：返回"有基线但当前内容不一致"的相对路径（无基线的文件不算漂移）。 */
  findDrift(): string[] {
    const drift: string[] = [];
    for (const abs of this.files()) {
      const rel = relative(archiveBase(this.project), abs);
      const baseline = this.repos.getFileHash(this.project.id, rel);
      if (baseline === undefined) continue; // 从未建基线，不算漂移
      if (sha1(readFileSync(abs, "utf8")) !== baseline) drift.push(rel);
    }
    return drift;
  }
}
