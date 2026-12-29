import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Repositories } from "../storage/repositories.js";
import { checkedPath, readText } from "./dataPaths.js";

export class ArchiveConflictError extends Error {}
type Change = { path: string; before?: string; after: string };

export function readOptional(path: string) {
  return existsSync(checkedPath(path)) ? readText(path) : undefined;
}

// 原文件只在临时文件写完、重新核对快照后替换。新文件以独占方式发布。
function publish({ path, before, after }: Change) {
  const tmp = path + "." + randomUUID() + ".tmp";
  checkedPath(path);
  try {
    writeFileSync(tmp, after, { flag: "wx", mode: before === undefined ? undefined : statSync(path).mode });
    if (readOptional(path) !== before) throw new ArchiveConflictError("档案已变化，请先核对：" + path);
    if (before === undefined) linkSync(tmp, path);
    else renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 仅撤回本次成功发布、且发布后没有被别人编辑的文件。包含 SQLite 提交失败路径。 */
export class ArchiveWrites {
  private changes: Change[] = [];
  private dirs = new Set<string>();

  write(path: string, before: string | undefined, after: string) {
    checkedPath(path);
    for (let dir = dirname(path); !existsSync(dir); dir = dirname(dir)) this.dirs.add(dir);
    mkdirSync(dirname(path), { recursive: true });
    const change = { path, before, after };
    publish(change);
    this.changes.push(change);
  }

  paths() {
    return [...new Set(this.changes.map(c => c.path))];
  }

  verify() {
    // 同一路径可能先新建模板再追加，提交时只核验最后一次发布。
    for (const [path, after] of new Map(this.changes.map(c => [c.path, c.after]))) {
      if (readOptional(path) !== after) throw new ArchiveConflictError("提交前档案已变化：" + path);
    }
  }

  rollback(error: unknown): never {
    const conflicts: string[] = [];
    for (const { path, before, after } of this.changes.reverse()) {
      try {
        if (readOptional(path) !== after) throw new Error();
        if (before === undefined) rmSync(path);
        else publish({ path, before: after, after: before });
      } catch {
        conflicts.push(path);
      }
    }
    for (const dir of [...this.dirs].sort((a, b) => b.length - a.length)) {
      try { rmdirSync(checkedPath(dir)); } catch { /* 保留非空目录 */ }
    }
    if (conflicts.length) throw new Error(`${error}。回滚时档案已变化或不可写，请核对：${conflicts.join("、")}`);
    throw error;
  }
}

export function archiveTransaction<T>(repos: Repositories, run: (writes: ArchiveWrites) => T) {
  const writes = new ArchiveWrites();
  try {
    const result = repos.transaction(() => {
      const value = run(writes);
      writes.verify();
      return value;
    });
    return { result, paths: writes.paths() };
  } catch (error) {
    return writes.rollback(error);
  }
}
