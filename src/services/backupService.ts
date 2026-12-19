import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { Project } from "../domain/types.js";
import { schemaVersion, twigHomePath } from "../storage/db.js";
import type { Repositories } from "../storage/repositories.js";
import { packageVersion } from "../version.js";
import { archiveBase, archiveDir, archiveSlug, specFilePath } from "./archivePaths.js";
import { checkLayout, checksum, encode, validate, type Manifest } from "./backupFormat.js";
import { checkedPath, configuredPath, maxBytes, pathKey, readText, relativeName, sameFilePath, snapshotRead } from "./dataPaths.js";
import { ProjectResolver, readProjectFile } from "./projectResolver.js";
import { StagedFiles } from "./stagedFiles.js";

export function within(path: string, base: string) {
  return pathKey(path) === pathKey(base) || pathKey(path).startsWith(pathKey(base + sep));
}

export function checkManaged(project: Project, creating: boolean) {
  const dir = checkedPath(join(twigHomePath(), "archives"));
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(project.id + "-") && (creating || name !== archiveSlug(project))) {
      throw new Error(`托管目录冲突，请先核对：${join(dir, name)}`);
    }
  }
}

export function collectFiles(project: Project) {
  checkLayout(project);
  const base = checkedPath(archiveBase(project));
  const spec = checkedPath(specFilePath(project));
  const files: Manifest["files"] = [];
  let remaining = maxBytes;
  function add(path: string) {
    const content = readText(join(base, path), remaining);
    remaining -= Buffer.byteLength(content);
    files.push({ path, content });
    if (files.length > 20000) throw new Error("备份文件过多");
  }
  function walk(path: string) {
    const dir = checkedPath(join(base, relativeName(path)));
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      if (/^(?:\.git|\.cache|node_modules|\.env.*|\.DS_Store)$/i.test(name)) continue;
      const child = path + "/" + name;
      const file = join(dir, name);
      const st = lstatSync(file);
      if (st.isSymbolicLink()) throw new Error(`拒绝链接：${child}`);
      if (st.isDirectory()) walk(child);
      else if (child.endsWith(".md") && !sameFilePath(file, spec)) add(relativeName(child));
    }
  }
  walk(project.archiveRoot);
  if (existsSync(spec)) add(project.specFile);
  return files;
}

export function dataFile() {
  const file = checkedPath(join(twigHomePath(), "twig.db"));
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = checkedPath(file + suffix);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1 || !existsSync(file))) throw new Error(`数据库路径冲突：${path}`);
  }
  return file;
}

function capture(repos: Repositories, root?: string) {
  repos.checkIntegrity();
  const registered = new ProjectResolver(repos).lookup(root);
  for (const path of [".twig.json", ".devguard.json"]) checkedPath(join(registered.rootPath, path));
  const config = readProjectFile(registered);
  if (config.name !== registered.name || config.archiveRoot !== registered.archiveRoot ||
      config.archiveLocation !== registered.archiveLocation || config.specFile !== registered.specFile) {
    throw new Error("配置与登记不一致，请核对后再备份");
  }
  const project = { ...registered, archiveRoot: configuredPath(registered.archiveRoot, "archiveRoot"),
    specFile: configuredPath(registered.specFile, "specFile") };
  const { name, archiveLocation, archiveRoot, specFile, createdAt } = project;
  if (archiveLocation === "twig") checkManaged(project, false);
  checkLayout(project);
  const dir = checkedPath(archiveDir(project));
  const spec = checkedPath(specFilePath(project));
  const home = checkedPath(twigHomePath());
  if (archiveLocation === "project" && (within(home, dir) || within(dir, home) || within(spec, home))) {
    throw new Error(`项目档案与数据目录重叠：${dir}`);
  }
  for (const other of repos.listProjects()) {
    if (other.id === project.id) continue;
    const path = existsSync(other.rootPath) ? realpathSync(other.rootPath) : other.rootPath;
    if (within(path, dir) || within(dir, archiveDir(other)) || within(spec, archiveDir(other)) ||
        within(specFilePath(other), dir) || pathKey(specFilePath(other)) === pathKey(spec) ||
        (within(path, project.rootPath) && (within(dir, path) || within(spec, path)))) {
      throw new Error(`档案范围与其他项目重叠：${dir}`);
    }
  }
  const files = collectFiles(project);
  const records = repos.projectRecords(project.id);
  return { project, manifest: validate({ format: "twig-project/1", version: packageVersion(), schema: schemaVersion,
    project: { name, archiveLocation, archiveRoot, specFile, createdAt }, files, records }) };
}

export function backup(root?: string, output?: string, active?: Repositories) {
  const stamp = () => active ? "" : ["", "-wal"].map(suffix => {
    const st = lstatSync(dataFile() + suffix, { bigint: true, throwIfNoEntry: false });
    return st && `${st.ino}:${st.size}:${st.ctimeNs}`;
  }).join("/");
  const initial = stamp();
  const read = () => active ? capture(active, root) : snapshotRead(repos => capture(repos, root));
  const { project, manifest } = read();
  const raw = encode(manifest);
  const file = output === undefined ? undefined : checkedPath(output);
  if (file && (within(file, checkedPath(archiveDir(project))) || within(file, checkedPath(twigHomePath())) ||
      file.split(sep).some(part => part.toLowerCase() === ".git") ||
      [specFilePath(project), join(project.rootPath, ".twig.json"), join(project.rootPath, ".devguard.json")]
        .some(p => pathKey(file) === pathKey(checkedPath(p))))) throw new Error("输出不能位于档案、配置、Git 或数据目录");
  if (file && existsSync(file)) throw new Error(`输出已存在：${file}`);
  if (encode(read().manifest) !== raw || initial !== stamp()) throw new Error("项目数据正在变化，请暂停写入后重试");
  if (file) {
    const staged = new StagedFiles();
    try {
      staged.add(file, raw);
      staged.publish();
    } catch (e) {
      staged.rollback();
      throw e;
    }
  }
  return { dryRun: !file, project: project.name, output: file, files: manifest.files.length,
    bytes: Buffer.byteLength(raw), sha256: checksum(manifest), warning: "可能含私有项目记录，不含源码、Git、活动锁和质量命令" };
}
