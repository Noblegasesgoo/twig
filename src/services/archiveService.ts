import { ArchiveConflictError, ArchiveWrites, readOptional } from "./archiveTransaction.js";
import { checkedPath, readText } from "./dataPaths.js";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { SIX_FILES, type Feature, type Project, type SixFile, assertWorkKey, SPEC_UPGRADE_FEATURE_KEY } from "../domain/types.js";
import { archiveBase, archiveDir, specFilePath } from "./archivePaths.js";
import { loadTemplate, render } from "./specService.js";

type Registration = Pick<Feature, "status" | "mainSession">;
interface InitOptions {
  state?: Registration;
  writes?: ArchiveWrites;
  updateTitle?: boolean;
  /** 旧库延迟建档时只给新文件填入已有登记，不覆盖已存在的元数据。 */
  seedOnly?: boolean;
  stage?: boolean;
  record?: (path: string, before: string | undefined) => void;
}
type Change = { path: string; before?: string; after: string };

// 只读页首元数据，历史记录和示例中的同名字段不参与同步。
function progressHeader(text: string) {
  const end = text.search(/^(?:#{2,}\s| {0,3}(?:```|~~~))/m);
  return end < 0 ? text : text.slice(0, end);
}
const statusField = /^([ \t]*[-*][ \t]+当前状态[ \t]*[:：][ \t]*)([^\r\n]*)/m;

/** 团队档案与导入共用页首扫描。偏移基于原文，保留 BOM、行尾和正文中的历史状态。 */
export function progressStatusFields(text: string) {
  const fields: { value: string; start: number; end: number }[] = [];
  let first = true;
  for (const { 0: raw, index } of text.matchAll(/[^\r\n]+/g)) {
    const line = index === 0 ? raw.replace(/^\uFEFF/, "") : raw;
    if (!line.trim()) continue;
    const heading = first && /^ {0,3}#[ \t]/.test(line);
    first = false;
    if (heading) continue;
    const field = line.match(/^ {0,3}[-*][ \t]+([^:： \t][^:：]*)[:：][ \t]*([^\r\n]*)$/);
    if (!field) break;
    if (field[1].trim() !== "当前状态") continue;
    const end = index + raw.length;
    fields.push({ value: field[2], start: end - field[2].length, end });
  }
  return fields;
}

export function syncProgressStatus(text: string, status: string) {
  const [field] = progressStatusFields(text);
  return field ? text.slice(0, field.start) + status + text.slice(field.end) : text;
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

export function parseIndexLine(line: string) {
  if (!line.startsWith("|")) return;
  const cols = line.split("|", 4);
  const key = indexKey(cols);
  if (!key) return;
  const m = cols[1].trim().match(/^(.+?)（(.+)）$/);
  return { key, title: m?.[1] === key ? m[2] : key, status: cols[3]?.trim() || undefined };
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
  existingSpecPath(strict = false): string | undefined {
    const path = this.specPath;
    const rel = relative(this.baseDir, path);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("规范文件路径越界");
    const stat = statSync(checkedPath(path), { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) {
      if (strict) throw new Error("规范不是独立普通文件：" + path);
      return undefined;
    }
    return stat ? path : undefined;
  }

  featureDir(key: string): string {
    return join(this.featuresDir, key);
  }

  assertFeatureDir(key: string) {
    assertWorkKey(key);
    const dir = checkedPath(this.featureDir(key));
    if (!existsSync(dir)) return;
    const st = statSync(dir, { bigint: true });
    if (!st.isDirectory() || !readdirSync(this.featuresDir).some(name => {
      if (name !== key) return false;
      const actual = statSync(checkedPath(this.featureDir(name)), { bigint: true });
      return actual.dev === st.dev && actual.ino === st.ino;
    })) throw new Error("功能目录名称或文件身份冲突，请核对大小写：" + key);
  }

  /** 已有正文保留。显式登记时仅更新进度头和本功能的索引元数据。 */
  initFeature(key: string, title: string, options: InitOptions = {}) {
    this.assertFeatureDir(key);
    const { state, seedOnly, record, stage = true } = options;
    const dir = this.featureDir(key);
    const vars = { feature_key: key, feature_name: cell(title || key) };
    const now = new Date().toISOString();
    const changes: Change[] = [];
    for (const name of SIX_FILES) {
      const path = join(dir, name);
      const exists = existsSync(checkedPath(path));
      if (exists) {
        const st = statSync(path);
        if (!st.isFile() || st.nlink !== 1) throw new Error("档案不是独立普通文件：" + path);
      }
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
    const dirty = stage && changes.length ? this.unstagedMarkdown() : [];
    const writes = options.writes ?? new ArchiveWrites();
    try {
      for (const change of changes) {
        writes.write(change.path, change.before, change.after);
        record?.(change.path, change.before);
      }
    } catch (err) {
      if (options.writes) throw err;
      return writes.rollback(err);
    }
    // 保留用户原来没有暂存的改动。
    if (stage) this.gitAdd(changes.map(c => c.path).filter(p => !dirty.includes(relative(this.root, p))));
    return { created, dir };
  }

  /** 若开发索引不存在则创建空模板（不含任何功能行）。 */
  ensureIndex(): void {
    if (existsSync(checkedPath(this.indexFile))) return;
    mkdirSync(this.archiveDir, { recursive: true });
    writeFileSync(this.indexFile, this.emptyIndex(), { flag: "wx" });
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
    return readText(abs);
  }

  /** 原子写入档案文件（tmp + rename），返回绝对路径；非法路径抛错。 */
  writeArchiveFile(rel: string, content: string, writes?: ArchiveWrites, previous?: string): string {
    const abs = this.resolveSafe(rel);
    if (!abs) throw new Error(`非法路径（只允许 ${this.project.archiveRoot} 内的 .md 文件）：${rel}`);
    if (Buffer.byteLength(content, "utf8") > 1024 * 1024) throw new Error("文件超过 1MB，拒绝写入");
    const before = readOptional(abs);
    if (previous !== undefined && previous !== before) throw new ArchiveConflictError("档案已变化，保留本次编辑，请先复制内容并重新核对");
    if (/(?:^|[\\/])(?:会话记录|决策记录)\.md$/i.test(abs) && before !== undefined && !content.startsWith(before)) {
      throw new Error("会话记录和决策记录只允许追加，不能改写已有历史");
    }
    (writes ?? new ArchiveWrites()).write(abs, before, content);
    if (!writes) this.gitAdd([abs]);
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
      const row = parseIndexLine(line);
      if (row && !rows.has(row.key)) rows.set(row.key, { title: row.title, status: row.status });
    }
    return rows;
  }

  private withIndexRow(text: string, key: string, title: string, now: string, { state, seedOnly, updateTitle }: InitOptions) {
    const label = title ? key + "（" + cell(title) + "）" : key;
    const lines = text.split("\n");
    const matches = lines.flatMap((line, i) => line.startsWith("|") && indexKey(line.split("|")) === key ? [i] : []);
    if (matches.length) {
      if (!state || seedOnly) return text;
      const cols = lines[matches[0]].split("|");
      if (matches.length > 1 || cols.length < 5) throw new Error("开发索引.md 中 " + key + " 的行重复或不完整，请核对");
      const session = cell(state.mainSession || "无");
      const rename = updateTitle && cols[1].trim() !== label;
      if (rename) cols[1] = " " + label + " ";
      if (!rename && cols[3].trim() === state.status && (cols.length < 6 || cols[4].trim() === session)) return text;
      cols[3] = " " + state.status + " ";
      if (cols.length >= 6) cols[4] = " " + session + " ";
      if (cols.length >= 7) cols[5] = " " + now + " ";
      lines[matches[0]] = cols.join("|");
      return lines.join("\n");
    }
    const line = `| ${label} | features/${key}/ | ${state?.status ?? "待澄清"} | ${cell(state?.mainSession || "无")} | ${now} | 无 | ${state ? "无" : "待澄清"} |`;
    const header = lines.findIndex(l => l.startsWith("| ---"));
    const cr = text.includes("\r\n") ? "\r" : "";
    if (header < 0) return text + cr + "\n" + line + cr + "\n";
    lines.splice(header + 1, 0, line + cr);
    return lines.join("\n");
  }

  appendToFile(key: string, file: SixFile, markdown: string, writes?: ArchiveWrites, expected?: string | null): string {
    if (key !== SPEC_UPGRADE_FEATURE_KEY || file !== "决策记录.md") this.assertFeatureDir(key);
    const target = join(this.featureDir(key), file);
    const before = readOptional(target);
    if (expected !== undefined && (before ?? null) !== expected) throw new ArchiveConflictError("追加前档案已变化：" + target);
    const base = before ?? render(loadTemplate(`archive/${file}`), { feature_key: key, feature_name: key });
    const text = markdown.startsWith("\n") ? markdown : `\n${markdown}`;
    (writes ?? new ArchiveWrites()).write(target, before, base + (text.endsWith("\n") ? text : text + "\n"));
    if (!writes) this.gitAdd([target]);
    return target;
  }

  sixFileStatus(key: string): Record<SixFile, boolean> {
    const result = {} as Record<SixFile, boolean>;
    for (const name of SIX_FILES) {
      try {
        const st = statSync(checkedPath(join(this.featureDir(key), name)), { throwIfNoEntry: false });
        result[name] = !!st?.isFile() && st.nlink === 1;
      } catch { result[name] = false; }
    }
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
  checklistItems(key: string, snapshot?: string): { index: number; lineIndex: number; text: string; checked: boolean }[] {
    const target = join(this.featureDir(key), "验收清单.md");
    const content = snapshot ?? readOptional(target);
    if (content === undefined) return [];
    const items: { index: number; lineIndex: number; text: string; checked: boolean }[] = [];
    content.split(/\r?\n/)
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
    const m = readText(contract).match(/任务级别[:：]\s*([SML])(?![\/／])/);
    return m ? (m[1] as "S" | "M" | "L") : null;
  }

  /** 尽力把文件加入 Git 暂存区；非 Git 仓库或失败时静默跳过（由 handoff 检查报告）。
   *  twig 托管模式下档案在仓库之外，无暂存语义，直接跳过。 */
  gitAdd(paths: string[]): boolean | null {
    if (this.project.archiveLocation === "twig") return null;
    try {
      const rels = paths.map((p) => relative(this.root, p)).filter((r) => !r.startsWith(".."));
      if (rels.length === 0) return false;
      execFileSync("git", ["--literal-pathspecs", "-C", this.root, "add", "-f", "--", ...rels], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  /** Git porcelain 始终用仓库根路径，ls-files 默认用当前目录相对路径。 */
  unstagedMarkdown(): string[] {
    if (this.project.archiveLocation === "twig" || !this.isGitRepo()) return [];
    const git = (...args: string[]) => execFileSync("git", [
      "--literal-pathspecs", "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", this.root, ...args,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    try {
      const prefix = git("rev-parse", "--show-prefix").replace(/\n$/, "");
      const paths = ["--", this.project.archiveRoot, this.project.specFile];
      const out = git("status", "--porcelain", "--untracked-files=all", "--no-renames", "-z", ...paths);
      const dirty = new Set(out.split("\0").filter(l => l.length >= 4 && l[1] !== " ")
        .map(l => l.slice(3 + prefix.length)).filter(name => name.endsWith(".md") || name === this.project.specFile));
      const tracked = new Set(git("ls-files", "--cached", "-z", ...paths).split("\0"));
      const files = this.listArchiveFiles();
      if (this.existingSpecPath()) files.push(relative(this.root, this.specPath));
      for (const name of files) if (!tracked.has(name)) dirty.add(name);
      return [...dirty];
    } catch (error) {
      throw new Error("无法核验 Git 暂存状态：" + error);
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
