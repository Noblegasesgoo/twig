import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import type { Repositories } from "../storage/repositories.js";
import type { ArchiveLocation, Project } from "../domain/types.js";
import { archiveTransaction, readOptional, type ArchiveWrites } from "./archiveTransaction.js";
import { checkedPath } from "./dataPaths.js";
import { twigHomePath } from "../storage/db.js";

/**
 * 档案路径解析：archiveRoot/specFile 始终是「相对档案根」的路径，两种存储位置只换根目录——
 * project 模式根 = 仓库根（档案随 Git 走）；
 * twig 模式根 = ~/.twig/archives/<id>-<slug>/（twig 集中托管，不进仓库）。
 * 因此同步基线键（相对档案根）在切换位置后保持不变，file_sync 记录无需迁移。
 */

/** 项目 twig 托管目录的稳定 slug：<id>-<净化名>。id 随 ~/.twig 备份/恢复整体迁移，跨机不变。 */
export function archiveSlug(project: Project): string {
  const slug = project.name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${project.id}-${slug || "project"}`;
}

/** 指定存储位置下的档案根（绝对路径）。 */
export function archiveBaseFor(project: Project, location: ArchiveLocation): string {
  return location === "twig" ? join(twigHomePath(), "archives", archiveSlug(project)) : project.rootPath;
}

/** 当前生效存储位置下的档案根（绝对路径）。 */
export function archiveBase(project: Project): string {
  return archiveBaseFor(project, project.archiveLocation);
}

/** 指定存储位置下的档案目录（archiveRoot 下全部六件套/索引所在）。 */
export function archiveDirFor(project: Project, location: ArchiveLocation): string {
  return join(archiveBaseFor(project, location), project.archiveRoot);
}

/** 当前生效的档案目录（绝对路径）。 */
export function archiveDir(project: Project): string {
  return archiveDirFor(project, project.archiveLocation);
}

/** 当前生效的规范文件绝对路径。 */
export function specFilePath(project: Project): string {
  return join(archiveBase(project), project.specFile);
}

/** 档案相对路径（相对档案根，即同步基线键与看板文件 API 使用的路径形态）。 */
export function archiveRel(project: Project, absPath: string): string {
  return relative(archiveBase(project), absPath);
}

/**
 * 存储位置切换迁移：把 fromDir 下的 .md 递归复制到 toDir，目标已存在的文件一律保留。
 * 只增不覆盖，绝不动旧位置的文件（删除/清理由开发者自行决定）。返回复制的文件数。
 */
export function copyMissingArchiveFiles(fromDir: string, toDir: string): number {
  if (!existsSync(fromDir)) return 0;
  let copied = 0;
  const walk = (from: string, to: string) => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      const src = join(from, name);
      const dst = join(to, name);
      if (statSync(src).isDirectory()) {
        walk(src, dst);
      } else if (name.endsWith(".md") && !existsSync(dst)) {
        writeFileSync(dst, readFileSync(src));
        copied++;
      }
    }
  };
  walk(fromDir, toDir);
  return copied;
}

/** 切换位置前先比较所有成对文件。只覆盖上次复制后未动的目标，冲突时整批停止。
 * file_sync 会随日常编辑刷新，不能充当两份档案上次一致时的基线。 */
export function planArchiveMigration(repos: Repositories, from: Project, to: Project) {
  const baseline = repos.archiveCopies(from.id);
  const copies = new Map<string, string>();
  const writes = new Map<string, string>();
  const snapshots = new Map<string, string | undefined>();
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  function checkPath(base: string, path: string) {
    const parts = relative(base, path).split(sep);
    if (lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`拒绝迁移链接目录：${base}`);
    let current = base;
    for (const part of parts) {
      current = join(current, part);
      if (part === ".." || lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`拒绝迁移越界或链接档案：${path}`);
      }
    }
  }
  function plan(src: string, dst: string) {
    checkPath(archiveBase(from), src);
    checkPath(archiveBase(to), dst);
    if (!existsSync(src)) return;
    const key = archiveRel(to, dst);
    const original = readOptional(src)!;
    const before = readOptional(dst);
    if (snapshots.has(dst)) throw new Error("档案迁移目标重复：" + dst);
    snapshots.set(src, original);
    snapshots.set(dst, before);
    const source = hash(original);
    if (before !== undefined) {
      const target = hash(before);
      if (source === target) {
        copies.set(key, source);
        return;
      }
      if (source === baseline.get(key)) return; // 仅目标有新编辑，保留原共同基线
      if (target !== baseline.get(key)) {
        throw new Error(`档案迁移冲突：两侧均有修改或缺少共同基线，已保留两份，请人工合并后重试：${src} 与 ${dst}`);
      }
    }
    writes.set(dst, src);
    copies.set(key, source);
  }
  function visit(dir: string) {
    checkPath(archiveBase(from), dir);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error("拒绝迁移链接档案：" + path);
      if (entry.isDirectory()) visit(path);
      else if (entry.name.endsWith(".md") && path !== specFilePath(from)) {
        plan(path, join(archiveDir(to), relative(archiveDir(from), path)));
      }
    }
  }
  visit(archiveDir(from));
  plan(specFilePath(from), specFilePath(to));
  return { writes, copies, snapshots };
}

export function migrateArchive(repos: Repositories, from: Project, to: Project, journal?: ArchiveWrites): number {
  if (!journal) return archiveTransaction(repos, writes => migrateArchive(repos, from, to, writes)).result;
  const { writes, copies, snapshots } = planArchiveMigration(repos, from, to);
  const verify = (path: string) => {
    if (readOptional(path) !== snapshots.get(path)) throw new Error("迁移期间档案已变化，请重新核对：" + path);
  };
  for (const [dst, src] of writes) {
    verify(src);
    const content = snapshots.get(src)!;
    journal.write(dst, snapshots.get(dst), content);
    snapshots.set(dst, content);
  }
  for (const path of snapshots.keys()) verify(path);
  repos.recordArchiveCopies(from.id, copies);
  return writes.size;
}

/** 托管档案对齐结果：项目改名遗留的旧 slug 目录并入当前 slug 目录。 */
export interface ArchiveReconcile {
  /** 被并入的遗留 slug 目录（绝对路径）。 */
  mergedFrom: string[];
  /** 迁入当前目录的文件数。 */
  moved: number;
  /** 目标已有而保留未覆盖、仍留在旧目录的文件数。 */
  leftBehind: number;
}

/**
 * 项目改名后对齐托管档案：twig 模式下，~/.twig/archives/ 下同属本项目 id 但不是当前 slug 的
 * 遗留目录（改名前的旧 slug），并入当前 slug 目录——目标已有文件一律保留不覆盖，只增不丢；
 * 当前目录不存在且遗留目录仅一个时直接整目录改名（零拷贝）。
 * 目录名带 id 前缀：id 由库自增、同库不重用，因此 `<id>-*` 目录必然属于本项目（含其改名前身份），
 * 且本函数幂等——正常状态下无遗留目录，返回 null 不做任何事。
 * 幂等顺带修复「库已改名、档案目录仍是旧 slug」的存量孤儿档案：任意命令 resolve 时自动并回。
 * project 模式或无遗留目录返回 null。
 */
export function oldArchiveDirs(project: Project): string[] {
  const root = checkedPath(join(twigHomePath(), "archives"));
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter(name => name.startsWith(`${project.id}-`) && name !== archiveSlug(project))
    .filter(name => lstatSync(checkedPath(join(root, name))).isDirectory())
    .sort();
}

export function reconcileManagedArchives(project: Project): ArchiveReconcile | null {
  if (project.archiveLocation !== "twig") return null;
  const archivesRoot = checkedPath(join(twigHomePath(), "archives"));
  if (!existsSync(archivesRoot)) return null;
  const current = archiveSlug(project);
  const stale = oldArchiveDirs(project);
  if (stale.length === 0) return null;
  const currentDir = join(archivesRoot, current);
  // 先核对所有源和目标，再移动第一份文件。目录重命名也不能带入链接。
  const inspect = (path: string) => {
    const st = lstatSync(checkedPath(path));
    if (st.isDirectory()) {
      for (const name of readdirSync(path)) inspect(join(path, name));
    } else if (!st.isFile() || st.nlink !== 1) throw new Error("拒绝合并链接或非常规文件：" + path);
  };
  if (existsSync(checkedPath(currentDir))) inspect(currentDir);
  for (const name of stale) inspect(join(archivesRoot, name));
  const result: ArchiveReconcile = { mergedFrom: [], moved: 0, leftBehind: 0 };
  // 不区分大小写的卷中两个拼写可能指向同一目录，禁止递归并入自身。
  if (existsSync(currentDir)) {
    const target = statSync(currentDir);
    const alias = stale.findIndex(name => {
      const old = statSync(join(archivesRoot, name));
      return old.dev === target.dev && old.ino === target.ino;
    });
    if (alias >= 0) {
      const from = join(archivesRoot, stale.splice(alias, 1)[0]);
      renameSync(from, currentDir);
      result.mergedFrom.push(from);
      if (!stale.length) return result;
    }
  }
  if (!existsSync(currentDir) && stale.length === 1) {
    const from = join(archivesRoot, stale[0]);
    renameSync(from, currentDir);
    result.mergedFrom.push(from);
    result.moved = countFiles(currentDir);
    console.error(`[twig] 项目「${project.name}」改名：托管档案已从 ${stale[0]} 整体迁至 ${current}（${result.moved} 个文件）。`);
    return result;
  }
  mkdirSync(currentDir, { recursive: true });
  for (const name of stale) {
    const from = join(archivesRoot, name);
    mergeDir(from, currentDir, result);
    result.mergedFrom.push(from);
    pruneEmptyDirs(from);
  }
  console.error(
    `[twig] 项目「${project.name}」改名：${stale.length} 个旧 slug 托管档案目录已并入 ${current}` +
      `（迁入 ${result.moved} 个文件，${result.leftBehind} 个目标已有文件保留在旧目录未覆盖）。`,
  );
  return result;
}

/** 把 src 目录树并入 dst：dst 已有文件保留不覆盖，其余整体 rename 迁入（只增不丢）。 */
function mergeDir(src: string, dst: string, acc: ArchiveReconcile): void {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    const s = join(src, name);
    const d = join(dst, name);
    if (lstatSync(checkedPath(s)).isDirectory()) {
      mergeDir(s, d, acc);
    } else if (existsSync(d)) {
      acc.leftBehind++;
    } else {
      renameSync(s, d);
      acc.moved++;
    }
  }
}

/** 自底向上删除已搬空的目录；仍含未覆盖保留文件的目录原样保留。 */
function pruneEmptyDirs(dir: string): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (lstatSync(checkedPath(p)).isDirectory()) pruneEmptyDirs(p);
  }
  try {
    rmdirSync(dir);
  } catch {
    // 非空则保留
  }
}

function countFiles(dir: string): number {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    n += lstatSync(checkedPath(p)).isDirectory() ? countFiles(p) : 1;
  }
  return n;
}
