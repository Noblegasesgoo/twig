import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertArchiveLocation, type Project, type ProjectFile } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { migrateArchive, reconcileManagedArchives } from "./archivePaths.js";

/** 项目解析：优先显式 root 参数，否则用 cwd 在已登记项目中做最长前缀匹配。
 *  路径统一 realpath，避免 macOS /var → /private/var 符号链接导致匹配失败。 */
export class ProjectResolver {
  copied = 0;

  constructor(private repos: Repositories) {}

  resolve(rootParam?: string): { project: Project; file: ProjectFile } {
    const cwd = realpathSync(resolve(rootParam ?? process.cwd()));
    const candidates = this.repos
      .listProjects()
      .filter((p) => {
        const rp = realpathSafe(p.rootPath); // 登记路径可能未经 realpath（如直接 upsert），统一归一后再匹配
        return cwd === rp || cwd.startsWith(rp + "/");
      })
      .sort((a, b) => b.rootPath.length - a.rootPath.length);
    const project = candidates[0];
    if (!project) {
      throw new Error(
        `当前目录未登记任何 twig 项目（cwd=${cwd}）。请在目标仓库根目录执行：twig init`,
      );
    }
    return this.refresh(project);
  }

  byName(name: string): Project | undefined {
    const project = this.repos.getProjectByName(name);
    return project && this.refresh(project).project;
  }

  refresh(project: Project): { project: Project; file: ProjectFile } {
    if (!existsSync(project.rootPath)) throw new Error(`目录不存在：${project.rootPath}`);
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
    if (file.archiveLocation !== project.archiveLocation || file.archiveRoot !== project.archiveRoot ||
        file.specFile !== project.specFile || file.name !== project.name) {
      project = this.register(project.rootPath, file);
    } else {
      reconcileManagedArchives(project);
    }
    return { project, file };
  }

  /** 登记（或更新）一个项目，返回 project。 */
  register(rootPath: string, file: ProjectFile, existing: Partial<ProjectFile> = {}): Project {
    const root = this.repos.getProjectByRoot(rootPath) ? rootPath : realpathSync(resolve(rootPath));
    const location = assertArchiveLocation(file.archiveLocation ?? "project");
    const previous = this.repos.getProjectByRoot(root) ?? this.repos.upsertProject(
      existing.name ?? file.name, root, existing.archiveRoot ?? file.archiveRoot,
      existing.specFile ?? file.specFile, existing.archiveLocation ?? "project",
    );
    this.copied = 0;
    if (previous.archiveLocation !== location) {
      const next = { ...previous, name: file.name, archiveRoot: file.archiveRoot, specFile: file.specFile, archiveLocation: location };
      reconcileManagedArchives(previous);
      reconcileManagedArchives(next);
      this.copied = migrateArchive(this.repos, previous, next);
    }
    const project = this.repos.upsertProject(file.name, root, file.archiveRoot, file.specFile, location);
    if (previous.archiveLocation === location) reconcileManagedArchives(project);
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
