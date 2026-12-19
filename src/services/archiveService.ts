import { checkedPath } from "./dataPaths.js";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { SIX_FILES, type Project, type SixFile, assertFeatureKey } from "../domain/types.js";
import { archiveBase, archiveDir, specFilePath } from "./archivePaths.js";
import { loadTemplate, render } from "./specService.js";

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

  /** 初始化功能目录（若不存在），返回实际创建的文件列表。已有文件一律保留。 */
  initFeature(key: string, title: string): { created: string[]; dir: string } {
    assertFeatureKey(key);
    const dir = this.featureDir(key);
    const created: string[] = [];
    mkdirSync(dir, { recursive: true });
    const vars = { feature_key: key, feature_name: title || key };
    for (const name of SIX_FILES) {
      const target = join(dir, name);
      if (existsSync(target)) continue;
      writeFileSync(target, render(loadTemplate(`archive/${name}`), vars));
      created.push(target);
    }
    this.ensureIndexRow(key, title);
    if (created.length > 0 || existsSync(this.indexFile)) this.gitAdd([...created, this.indexFile]);
    return { created, dir };
  }

  /** 若开发索引不存在则创建空模板（不含任何功能行）。 */
  ensureIndex(): void {
    if (existsSync(this.indexFile)) return;
    mkdirSync(this.archiveDir, { recursive: true });
    writeFileSync(
      this.indexFile,
      [
        "# 开发索引",
        "",
        "| 功能标识 | 功能目录 | 当前状态 | 主处理 Session | 最近更新时间 | 关联功能 | 下一步／阻塞 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "",
        "## 已归档功能",
        "",
        "<暂无>",
        "",
      ].join("\n"),
    );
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

  /** 从开发索引行解析功能的标题与当前状态（换机重建回写用；无该行返回 undefined）。 */
  indexRow(key: string): { title: string; status: string | undefined } | undefined {
    if (!existsSync(this.indexFile)) return undefined;
    for (const line of readFileSync(this.indexFile, "utf8").split("\n")) {
      if (!line.startsWith("|") || !line.includes(`features/${key}/`)) continue;
      const cols = line.split("|").map((c) => c.trim());
      // 列序：（空）| 功能标识 | 功能目录 | 当前状态 | ...
      if (cols.length < 5) return { title: key, status: undefined };
      const ident = cols[1] || key;
      const m = ident.match(/^(.+?)（(.+)）$/);
      const title = m && m[1] === key ? m[2] : key;
      return { title, status: cols[3] || undefined };
    }
    return undefined;
  }

  /** 若索引中无该功能行则追加（幂等）。 */
  ensureIndexRow(key: string, title: string): void {
    if (!existsSync(this.archiveDir)) mkdirSync(this.archiveDir, { recursive: true });
    const line = `| ${key}${title ? `（${title}）` : ""} | features/${key}/ | 待澄清 | 无 | ${new Date().toISOString()} | 无 | 待澄清 |`;
    if (existsSync(this.indexFile)) {
      const content = readFileSync(this.indexFile, "utf8");
      if (content.includes(`features/${key}/`)) return;
      // 插在表头后第一个数据行之前
      const lines = content.split("\n");
      const headerIdx = lines.findIndex((l) => l.startsWith("| ---"));
      if (headerIdx >= 0) {
        lines.splice(headerIdx + 1, 0, line);
        writeFileSync(this.indexFile, lines.join("\n"));
      } else {
        appendFileSync(this.indexFile, `\n${line}\n`);
      }
    } else {
      writeFileSync(
        this.indexFile,
        [
          "# 开发索引",
          "",
          "| 功能标识 | 功能目录 | 当前状态 | 主处理 Session | 最近更新时间 | 关联功能 | 下一步／阻塞 |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          line,
          "",
          "## 已归档功能",
          "",
          "<暂无>",
          "",
        ].join("\n"),
      );
    }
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
    if (!existsSync(this.indexFile)) return [];
    const content = readFileSync(this.indexFile, "utf8");
    const matches = content.matchAll(/features\/([^\s|/]+)\//g);
    return [...new Set([...matches].map((m) => m[1]))].sort();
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
