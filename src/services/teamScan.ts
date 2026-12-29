import { FEATURE_STATUSES } from "../domain/types.js";
import { KnowledgeIndex } from "./teamScanKnowledge.js";
import { IndexBudget, scanLimits } from "./teamScanBudget.js";
import { paused, ScanBatches } from "./teamScanBatches.js";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, extname, join, parse, resolve } from "node:path";
import type { ScanItem, ScanKind, ScanOptions, ScanReport, ScanRepository } from "../domain/teamScan.js";

const kinds: ScanKind[] = ["stack", "rule", "archive", "api", "table", "impact"];
const skipDirectory = /^(?:node_modules|vendor|target|dist|out|build|coverage|cache|temp|tmp|public|lib|fixtures?|samples?|uploads?|docker|data|generated|__pycache__)$/i;
const sensitive = /(?:\b(?:sk[-_]|gh[pousr]_|xox[baprs]-|AKIA|ASIA|eyJ)|secret|passwd|password|passphrase|credential|token|bearer|api[-_ ]?key|private[-_ ]?key|access[-_ ]?key|authorization|cookie|jdbc|mongodb|密钥|秘钥|令牌|密码|私钥|口令|身份证|住址|手机|电话|邮箱|姓名|联系人|负责人|作者|撰写|维护人|创建人|操作人|录入人|签名|联系|员工|\b(?:contact|author|owner|phone|e-?mail|address)\b|个人|隐私|[\d]{9}|[\w+-]{32,}\.[\w+-]{20,}|[a-f\d]{24,}|[\w-]{44,}|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]|@|:\/\/|\/Users\/|\/home\/|[a-z]:\\|(?:\d{1,3}\.){3}\d{1,3})/i;
const unsafeName = /config|\.env|^env\b|^application\.|^settings\.|^id_rsa|backup|dump|(?:^|[-_.])(?:logs?|sessions?|personal|private|local|prod|keys?|secrets?|credentials?|users?|accounts?|certs?)(?:[-_.]|$)|日志|会话记录|备份|配置/i;
const languages = new Map(Object.entries({
  ".java": "Java", ".kt": "Kotlin", ".ts": "TypeScript", ".tsx": "TypeScript",
  ".vue": "Vue", ".jsx": "JavaScript", ".js": "JavaScript", ".py": "Python",
  ".sql": "SQL", ".go": "Go", ".rs": "Rust", ".cs": "C#", ".php": "PHP",
}));
const nodeFrameworks = ["vue", "react", "next", "nuxt", "vite", "typescript", "express", "fastify",
  "electron", "@angular/core", "@nestjs/core", "vitest", "jest", "axios", "svelte"];

export const safeScanText = (value: string) => !sensitive.test(value);
export function scanRoots(inputs: string[]) {
  if (!inputs.length || inputs.length > 16) throw new Error("请传入 1 至 16 个 alias=目录");
  const aliases = new Set<string>();
  const dirs = new Set<string>();
  return inputs.map(input => {
    const match = /^([a-z0-9][a-z0-9_-]{0,31})=(.+)$/.exec(input);
    if (!match || !match[2].trim() || sensitive.test(match[1])) throw new Error("请使用小写字母或数字开头的有效 alias=目录");
    const repo = match[1];
    const dir = resolve(match[2]);
    let root: string;
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error();
      root = realpathSync(dir);
      if (root === parse(root).root) throw new Error();
    } catch { throw new Error(`${repo} 须为可读的普通项目目录，不能是符号链接或文件系统根目录`); }
    if (aliases.has(repo.toLowerCase()) || dirs.has(root)) throw new Error("仓库别名和目录不能重复");
    aliases.add(repo.toLowerCase());
    dirs.add(root);
    return { repo, root };
  });
}

function stack(name: string, body: string): string | undefined {
  if (name === "package.json") {
    try {
      const pkg = JSON.parse(body);
      const frameworks = nodeFrameworks.filter(key => [pkg.dependencies, pkg.devDependencies]
        .some(deps => deps && Object.hasOwn(deps, key)));
      return ["Node.js", ...frameworks].join(" · ");
    } catch { return; }
  }
  if (name === "pom.xml") {
    const frameworks = ["spring-boot", "spring-cloud", "mybatis", "junit", "hibernate"]
      .filter(key => body.includes("<artifactId>" + key));
    return ["Maven", ...frameworks].join(" · ");
  }
}

function markdown(repo: string, source: string, body: string): ScanItem[] {
  const rules: ScanItem[] = [];
  const headings: string[] = [];
  const statuses: string[] = [];
  let header = true;
  let fence = "";
  let comment = false;
  for (const [i, raw] of body.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const marker = line.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line === marker) fence = "";
      continue;
    }
    if (fence) continue;
    if (comment || line.includes("<!--")) {
      comment = !line.includes("-->");
      continue;
    }
    if (!line || line.length > 220 || sensitive.test(line) || /[<>{}=\\]|\]\(|[\w-]{24,}|\d(?:[ -]?\d){6}/.test(line)) continue;
    const plain = line.replace(/^[#>*+\d.\s-]+/, "").replace(/[*_`]/g, "").trim();
    if (plain.length < 2 || sensitive.test(plain)) continue;
    if (/^#{1,3}\s/.test(line) && plain.length <= 92 && headings.length < 5) headings.push(plain);
    if (/^#{2,}\s/.test(line)) header = false;
    if (header && statuses.length === 0) {
      const status = /^(?:当前)?状态[：: ]\s*(.+)$/.exec(plain)?.[1];
      if (status && FEATURE_STATUSES.some(value => value === status)) statuses.push(status);
    }
    if (rules.length < 8 && /必须|禁止|不得|严禁|应该|只允许|仅允许|不允许|不可|应当|\b(?:must|shall|never|required|do not|always)\b/i.test(plain)) {
      rules.push({ kind: "rule", repo, source: source + ":" + (i + 1),
        title: headings[0] ?? basename(source).slice(0, 160), summary: plain });
    }
  }
  const summary = [...statuses, ...headings.slice(1)].join(" · ");
  if (headings.length || statuses.length) {
    rules.push({ kind: "archive", repo, source, title: headings[0] ?? basename(source).slice(0, 160),
      summary: summary || headings[0] });
  }
  return rules;
}

export function scanTeam(inputs: string[], options: ScanOptions = {}): ScanReport {
  return scan(inputs, options);
}

// Graph extraction uses the same directory exclusions, no-follow reads and byte limits.
// Only pass in-memory source text to the visitor. No batches, cache or project writes.
type SourceVisitor = (repo: string, source: string, body: string) => void;
export function visitCode(inputs: string[], visit: SourceVisitor, large = false) {
  return scan(inputs, { kind: "api" }, visit, large ? 4 * scanLimits.bytes : scanLimits.bytes).repositories;
}

function scan(inputs: string[], options: ScanOptions, visit?: SourceVisitor, readLimit = scanLimits.bytes): ScanReport {
  const repos = scanRoots(inputs);
  const modes = [options.full, options.incremental, options.resume].filter(Boolean).length;
  if (modes > 1) throw new Error("--full、--incremental、--resume 只能选择一种扫描模式");
  if (options.maxBatches !== undefined && (!(options.incremental || options.resume) ||
      !Number.isSafeInteger(options.maxBatches) || options.maxBatches <= 0)) {
    throw new Error("--max-batches 需为正整数，且只能与 --incremental 或 --resume 一起使用");
  }
  const filters = options.kind?.split(",").map(k => k.trim());
  if (filters?.some(k => !kinds.includes(k as ScanKind))) throw new Error("未知扫描类型，可选 " + kinds.join(","));
  if (options.repo !== undefined && !repos.some(r => r.repo === options.repo)) throw new Error("未知仓库别名");
  const report: ScanReport = { version: 1, preview: true, repositories: [], items: [] };
  const query = options.query?.trim().toLowerCase();
  const wants = (kind: ScanKind) => !filters || filters.includes(kind);
  const groups = new Map(repos.map(({ repo }) => [repo, [] as ScanItem[]]));
  function matches(item: ScanItem) {
    if (!wants(item.kind) || (options.repo && item.repo !== options.repo)) return false;
    return !query || [item.source, item.title, item.summary].some(v => v.toLowerCase().includes(query));
  }
  function add(item: ScanItem) {
    if (matches(item)) groups.get(item.repo)!.push(item);
  }
  function flush() {
    for (const items of groups.values()) {
      for (const item of items) report.items.push(item);
      items.length = 0;
    }
  }
  const safe = safeScanText;
  const batches = modes ? new ScanBatches(repos, options, { wants, safe, matches, add }) : undefined;
  if (batches) report.scan = batches.progress;

  // Limit scratch storage to the largest accepted file in this scan.
  let buffer: Buffer | undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  function readText(file: string, allowance: { remaining: number }): { body: string; bytes: Buffer } | undefined | null {
    // A link or FIFO substituted after readdir must never cause a read or block.
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { return; }
    try {
      let stat;
      try { stat = fstatSync(fd); } catch { return; }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) return;
      batches?.beforeRead(stat.size);
      if (stat.size > allowance.remaining) return null;
      if (!buffer || buffer.length < stat.size) buffer = Buffer.alloc(stat.size);
      const bytes = buffer.subarray(0, stat.size);
      try {
        const length = readSync(fd, bytes);
        allowance.remaining -= length; // Count raw bytes including BOM and rejected content.
        if (length !== stat.size || bytes.includes(0)) return;
        return { body: decoder.decode(bytes), bytes };
      } catch { return; }
    } finally { closeSync(fd); }
  }

  const slots = new IndexBudget();
  const index = new KnowledgeIndex(slots, add, safe, wants);
  const walkers = new Map<string, Generator<void>>();

  for (const { repo, root } of repos) {
    const stats: ScanRepository = { repo, files: 0, skipped: 0, truncated: false };
    report.repositories.push(stats);
    function truncate(reason: keyof NonNullable<ScanRepository["limits"]>) {
      stats.truncated = true;
      const limits = stats.limits ??= {};
      limits[reason] = (limits[reason] ?? 0) + 1;
    }
    // HTTP impact may depend on servers in other repositories.
    const selected = !options.repo || options.repo === repo;
    const routes = wants("impact") || (selected && wants("api"));
    const rules = selected && wants("rule");
    const counts = new Map<string, { count: number; source: string }>();
    const bytes = batches?.bytes ?? { remaining: readLimit };
    let budget = visit ? 200_000 : 50_000;
    function* walk(relative: string, depth: number): Generator<void> {
      const directory = join(root, relative);
      let entries;
      try {
        if (realpathSync(directory) !== directory) throw new Error();
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        if (!depth) throw new Error(`${repo} 目录不可读`);
        stats.skipped++;
        return;
      }
      for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        if (batches) batches.entry();
        else if (--budget < 0) { truncate("entries"); return; }
        const name = entry.name;
        const source = relative ? relative + "/" + name : name;
        if (source.length > 242 || name.startsWith(".") || !/^[\p{L}\p{N} ()_.+-]+$/u.test(name)
          || sensitive.test(name) || unsafeName.test(name) || entry.isSymbolicLink()) {
          stats.skipped++;
          continue;
        }
        if (entry.isDirectory()) {
          if (depth >= 32) truncate("depth");
          if (depth >= 32 || skipDirectory.test(name)) stats.skipped++;
          else yield* walk(source, depth + 1);
          if (budget < 0) return;
          continue;
        }
        if (!entry.isFile()) { stats.skipped++; continue; }
        const lang = languages.get(extname(name).toLowerCase());
        const technical = ((routes || rules) && /\.(?:java|[jt]sx?|vue)$/i.test(name))
          || ((rules || (selected && wants("table"))) && lang === "SQL")
          || ((rules || (selected && wants("impact"))) && /Mapper\.xml$/i.test(name));
        if (lang) {
          const count = counts.get(lang) ?? { count: 0, source };
          count.count++;
          counts.set(lang, count);
          if (!technical) {
            if (visit) stats.skipped++;
            else stats.files++;
            continue;
          }
        }
        const doc = (rules || (selected && wants("archive"))) &&
          (/^(?:AGENTS|README(?:\.\w+)?|CONTRIBUTING|CLAUDE|CHANGELOG|RULES|规范|项目约定)\.md$/i.test(name)
            || (/^(?:doc[s]?|archive[s]?|features?|spec[s]?)\//i.test(source) && /\.md$/i.test(name)));
        const manifest = selected && wants("stack") && (name === "package.json" || name === "pom.xml");
        if (!technical && !doc && !manifest) { stats.skipped++; continue; }
        // The stack still includes this extension. Do not even open a technical
        // file if the global index has no slots left after redistribution.
        if (!batches && technical && !slots.remaining && !(yield* slots.available())) {
          truncate("knowledge");
          stats.skipped++;
          continue;
        }
        const text = readText(join(root, source), bytes);
        if (text === null) truncate("bytes");
        if (!text) { stats.skipped++; continue; }
        const { body } = text;
        stats.files++;
        if (visit) {
          visit(repo, source, body);
          continue;
        }
        const describe = (): ScanItem[] => {
          if (doc) return markdown(repo, source, body);
          const summary = stack(name, body);
          return summary ? [{ kind: "stack", repo, source, title: name, summary }] : [];
        };
        if (batches) batches.file(repo, source, text, selected, technical, describe);
        else if (technical) {
          if (!(yield* index.inspect(repo, source, body, selected))) truncate("knowledge");
        } else describe().forEach(add);
      }
    }
    function* scan() {
      yield* walk("", 0);
      for (const [title, { source, count }] of counts) {
        add({ kind: "stack", repo, source, title, summary: `${title} · ${count} 个文件，来源为首个示例` });
      }
    }
    walkers.set(repo, scan());
  }
  try {
    slots.run(walkers, scanLimits.knowledge);
    // A resumed root may finish last. Preserve the CLI's input order.
    flush();
    if (batches) batches.finish(index);
    else if (wants("impact")) index.link();
    flush();
    return report;
  } catch (error) {
    if (error !== paused) throw error;
    return report; // No partial previews: only flush after every walker finished.
  } finally {
    batches?.close();
  }
}
