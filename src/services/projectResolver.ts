import { existsSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { assertArchiveLocation, type Project, type ProjectFile } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { checkedPath, configuredPath, readText } from "./dataPaths.js";
import { archiveTransaction, type ArchiveWrites } from "./archiveTransaction.js";
import { twigHomePath } from "../storage/db.js";
import { archiveDir, specFilePath, migrateArchive, reconcileManagedArchives } from "./archivePaths.js";

/** 项目解析：优先显式 root 参数，否则用 cwd 在已登记项目中做最长前缀匹配。
 *  路径统一 realpath，避免 macOS /var → /private/var 符号链接导致匹配失败。 */
export class ProjectResolver {
  copied = 0;

  constructor(private repos: Repositories) {}

  resolve(rootParam?: string): { project: Project; file: ProjectFile } {
    return this.refresh(this.lookup(rootParam));
  }

  lookup(rootParam?: string): Project {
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
    return project;
  }

  byName(name: string): Project | undefined {
    const project = this.repos.getProjectByName(name);
    return project && this.refresh(project).project;
  }

  refresh(project: Project): { project: Project; file: ProjectFile } {
    const file = readProjectFile(project);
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
    validateProjectFile(file);
    validateProjectFile({ ...file, ...existing });
    return archiveTransaction(this.repos, writes => this.registerLocked(rootPath, file, existing, writes)).result;
  }

  private registerLocked(rootPath: string, file: ProjectFile, existing: Partial<ProjectFile>, writes: ArchiveWrites) {
    const root = this.repos.getProjectByRoot(rootPath) ? rootPath : realpathSync(resolve(rootPath));
    const location = assertArchiveLocation(file.archiveLocation ?? "project");
    const registered = this.repos.getProjectByRoot(root);
    if (!registered) {
      const archives = checkedPath(join(twigHomePath(), "archives"));
      const id = this.repos.nextProjectId();
      if (existsSync(archives) && readdirSync(archives).some(name => name.startsWith(id + "-"))) {
        throw new Error(`托管目录冲突：编号 ${id} 已有遗留档案，请先核对 ${archives}`);
      }
    }
    const previous = registered ?? this.repos.upsertProject(
      existing.name ?? file.name, root, existing.archiveRoot ?? file.archiveRoot,
      existing.specFile ?? file.specFile, existing.archiveLocation ?? "project",
    );
    const next = configuredProject(previous, file);
    checkedPath(archiveDir(next));
    checkedPath(specFilePath(next));
    this.copied = 0;
    if (previous.archiveLocation !== location) {
      reconcileManagedArchives(previous);
      reconcileManagedArchives(next);
      this.copied = migrateArchive(this.repos, previous, next, writes);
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

export function readProjectFile(project: Project): ProjectFile {
  if (!existsSync(project.rootPath)) throw new Error(`目录不存在：${project.rootPath}`);
  const filePath = join(project.rootPath, ".twig.json");
  const legacyPath = join(project.rootPath, ".devguard.json"); // 旧文件名，兼容读取（见下方弃用提示）
  let file: ProjectFile = {
    name: project.name,
    archiveRoot: project.archiveRoot,
    specFile: project.specFile,
    archiveLocation: project.archiveLocation,
  };
  const chosen = existsSync(checkedPath(filePath)) ? filePath : existsSync(checkedPath(legacyPath)) ? legacyPath : null;
  if (chosen) {
    if (chosen === legacyPath) {
      console.error("[twig] 弃用提示：配置文件 .devguard.json 已更名为 .twig.json，旧文件仍生效，请执行 git mv .devguard.json .twig.json 迁移。");
    }
    const data = JSON.parse(readText(chosen));
    if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("项目配置必须是 JSON 对象");
    file = { ...file, ...data };
  }
  validateProjectFile(file);
  return file;
}

export function validateProjectFile(file: ProjectFile) {
  if (file.archiveLocation !== undefined) assertArchiveLocation(file.archiveLocation);
  for (const key of ["name", "archiveRoot", "specFile"] as const) {
    const value = file[key];
    if (typeof value !== "string" || !value.trim() ||
        (key !== "name" && (isAbsolute(value) || value.split(/[\\/]/).includes("..")))) {
      throw new Error(`项目配置 ${key} 非法，请检查名称和相对路径`);
    }
  }
  const root = configuredPath(file.archiveRoot, "archiveRoot");
  const spec = configuredPath(file.specFile, "specFile");
  if (spec === root || root.startsWith(spec + "/") || spec === root + "/开发索引.md" || spec.startsWith(root + "/features/")) {
    throw new Error("规范文件与档案路径冲突，请检查相对路径");
  }
}

export function assertProjectCurrent(project: Project, warnLegacy = false) {
  const file = readProjectFile(project);
  if (file.name !== project.name || file.archiveRoot !== project.archiveRoot ||
      file.archiveLocation !== project.archiveLocation || file.specFile !== project.specFile) {
    if (warnLegacy && !existsSync(join(project.rootPath, ".twig.json"))) {
      console.error("[twig] 旧配置与登记不一致，当前按登记读取。请用 twig doctor 核对后运行 twig init");
      return;
    }
    throw new Error("配置与登记不一致，请用 twig doctor 核对后运行 twig init 并刷新协作快照");
  }
}

/** 只投影可配置字段，绝不从项目文件接收数据库 id 或仓库根。 */
export function configuredProject(project: Project, file: ProjectFile): Project {
  const { name, archiveRoot, specFile, archiveLocation = "project" } = file;
  return { ...project, name, archiveRoot, specFile, archiveLocation };
}
