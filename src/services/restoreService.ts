import { existsSync, lstatSync } from "node:fs";
import { join, sep } from "node:path";
import type { Project } from "../domain/types.js";
import { openExistingDb, openMemoryDb, twigHomePath } from "../storage/db.js";
import { Repositories } from "../storage/repositories.js";
import { archiveBase, specFilePath } from "./archivePaths.js";
import { decode, portableHistory, type Manifest } from "./backupFormat.js";
import { checkManaged, collectFiles, dataFile, within } from "./backupService.js";
import { checkedPath, configuredPath, pathKey, readText, snapshotRead } from "./dataPaths.js";
import { StagedFiles } from "./stagedFiles.js";

function prepare(data: Manifest, rootPath: string, repos?: Repositories) {
  repos?.checkIntegrity();
  for (const other of repos?.listProjects() ?? []) {
    if (other.name === data.project.name || within(rootPath, other.rootPath) || within(other.rootPath, rootPath)) {
      throw new Error(`项目名称或目录冲突：${other.name} (${other.rootPath})`);
    }
  }
  const project: Project = { ...data.project, rootPath, id: repos?.nextProjectId() ?? 1 };
  checkManaged(project, true);
  const base = checkedPath(archiveBase(project));
  const { name, archiveRoot, specFile, archiveLocation } = project;
  const config = { name, archiveRoot, specFile, archiveLocation };
  const writes = new Map<string, string>();
  const conflict = (path: string) => { throw new Error(`目标已有不同内容：${path}`); };
  const legacy = checkedPath(join(rootPath, ".devguard.json"));
  if (existsSync(legacy)) conflict(legacy);
  const target = checkedPath(join(rootPath, ".twig.json"));
  let registration = project;
  if (existsSync(target)) {
    const existing = JSON.parse(readText(target));
    if (!existing || existing.name !== name || (existing.archiveLocation === undefined ? "project" : existing.archiveLocation) !== archiveLocation ||
        configuredPath(existing.archiveRoot, "archiveRoot") !== archiveRoot ||
        configuredPath(existing.specFile, "specFile") !== specFile) conflict(target);
    // 保留克隆中的等价写法，使登记与配置逐字一致，包和同步基线仍用规范路径。
    registration = { ...project, archiveRoot: existing.archiveRoot, specFile: existing.specFile };
  } else writes.set(target, JSON.stringify(config, null, 2) + "\n");

  const files = new Map(data.files.map(f => [f.path, f.content]));
  for (const f of collectFiles(project)) {
    if (files.get(f.path) !== f.content) conflict(join(base, f.path));
  }
  for (const [path, content] of files) {
    const file = checkedPath(join(base, path));
    if (!existsSync(file)) writes.set(file, content);
    else if (readText(file) !== content) conflict(file);
  }
  return { project: registration, writes, base };
}

export function restore(input: string, root: string, dryRun: boolean) {
  if (!root || typeof root !== "string" || !root.trim()) throw new Error("必须显式指定目标目录");
  const rootPath = checkedPath(root);
  const home = checkedPath(twigHomePath());
  if (within(rootPath, home) || within(home, rootPath) || rootPath.split(sep).some(p => pathKey(p) === ".git") ||
      (existsSync(rootPath) && !lstatSync(rootPath).isDirectory())) throw new Error(`目标目录不安全：${rootPath}`);
  const data = decode(readText(input));
  const file = dataFile();
  const existing = existsSync(file);
  const plan = existing ? snapshotRead(repos => prepare(data, rootPath, repos)) : prepare(data, rootPath);
  const { project, writes, base } = plan;
  portableHistory(data.records, specFilePath(project));

  // 使用同一套参数化写入，在内存中检查唯一约束、关联和历史完整性。新库可直接发布该镜像。
  const memory = openMemoryDb();
  let fresh: Buffer | undefined;
  try {
    const scratch = new Repositories(memory);
    scratch.insertProject({ ...project, id: 1 }, data.records);
    scratch.checkIntegrity();
    if (!existing && !dryRun) fresh = memory.serialize();
  } finally { memory.close(); }

  const result = { dryRun, project, base, files: data.files.map(f => f.path), create: [...writes.keys()],
    warning: "只恢复 twig 记录。请核对 Git、质量配置与档案漂移，重新验证和交接" };
  if (dryRun) return result;

  const staged = new StagedFiles();
  let committed = false;
  function apply(repos?: Repositories) {
    const current = prepare(data, rootPath, repos);
    if (current.project.id !== project.id || current.project.archiveRoot !== project.archiveRoot ||
        current.project.specFile !== project.specFile || JSON.stringify([...current.writes]) !== JSON.stringify([...writes])) {
      throw new Error("目标项目或文件发生变化，请重新预检");
    }
    repos?.insertProject(project, data.records);
    for (const [path, content] of writes) staged.add(path, content);
    if (fresh) staged.add(file, fresh);
    staged.publish();
  }
  try {
    if (dataFile() !== file || existsSync(file) !== existing) throw new Error("目标数据库发生变化，请重新预检");
    if (existing) {
      const db = openExistingDb(file);
      try {
        const repos = new Repositories(db);
        repos.transaction(() => apply(repos));
        committed = true;
      } finally { db.close(); }
    } else apply();
  } catch (e) {
    if (!committed) staged.rollback();
    throw e;
  }
  return result;
}
