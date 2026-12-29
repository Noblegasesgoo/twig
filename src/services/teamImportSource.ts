import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { assertFeatureKey, FEATURE_STATUSES, SPEC_UPGRADE_FEATURE_KEY, type Project, type SixFile, type TeamArchive } from "../domain/types.js";
import { twigHomePath } from "../storage/db.js";
import { ArchiveService, syncProgressStatus } from "./archiveService.js";
import { checkManaged, dataFile, within } from "./backupService.js";
import { checkedPath, configuredPath, pathKey, readText, snapshotRead } from "./dataPaths.js";
import { pendingConflicts } from "./merge3.js";

const select = z.union([z.strictObject({ key: z.string() }), z.strictObject({ spec: z.literal(true) })]);
type Source = { kind: "spec"; key: "workflow"; content: string }
  | ({ kind: "archive" } & Pick<TeamArchive, "key" | "title" | "status" | "documents">);

class SourceError extends Error {}
const specName = "通用开发工作流规范.md";
const config = z.object({
  name: z.string().refine(s => !!s.trim()).optional(),
  archiveRoot: z.string().optional(), specFile: z.string().optional(),
  archiveLocation: z.enum(["project", "twig"]).optional(),
});

function read(path: string, limit = 1024 * 1024) {
  const text = readText(path, limit);
  if (!text.trim() || text.includes("\0")) throw new SourceError("导入来源为空或含无效字符");
  if (pendingConflicts(text.replace(/^\uFEFF/, ""))) {
    throw new SourceError("导入来源含合并冲突标记，请先在本机核对并解决冲突");
  }
  return text;
}

function gitRoot(root: string) {
  const path = join(root, ".git");
  const git = lstatSync(path, { throwIfNoEntry: false });
  if (git?.isDirectory()) return lstatSync(join(path, "HEAD"), { throwIfNoEntry: false })?.isFile();
  // Worktree 和子模块仅检查指针格式，不访问其指向的外部 Git 目录。
  return git?.isFile() && /^gitdir: [^\r\n\0]+(?:\r?\n)?$/.test(readText(path, 64 * 1024));
}

function checkProjectBoundary(root: string, folder: string, registeredRoots?: Set<string>) {
  if (!within(checkedPath(folder), root)) throw new SourceError("个人档案路径越界");
  let current = root;
  for (const part of relative(root, folder).split(sep)) {
    if (!part) continue;
    current = join(current, part);
    if (registeredRoots?.has(pathKey(current)) ||
        [".git", ".twig.json", ".devguard.json"].some(name => lstatSync(join(current, name), { throwIfNoEntry: false }))) {
      throw new SourceError("所选档案位于另一个项目内，请核对项目根目录");
    }
  }
}

// 只按精确根目录查内存快照。仓库配置不能选择数据库 id、根目录或另一份托管档案。
function sourceProject(root: string, key?: string) {
  if (!root.trim() || /[\x00-\x1f]/.test(root)) throw new SourceError("请指定个人项目根目录");
  const rootPath = realpathSync(checkedPath(root));
  if (!lstatSync(rootPath).isDirectory()) throw new SourceError("请指定个人项目根目录");
  const local = existsSync(dataFile()) ? snapshotRead(repos => {
    const project = repos.getProjectByRoot(rootPath) ?? repos.getProjectByRoot(resolve(root));
    return { project, status: project && key ? repos.getFeature(project.id, key)?.status : undefined,
      roots: new Set(repos.listProjects().map(p => pathKey(p.rootPath))) };
  }) : undefined;
  const registered = local?.project;
  const file = [".twig.json", ".devguard.json"].map(name => checkedPath(join(rootPath, name))).find(p => existsSync(p));
  const settings = config.parse(file ? JSON.parse(read(file, 64 * 1024)) : {});
  if (!registered && !file && !gitRoot(rootPath)) throw new SourceError("未识别个人项目根目录");

  const archiveRoot = configuredPath(settings.archiveRoot ?? registered?.archiveRoot ?? "doc/development", "archiveRoot");
  const specFile = configuredPath(settings.specFile ?? registered?.specFile ?? archiveRoot + "/" + specName, "specFile");
  const archiveLocation = settings.archiveLocation ?? registered?.archiveLocation ?? "project";
  const name = settings.name ?? registered?.name ?? basename(rootPath);
  if (registered && (name !== registered.name || archiveLocation !== registered.archiveLocation ||
      archiveRoot !== configuredPath(registered.archiveRoot, "archiveRoot") ||
      specFile !== configuredPath(registered.specFile, "specFile"))) {
    throw new SourceError("个人项目配置与本机登记不一致，请先核对");
  }
  if (!registered && (archiveLocation === "twig" || (!key && basename(specFile) !== specName))) {
    throw new SourceError("托管档案或自定义规范文件名需要本机项目登记");
  }
  // 未登记时只信任固定文件名。规范不能指向索引、六件套或个人数据库目录。
  if (pathKey(specFile) === pathKey(archiveRoot + "/开发索引.md") ||
      pathKey(specFile).startsWith(pathKey(archiveRoot + "/features/")) ||
      [archiveRoot, specFile].some(p => p.split("/").some(s => /^\.twig-secrets$/i.test(s)))) {
    throw new SourceError("个人档案路径冲突");
  }
  const project: Project = { id: registered?.id ?? 0, createdAt: registered?.createdAt ?? "",
    rootPath, name, archiveRoot, specFile, archiveLocation };
  const archive = new ArchiveService(project);
  if (archiveLocation === "twig") checkManaged(project, false);
  else {
    const home = checkedPath(twigHomePath());
    if (within(home, archive.archiveDir) || within(archive.archiveDir, home) || within(archive.specPath, home)) {
      throw new SourceError("个人档案路径冲突");
    }
    checkProjectBoundary(rootPath, key ? archive.featureDir(key) : dirname(archive.specPath), local?.roots);
  }
  return { archive, status: local?.status };
}

// 与 ArchiveService 一样只读目录列，不从关联列推断 key。拒绝同名行，跳过围栏中的示例。
function indexEntry(index: string, key: string) {
  let entry: Pick<TeamArchive, "title" | "status"> | undefined;
  let fence = "";
  for (const line of index.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    if (marker) { fence = marker; continue; }
    if (!/^ {0,3}\|/.test(line)) continue;
    const [, label, folder, state] = line.split("|", 4).map(s => s.trim());
    if (folder !== "features/" + key + "/" && folder !== "`features/" + key + "/`") continue;
    if (entry) throw new SourceError("开发索引中存在重复功能");
    const status = FEATURE_STATUSES.find(value => value === state);
    const match = label.match(/^([^（(]+)(?:（(.+)）|\((.+)\))$/);
    const title = match ? match[2] ?? match[3] : label;
    if (!status || !title.trim() || (match ? match[1].trim() : label) !== key) {
      throw new SourceError("开发索引的功能标识或状态无效");
    }
    entry = { title, status };
  }
  if (!entry) throw new SourceError("开发索引中未找到指定功能");
  return entry;
}

// 与团队同步逻辑一致：可选的一级标题之后，只取第一组列表元数据，正文中的示例和历史不参与。
function progressStatus(progress: string) {
  let first = true, status: string | undefined;
  for (const line of progress.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
    if (!line.trim()) continue;
    const heading = first && /^ {0,3}#[ \t]/.test(line);
    first = false;
    if (heading) continue;
    const field = line.match(/^ {0,3}[-*][ \t]+([^:： \t][^:：]*)[:：][ \t]*([^\r\n]*)$/);
    if (!field) break;
    if (field[1].trim() !== "当前状态") continue;
    if (status !== undefined) return undefined;
    status = field[2];
  }
  return status;
}

export function readImportSource(root: string, selection: z.infer<typeof select>): Source {
  try {
    const input = select.parse(selection);
    const key = "key" in input ? input.key : undefined;
    if (key !== undefined) assertFeatureKey(key);
    if (key === SPEC_UPGRADE_FEATURE_KEY) throw new SourceError("规范升级记录不是功能档案");
    const { archive, status: registeredStatus } = sourceProject(root, key);
    if (!key) return { kind: "spec", key: "workflow", content: read(archive.specPath) };

    const { title, status } = indexEntry(read(archive.indexFile), key);
    if (!readdirSync(checkedPath(archive.featuresDir)).includes(key)) throw new SourceError("未找到同名功能目录");
    const file = (name: SixFile) => read(join(archive.featureDir(key), name));
    const progress = file("当前进度.md");
    if (progressStatus(progress) !== status || progress !== syncProgressStatus(progress, status) ||
        (registeredStatus !== undefined && registeredStatus !== status)) {
      throw new SourceError("请核对开发索引、当前进度页首和本机登记的功能状态");
    }
    const documents = {
      progress, requirements: file("需求与方案.md"), contract: file("功能契约.md"),
      decisions: file("决策记录.md"), checklist: file("验收清单.md"), sessions: file("会话记录.md"),
    };
    return { kind: "archive", key, title, status, documents };
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError("无法安全读取个人项目，请检查配置、索引、档案完整性、文件大小及链接");
  }
}
