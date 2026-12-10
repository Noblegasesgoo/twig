import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
