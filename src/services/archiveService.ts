import { randomUUID } from "node:crypto";
import { checkedPath, readText } from "./dataPaths.js";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { SIX_FILES, type Feature, type Project, type SixFile, assertFeatureKey } from "../domain/types.js";
import { archiveBase, archiveDir, specFilePath } from "./archivePaths.js";
import { loadTemplate, render } from "./specService.js";

type Registration = Pick<Feature, "status" | "mainSession">;
interface InitOptions {
  state?: Registration;
  /** 旧库延迟建档时只给新文件填入已有登记，不覆盖已存在的元数据。 */
  seedOnly?: boolean;
  stage?: boolean;
  record?: (path: string, before: string | undefined) => void;
}
type Change = { path: string; before?: string; after: string };

// 同目录替换，写入中途失败不会截断已有的手工档案。
function writeChange({ path, before, after }: Change) {
  if (before === undefined) return writeFileSync(path, after, { flag: "wx" });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, after, { flag: "wx", mode: statSync(path).mode });
    if (readText(path) !== before) throw new Error("档案已变化，请重试：" + path);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// 只读页首元数据，历史记录和示例中的同名字段不参与同步。
function progressHeader(text: string) {
  const end = text.search(/^(?:#{2,}\s| {0,3}(?:```|~~~))/m);
  return end < 0 ? text : text.slice(0, end);
}
const statusField = /^([ \t]*[-*][ \t]+当前状态[ \t]*[:：][ \t]*)([^\r\n]*)/m;

/** 团队档案允许自定义正文。仅在页首有状态元数据时同步，保留后文中的示例和历史。 */
export function syncProgressStatus(text: string, status: string) {
  // 自定义进度只识别可选一级标题后的首组元数据，遇到正文、代码或其他标题即停止。
  let first = true;
  for (const { 0: line, index } of text.matchAll(/[^\r\n]+/g)) {
    if (!line.trim()) continue;
    const heading = first && /^ {0,3}#[ \t]/.test(line);
    first = false;
    if (heading) continue;
    if (!/^ {0,3}[-*][ \t]+[^:：]+[:：]/.test(line)) break;
    const match = line.match(statusField);
    if (match?.index === 0) return text.slice(0, index) + match[1] + status + text.slice(index + line.length);
  }
  return text;
}
const sessionField = /^([ \t]*[-*][ \t]+当前主处理[ \t]*Session[ \t]*[:：][ \t]*)([^\r\n]*)/m;
const timeField = /^([ \t]*[-*][ \t]+最近更新时间[ \t]*[:：][ \t]*)([^\r\n]*)/m;
const cell = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/\|/g, "｜");

function updateProgress(text: string, state: Registration, now: string) {
  const header = progressHeader(text);
  if (!statusField.test(header)) throw new Error("当前进度.md 缺少「- 当前状态：」字段，请先核对档案");
  const next = header.replace(statusField, (_, prefix) => prefix + state.status)
    .replace(sessionField, (_, prefix) => prefix + cell(state.mainSession || "无"));
  if (next === header) return text;
  return next.replace(timeField, (_, prefix) => prefix + now) + text.slice(header.length);
}

// 只有目录列标识功能，关联列可能引用其他功能。
function indexKey(cols: string[]) {
  return cols[2]?.trim().match(/^`?features\/([^\s|/]+)\/`?$/)?.[1];
}

/**
 * 档案服务：档案 .md 文件是交接权威载体（默认随仓库走，也可由 twig 集中托管，见 archivePaths）；
 * 本服务负责"从模板初始化"和"写入穿透"（写文件 + 留 db 记录由调用方完成）。
 */
export class ArchiveService {
  constructor(private project: Project) {}

  get root(): string {
    return this.project.rootPath;
  }

  /** 档案根（绝对路径）：project 模式 = 仓库根；twig 模式 = ~/.twig/archives/<id>-<slug>。 */
  get baseDir(): string {
    return archiveBase(this.project);
  }

  get archiveDir(): string {
    return archiveDir(this.project);
  }

  get featuresDir(): string {
    return join(this.archiveDir, "features");
  }

  get indexFile(): string {
    return join(this.archiveDir, "开发索引.md");
  }

  get specPath(): string {
    return specFilePath(this.project);
  }

  /** 规范可单独存放在 archiveRoot 外，但须属于本项目的档案载体。 */
  existingSpecPath(): string | undefined {
    const path = this.specPath;
    const rel = relative(this.baseDir, path);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("规范文件路径越界");
    return statSync(checkedPath(path), { throwIfNoEntry: false })?.isFile() ? path : undefined;
  }

  featureDir(key: string): string {
    return join(this.featuresDir, key);
  }

  /** 已有正文保留。显式登记时仅更新进度头和本功能的索引元数据。 */
  initFeature(key: string, title: string, options: InitOptions = {}) {
    assertFeatureKey(key);
    const { state, seedOnly, record, stage = true } = options;
    const dir = this.featureDir(key);
    const vars = { feature_key: key, feature_name: cell(title || key) };
    const now = new Date().toISOString();
    const changes: Change[] = [];
    for (const name of SIX_FILES) {
      const path = join(dir, name);
      const exists = existsSync(checkedPath(path));
      if (exists && (seedOnly || !state || name !== "当前进度.md")) continue;
      const before = exists ? readText(path) : undefined;
      let after = before ?? render(loadTemplate("archive/" + name), vars);
      if (state && name === "当前进度.md") after = updateProgress(after, state, now);
      if (before !== after) changes.push({ path, before, after });
    }
    const created = changes.filter(c => c.before === undefined).map(c => c.path);
    const index = this.indexFile;
    const before = existsSync(checkedPath(index)) ? readText(index) : undefined;
    const after = this.withIndexRow(before ?? this.emptyIndex(), key, title, now, options);
    if (before !== after) changes.push({ path: index, before, after });

    // 全部输入验证后再写。后续文件或基线写入失败时回退已写文件。
    const dirty = stage && changes.some(c => c.before !== undefined) ? this.unstagedMarkdown() : [];
    const written: Change[] = [];
    mkdirSync(dir, { recursive: true });
    try {
      for (const change of changes) {
        writeChange(change);
        written.push(change);
        record?.(change.path, change.before);
      }
    } catch (err) {
      for (const { path, before, after } of written.reverse()) {
        if (readText(path) !== after) continue;
        if (before === undefined) rmSync(path);
        else writeChange({ path, before: after, after: before });
      }
      throw err;
    }
    // 保留用户原来没有暂存的改动。
    if (stage) this.gitAdd(changes.map(c => c.path).filter(p => !dirty.includes(relative(this.root, p))));
    return { created, dir };
  }

  /** 若开发索引不存在则创建空模板（不含任何功能行）。 */
  ensureIndex(): void {
    if (existsSync(this.indexFile)) return;
    mkdirSync(this.archiveDir, { recursive: true });
    writeFileSync(this.indexFile, this.emptyIndex());
  }

  private emptyIndex() {
    return [
      "# 开发索引",
      "",
      "| 功能标识 | 功能目录 | 当前状态 | 主处理 Session | 最近更新时间 | 关联功能 | 下一步／阻塞 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "",
      "## 已归档功能",
      "",
      "<暂无>",
      "",
    ].join("\n");
  }

  /** 列出 archiveRoot 下全部 .md（相对档案根路径，排序）。供看板文件浏览器与同步共用。 */
  listArchiveFiles(): string[] {
    const out: string[] = [];
    const walk = (d: string) => {
      if (!existsSync(d)) return;
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.isFile() && entry.name.endsWith(".md")) out.push(relative(this.baseDir, p));
      }
    };
    checkedPath(this.archiveDir);
    walk(this.archiveDir);
    return out.sort();
  }

  /** 读取档案文件（含路径穿越防护）；返回 null 表示非法路径或不存在。 */
  readArchiveFile(rel: string): string | null {
    const abs = this.resolveSafe(rel);
    if (!abs || !existsSync(abs)) return null;
    return readFileSync(abs, "utf8");
  }

  /** 原子写入档案文件（tmp + rename），返回绝对路径；非法路径抛错。 */
  writeArchiveFile(rel: string, content: string): string {
    const abs = this.resolveSafe(rel);
    if (!abs) throw new Error(`非法路径（只允许 ${this.project.archiveRoot} 内的 .md 文件）：${rel}`);
    if (Buffer.byteLength(content, "utf8") > 1024 * 1024) throw new Error("文件超过 1MB，拒绝写入");
    const tmp = `${abs}.twig-tmp`;
    writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, abs);
    this.gitAdd([abs]);
    return abs;
  }

  /** 路径安全解析：必须位于 archiveDir 内且为 .md。 */
  private resolveSafe(rel: string): string | null {
    const abs = resolve(this.baseDir, rel);
    const rootWithSep = this.archiveDir.endsWith("/") ? this.archiveDir : this.archiveDir + "/";
    if (!abs.startsWith(rootWithSep)) return null;
    if (!abs.endsWith(".md")) return null;
    try { checkedPath(abs); } catch { return null; }
    return abs;
  }

  /** 从开发索引行解析功能的「当前状态」列（db 无记录时的回退来源）。 */
  indexStatus(key: string): string | undefined {
    return this.indexRow(key)?.status;
  }

  progressStatus(key: string) {
    const path = join(this.featureDir(key), "当前进度.md");
    if (!existsSync(checkedPath(path))) return undefined;
    return progressHeader(readText(path)).match(statusField)?.[2].trim();
  }

  indexRow(key: string) {
    return this.indexRows().get(key);
  }

  indexRows() {
    const rows = new Map<string, { title: string; status: string | undefined }>();
    if (!existsSync(checkedPath(this.indexFile))) return rows;
    for (const line of readText(this.indexFile).split("\n")) {
      if (!line.startsWith("|")) continue;
      const cols = line.split("|");
      const key = indexKey(cols);
      if (!key || rows.has(key)) continue;
      const m = cols[1].trim().match(/^(.+?)（(.+)）$/);
      rows.set(key, { title: m?.[1] === key ? m[2] : key, status: cols[3]?.trim() || undefined });
    }
    return rows;
  }

  private withIndexRow(text: string, key: string, title: string, now: string, { state, seedOnly }: InitOptions) {
    const lines = text.split("\n");
    const matches = lines.flatMap((line, i) => line.startsWith("|") && indexKey(line.split("|")) === key ? [i] : []);
    if (matches.length) {
      if (!state || seedOnly) return text;
      const cols = lines[matches[0]].split("|");
      if (matches.length > 1 || cols.length < 5) throw new Error("开发索引.md 中 " + key + " 的行重复或不完整，请核对");
      const session = cell(state.mainSession || "无");
      if (cols[3].trim() === state.status && (cols.length < 6 || cols[4].trim() === session)) return text;
      cols[3] = " " + state.status + " ";
      if (cols.length >= 6) cols[4] = " " + session + " ";
      if (cols.length >= 7) cols[5] = " " + now + " ";
      lines[matches[0]] = cols.join("|");
      return lines.join("\n");
    }
    const label = title ? key + "（" + cell(title) + "）" : key;
    const line = `| ${label} | features/${key}/ | ${state?.status ?? "待澄清"} | ${cell(state?.mainSession || "无")} | ${now} | 无 | ${state ? "无" : "待澄清"} |`;
    const header = lines.findIndex(l => l.startsWith("| ---"));
    const cr = text.includes("\r\n") ? "\r" : "";
    if (header < 0) return text + cr + "\n" + line + cr + "\n";
    lines.splice(header + 1, 0, line + cr);
    return lines.join("\n");
  }

  appendToFile(key: string, file: SixFile, markdown: string): string {
    assertFeatureKey(key);
    const target = join(this.featureDir(key), file);
    if (!existsSync(target)) {
      mkdirSync(this.featureDir(key), { recursive: true });
      writeFileSync(target, render(loadTemplate(`archive/${file}`), { feature_key: key, feature_name: key }));
    }
    // 手改文件可能没有尾换行，标题也必须另起一行，不能并入上一条正文。
    const text = markdown.startsWith("\n") ? markdown : `\n${markdown}`;
    appendFileSync(target, `${text.endsWith("\n") ? text : text + "\n"}`);
    this.gitAdd([target]);
    return target;
  }

  sixFileStatus(key: string): Record<SixFile, boolean> {
    const result = {} as Record<SixFile, boolean>;
    for (const name of SIX_FILES) result[name] = existsSync(join(this.featureDir(key), name));
    return result;
  }

  listFeatureKeysOnDisk(): string[] {
    if (!existsSync(this.featuresDir)) return [];
    return readdirSync(checkedPath(this.featuresDir), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
  }

  /** 解析开发索引中登记的 feature key（取"功能目录"列的 features/<key>/；key 允许中文等非空白字符）。 */
  listFeatureKeysInIndex(): string[] {
    return [...this.indexRows().keys()].sort();
  }

  checklistUnchecked(key: string): string[] {
    return this.checklistItems(key).filter((i) => !i.checked).map((i) => `- [ ] ${i.text}`);
  }

  /** 解析验收清单条目：index 为条目序号（1 起，仅计 checkbox 行），lineIndex 为文件行号（0 起）。 */
  checklistItems(key: string): { index: number; lineIndex: number; text: string; checked: boolean }[] {
    const target = join(this.featureDir(key), "验收清单.md");
    if (!existsSync(target)) return [];
    const items: { index: number; lineIndex: number; text: string; checked: boolean }[] = [];
    readFileSync(target, "utf8")
      .split("\n")
      .forEach((line, lineIndex) => {
        const m = line.match(/^\s*- \[([ xX])\]\s*(.*)$/);
        if (m) items.push({ index: items.length + 1, lineIndex, text: m[2].trim(), checked: m[1].toLowerCase() === "x" });
      });
    return items;
  }

  /** 任务级别（读功能契约「任务级别：X」行；未填写/占位符/缺文件返回 null）。 */
  taskLevel(key: string): "S" | "M" | "L" | null {
    const contract = join(this.featureDir(key), "功能契约.md");
    if (!existsSync(contract)) return null;
    const m = readFileSync(contract, "utf8").match(/任务级别[:：]\s*([SML])(?![\/／])/);
    return m ? (m[1] as "S" | "M" | "L") : null;
  }

  /** 尽力把文件加入 Git 暂存区；非 Git 仓库或失败时静默跳过（由 handoff 检查报告）。
   *  twig 托管模式下档案在仓库之外，无暂存语义，直接跳过。 */
  gitAdd(paths: string[]): void {
    if (this.project.archiveLocation === "twig") return;
    try {
      const rels = paths.map((p) => relative(this.root, p)).filter((r) => !r.startsWith(".."));
      if (rels.length === 0) return;
      execFileSync("git", ["-C", this.root, "add", "-f", "--", ...rels], { stdio: "ignore" });
    } catch {
      // 非 Git 环境或忽略规则冲突，交由 check_handoff 提示
    }
  }

  /** 返回档案目录内 .md 未暂存改动的列表（git status --porcelain 简析）。
   *  twig 托管模式下档案不进仓库，无暂存状态可言，恒为空。 */
  unstagedMarkdown(): string[] {
    if (this.project.archiveLocation === "twig") return [];
    try {
      const out = execFileSync(
        "git",
        [
          "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false",
          "-C", this.root,
          "status", "--porcelain", "--untracked-files=all", "--no-renames", "-z", "--", this.project.archiveRoot, this.project.specFile,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
      );
      return out
        .split("\0")
        .filter(l => l.length >= 4 && (l.endsWith(".md") || l.slice(3) === this.project.specFile) && l[1] !== " ")
        .map(l => l.slice(3));
    } catch {
      return [];
    }
  }

  isGitRepo(): boolean {
    try {
      execFileSync("git", ["-C", this.root, "rev-parse", "--git-dir"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
}
