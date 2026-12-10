import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ArchiveLocation, Project } from "../domain/types.js";
import { twigHome } from "../storage/db.js";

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
  return location === "twig" ? join(twigHome(), "archives", archiveSlug(project)) : project.rootPath;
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
export function reconcileManagedArchives(project: Project): ArchiveReconcile | null {
  if (project.archiveLocation !== "twig") return null;
  const archivesRoot = join(twigHome(), "archives");
  if (!existsSync(archivesRoot)) return null;
  const current = archiveSlug(project);
  const stale = readdirSync(archivesRoot)
    .filter((name) => name.startsWith(`${project.id}-`) && name !== current)
    .filter((name) => statSync(join(archivesRoot, name)).isDirectory())
    .sort();
  if (stale.length === 0) return null;
  const currentDir = join(archivesRoot, current);
  const result: ArchiveReconcile = { mergedFrom: [], moved: 0, leftBehind: 0 };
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
    if (statSync(s).isDirectory()) {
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
    if (statSync(p).isDirectory()) pruneEmptyDirs(p);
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
    n += statSync(p).isDirectory() ? countFiles(p) : 1;
  }
  return n;
}
