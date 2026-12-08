import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Project } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";

export function sha1(content: string): string {
  return createHash("sha1").update(content, "utf8").digest("hex");
}

/** 反向同步：把仓库档案文件的当前哈希建立/更新为基线，供漂移检测比对。 */
export class SyncService {
  constructor(
    private repos: Repositories,
    private project: Project,
  ) {}

  /** 扫描 archiveRoot 下全部 .md，返回同步统计。外部修改过的文件会被重新建基线并计入 changed。 */
  scan(): { scanned: number; changed: number; unchanged: number } {
    const archiveDir = join(this.project.rootPath, this.project.archiveRoot);
    const files = listMarkdown(archiveDir);
    let changed = 0;
    let unchanged = 0;
    for (const abs of files) {
      const rel = relative(this.project.rootPath, abs);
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

  /** 供写入穿透调用：单个文件写入后立即刷新基线。 */
  recordFile(absPath: string): void {
    const rel = relative(this.project.rootPath, absPath);
    this.repos.upsertFileHash(this.project.id, rel, sha1(readFileSync(absPath, "utf8")));
  }

  /** 漂移检测：返回"有基线但当前内容不一致"的相对路径（无基线的文件不算漂移）。 */
  findDrift(): string[] {
    const archiveDir = join(this.project.rootPath, this.project.archiveRoot);
    const files = listMarkdown(archiveDir);
    const drift: string[] = [];
    for (const abs of files) {
      const rel = relative(this.project.rootPath, abs);
      const baseline = this.repos.getFileHash(this.project.id, rel);
      if (baseline === undefined) continue; // 从未建基线，不算漂移
      if (sha1(readFileSync(abs, "utf8")) !== baseline) drift.push(rel);
    }
    return drift;
  }
}

function listMarkdown(dir: string): string[] {
  if (!exists(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.endsWith(".md")) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}
