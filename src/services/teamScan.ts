import { KnowledgeIndex } from "./teamScanKnowledge.js";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, extname, join, parse, resolve } from "node:path";
import type { ScanItem, ScanKind, ScanOptions, ScanReport } from "../domain/teamScan.js";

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

function roots(inputs: string[]) {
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

function readText(file: string, remaining: number): string | undefined {
  // A link or FIFO substituted after readdir must never cause a read or block.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > Math.min(remaining, 512 * 1024)) return;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== stat.size || bytes.includes(0)) return;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally { closeSync(fd); }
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
  let fence = "";
  let comment = false;
  for (const [i, raw] of body.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const marker = line.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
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
    if (/^(?:当前)?状态[：: ]/.test(plain) && statuses.length === 0) {
      const status = /待澄清|待确认|开发中|验证中|已完成|阻塞/.exec(plain);
      if (status) statuses.push(status[0]);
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
  const repos = roots(inputs);
  const filters = options.kind?.split(",").map(k => k.trim());
  if (filters?.some(k => !kinds.includes(k as ScanKind))) throw new Error("未知扫描类型，可选 " + kinds.join(","));
  if (options.repo !== undefined && !repos.some(r => r.repo === options.repo)) throw new Error("未知仓库别名");
  const report: ScanReport = { version: 1, preview: true, repositories: [], items: [] };
  const query = options.query?.trim().toLowerCase();
  const wants = (kind: ScanKind) => !filters || filters.includes(kind);
  function add(item: ScanItem) {
    if (!wants(item.kind)) return;
    if (options.repo && item.repo !== options.repo) return;
    if (query && ![item.source, item.title, item.summary].some(v => v.toLowerCase().includes(query))) return;
    report.items.push(item);
  }

  const index = new KnowledgeIndex(add, value => !sensitive.test(value), wants);

  for (const { repo, root } of repos) {
    const stats = { repo, files: 0, skipped: 0, truncated: false };
    report.repositories.push(stats);
    // HTTP impact may depend on servers in other repositories.
    const selected = !options.repo || options.repo === repo;
    const routes = wants("impact") || (selected && wants("api"));
    const rules = selected && wants("rule");
    const counts = new Map<string, { count: number; source: string }>();
    let remaining = 128 * 1024 * 1024;
    let budget = 50_000;
    function walk(relative: string, depth: number) {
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
        if (--budget < 0 || remaining <= 0) { stats.truncated = true; break; }
        const name = entry.name;
        const source = relative ? relative + "/" + name : name;
        if (source.length > 242 || name.startsWith(".") || !/^[\p{L}\p{N} ()_.+-]+$/u.test(name)
          || sensitive.test(name) || unsafeName.test(name) || entry.isSymbolicLink()) {
          stats.skipped++;
          continue;
        }
        if (entry.isDirectory()) {
          if (depth >= 32) stats.truncated = true;
          if (depth >= 32 || skipDirectory.test(name)) stats.skipped++;
          else walk(source, depth + 1);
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
            stats.files++;
            continue;
          }
        }
        const doc = (rules || (selected && wants("archive"))) &&
          (/^(?:AGENTS|README(?:\.\w+)?|CONTRIBUTING|CLAUDE|CHANGELOG|RULES|规范|项目约定)\.md$/i.test(name)
            || (/^(?:doc[s]?|archive[s]?|features?|spec[s]?)\//i.test(source) && /\.md$/i.test(name)));
        const manifest = selected && wants("stack") && (name === "package.json" || name === "pom.xml");
        if (!technical && !doc && !manifest) { stats.skipped++; continue; }
        let body;
        try { body = readText(join(root, source), remaining); } catch { /* unavailable or invalid UTF-8 */ }
        if (body === undefined) { stats.skipped++; continue; }
        remaining -= Buffer.byteLength(body);
        stats.files++;
        if (technical) {
          if (!index.inspect(repo, source, body, selected)) stats.truncated = true;
        } else if (doc) markdown(repo, source, body).forEach(add);
        else {
          const summary = stack(name, body);
          if (summary) add({ kind: "stack", repo, source, title: name, summary });
        }
      }
    }
    walk("", 0);
    for (const [title, { source, count }] of counts) {
      add({ kind: "stack", repo, source, title, summary: `${title} · ${count} 个文件，来源为首个示例` });
    }
  }
  if (wants("impact")) index.link();
  return report;
}
