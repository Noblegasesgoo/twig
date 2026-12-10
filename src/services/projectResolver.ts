import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertArchiveLocation, type Project, type ProjectFile } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { reconcileManagedArchives } from "./archivePaths.js";

/** 项目解析：优先显式 root 参数，否则用 cwd 在已登记项目中做最长前缀匹配。
 *  路径统一 realpath，避免 macOS /var → /private/var 符号链接导致匹配失败。 */
export class ProjectResolver {  constructor(private repos: Repositories) {}

  resolve(rootParam?: string): { project: Project; file: ProjectFile } {
    const cwd = realpathSync(resolve(rootParam ?? process.cwd()));
    const candidates = this.repos
      .listProjects()
      .filter((p) => {
        const rp = realpathSafe(p.rootPath); // 登记路径可能未经 realpath（如直接 upsert），统一归一后再匹配
        return cwd === rp || cwd.startsWith(rp + "/");
      })
      .sort((a, b) => b.rootPath.length - a.rootPath.length);
    let project = candidates[0];
    if (!project) {
      throw new Error(
        `当前目录未登记任何 twig 项目（cwd=${cwd}）。请在目标仓库根目录执行：twig init`,
      );
    }
    const filePath = join(project.rootPath, ".twig.json");
    const legacyPath = join(project.rootPath, ".devguard.json"); // 旧文件名，兼容读取（见下方弃用提示）
    let file: ProjectFile = {
      name: project.name,
      archiveRoot: project.archiveRoot,
      specFile: project.specFile,
      archiveLocation: project.archiveLocation,
    };
    const chosen = existsSync(filePath) ? filePath : existsSync(legacyPath) ? legacyPath : null;
    if (chosen) {
      if (chosen === legacyPath) {
        console.error("[twig] 弃用提示：配置文件 .devguard.json 已更名为 .twig.json，旧文件仍生效，请执行 git mv .devguard.json .twig.json 迁移。");
      }
      file = { ...file, ...(JSON.parse(readFileSync(chosen, "utf8")) as Partial<ProjectFile>) };
    }
    if (file.archiveLocation !== undefined) assertArchiveLocation(file.archiveLocation);
    // .twig.json 手改存储位置后，懒同步回库（status/--all/看板等直接 listProjects 的入口以库为准）
    if (file.archiveLocation && file.archiveLocation !== project.archiveLocation) {
      project = this.repos.upsertProject(file.name, project.rootPath, file.archiveRoot, file.specFile, file.archiveLocation);
    }
    reconcileManagedArchives(project); // 改名遗留的旧 slug 托管档案目录并入当前（幂等，可修复存量孤儿档案）
    return { project, file };
  }

  /** 登记（或更新）一个项目，返回 project。 */
  register(rootPath: string, file: ProjectFile): Project {
    const project = this.repos.upsertProject(
      file.name,
      realpathSync(resolve(rootPath)),
      file.archiveRoot,
      file.specFile,
      file.archiveLocation ?? "project",
    );
    reconcileManagedArchives(project); // 项目改名（init --name / 目录改名后重跑 init）时迁移旧 slug 托管档案
    return project;
  }
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p; // 路径已不存在（仓库被移走/删除）时退回原值，交给后续「未登记」报错
  }
}
