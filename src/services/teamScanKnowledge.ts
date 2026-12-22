import { posix } from "node:path";
import type { ScanItem, ScanKind } from "../domain/teamScan.js";
import { tableFacts } from "./teamScanTables.js";

interface Location { repo: string; source: string }
interface Endpoint extends Location {
  server: boolean;
  method: string;
  path: string;
  symbol?: string;
  downstream?: string;
}

function format(loc: Location) { return loc.repo + "/" + loc.source; }
function apiKey(method: string, path: string) {
  return method + " " + path.replace(/\{[a-z_]\w*\}|:[a-z_]\w*/ig, "{}");
}

function joinPath(base: string, path: string) {
  return ("/" + base + "/" + path).replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

// Only top-level fetch options describe the request. Ignore nested body fields.
function fetchMethod(tail: string): string | undefined {
  if (tail.startsWith(")")) return "GET";
  if (!/^,\s*\{/.test(tail)) return;
  let depth = 0;
  let method: string | undefined;
  for (const { 0: token, index } of tail.matchAll(/(["'`])(?:\\.|(?!\1)[^\\])*\1|[{}()[\]]|\.\.\.|\bmethod\b/g)) {
    if ("({[".includes(token)) depth++;
    else if (")}]".includes(token)) {
      if (--depth === 0) return method ?? "GET";
    } else if (depth === 1) {
      if (token === "...") return;
      if (token !== "method" && token !== '"method"' && token !== "'method'") continue;
      const value = /^\s*:\s*(["'`])(GET|POST|PUT|PATCH|DELETE)\1\s*[,}]/i.exec(tail.slice(index + token.length));
      if (!value) return;
      method = value[2].toUpperCase();
    }
  }
  // A long body can extend past the lookahead even when method is explicit.
  return method;
}

// Preserve line numbers. Strip comments and SQL values before looking for facts,
// including when a comment or literal crosses into a later line.
function codeLines(source: string, body: string, rule: (line: number, text: string) => void) {
  const sql = /\.(?:sql|xml)$/i.test(source);
  const xml = /\.(?:xml|vue)$/i.test(source);
  // 普通文本整段复制，只在可能改变注释或引号状态的位置逐个判断。
  const marker = sql ? /['"`/<$-]/g : /['"`/<]/g;
  let block = "";
  let quote = "";
  let rules = 0;
  return body.split(/\r?\n/).map((raw, i) => {
    const line = raw.trim();
    if (!quote && (!block || block === "*/") && rules < 12 && line.length <= 4096 &&
      (block || line.startsWith("/*") || line.startsWith(sql ? "--" : "//"))) {
      const comment = /^(?:\/\/|\/\*+|\*|--)?\s*(?:@rule\b|业务规则|business rule)\s*[:：]?\s*(.+?)\s*(?:\*\/)?$/i.exec(line);
      if (comment) { rule(i + 1, comment[1]); rules++; }
    }
    let code = "";
    for (let j = 0; j < line.length;) {
      if (!block && !quote) {
        marker.lastIndex = j;
        const next = marker.exec(line);
        if (!next) { code += line.slice(j); break; }
        code += line.slice(j, next.index);
        j = next.index;
      }
      if (block) {
        const end = line.indexOf(block, j);
        if (end < 0) break;
        j = end + block.length;
        block = "";
        code += " ";
      } else if (quote || /['"`]/.test(line[j])) {
        const start = j;
        const continued = !!quote;
        if (!quote) quote = line[j++];
        while (j < line.length) {
          const ch = line[j++];
          if (ch === "\\") j++;
          else if (ch === quote) { quote = ""; break; }
        }
        const literal = line.slice(start, j);
        const identifier = /^["`][\w.]+["`]$/.test(literal);
        code += continued || quote || (sql && !identifier) ? " " : literal;
      } else if (sql && line[j] === "$") {
        const tag = /^\$(?:[a-z_]\w*)?\$/i.exec(line.slice(j))?.[0];
        if (tag) { block = tag; j += tag.length; }
        else code += line[j++];
      } else if (line.startsWith("/*", j)) {
        block = "*/";
        j += 2;
      } else if (xml && line.startsWith("<!--", j)) {
        block = "-->";
        j += 4;
      } else if (line.startsWith(sql ? "--" : "//", j)) break;
      else code += line[j++];
    }
    if (!sql && quote !== "`") quote = "";
    return line.length > 4096 ? "" : code.trim();
  });
}

export class KnowledgeIndex {
  private servers = new Map<string, Endpoint[]>();
  private clients: Endpoint[] = [];
  private usages = new Map<string, Location[]>();
  private remaining = 30_000;

  constructor(
    private readonly emit: (item: ScanItem) => void,
    private readonly safe: (text: string) => boolean,
    private readonly wants: (kind: ScanKind) => boolean,
  ) {}

  inspect(repo: string, source: string, body: string, selected: boolean): boolean {
    if (this.remaining <= 0) return false;
    const lines = codeLines(source, body, (line, summary) => {
      if (!selected || !this.wants("rule")) return;
      if (summary.length > 180 || !this.safe(summary) || /[<>{}\[\]=\\]|[\w-]{24,}|\d(?:[ -]?\d){6}/.test(summary)) return;
      if (this.remaining-- > 0) this.emit({ kind: "rule", repo, source: source + ":" + line, title: "业务规则", summary });
    });
    if (this.wants("api") || this.wants("impact")) {
      if (/\.java$/i.test(source)) this.spring(repo, source, lines);
      if (/\.(?:[jt]sx?|vue)$/i.test(source)) this.web(repo, source, lines, selected);
    }
    if (selected && ((this.wants("table") && /\.sql$/i.test(source)) ||
        (this.wants("impact") && /\.(?:xml|java)$/i.test(source)))) {
      for (const item of tableFacts(repo, source, lines)) {
        if (this.remaining-- <= 0) break;
        if (this.safe(item.title) && this.safe(item.summary)) this.emit(item);
      }
    }
    return this.remaining > 0;
  }

  private endpoint(route: Endpoint) {
    const { method, path, server, repo, source } = route;
    if (this.remaining <= 0 || path.length > 142 || !this.safe(path)
      || !/^\/(?:[\w.:-]|\{\w+\}|\/)*$/.test(path) || path.includes("..")) return;
    if (route.symbol && !this.safe(route.symbol)) delete route.symbol;
    if (route.downstream && !this.safe(route.downstream)) delete route.downstream;
    const key = apiKey(method, path);
    const endpoints = server ? (this.servers.get(key) ?? []) : this.clients;
    endpoints.push(route);
    if (server) this.servers.set(key, endpoints);
    this.remaining--;
    const summary = (server ? "服务端声明" : "客户端请求") + (route.symbol ? " · " + route.symbol : "")
      + (route.downstream ? " → " + route.downstream : "");
    this.emit({ kind: "api", repo, source, title: method + " " + path, summary });
  }

  private spring(repo: string, file: string, lines: string[]) {
    let base: string | undefined = "";
    let inClass = false;
    for (const [i, line] of lines.entries()) {
      if (/\b(?:class|interface)\s+\w+/.test(line)) inClass = true;
      const mapping = /^@(Request|Get|Post|Delete|Put|Patch)Mapping\b/.exec(line);
      if (!mapping) continue;
      const rest = lines.slice(i, i + 5).join(" ").slice(mapping[0].length).trimStart();
      const annotation = rest.startsWith("(") ? rest.split(")", 1)[0] : "";
      const literal = /(?:^\(|\b(?:value|path)\s*=)\s*"([^"]*)"\s*(?=,|$)/.exec(annotation)?.[1];
      const dynamic = literal === undefined && /\(\s*\S/.test(annotation) &&
        (/\b(?:value|path)\s*=/.test(annotation) || !/^\(\s*\w+\s*=/.test(annotation));
      if (!inClass) { base = dynamic ? undefined : literal ?? ""; continue; }
      if (base === undefined || dynamic) continue;
      const method = mapping[1] === "Request" ? /RequestMethod\.(GET|POST|DELETE|PUT|PATCH)/.exec(annotation)?.[1]
        : mapping[1].toUpperCase();
      if (!method) continue;
      const next: string[] = [];
      for (const part of lines.slice(i + 1, i + 26)) {
        if (/^@\w+Mapping\b/.test(part) || part === "}") break;
        next.push(part);
      }
      const code = next.join(" ");
      const symbol = /\bpublic\s+[\w.,<>? [\]]{1,180}\s+(\w{1,80})\s*\(/.exec(code)?.[1];
      const downstream = /\b(\w{1,60}(?:Service|Strategy|Mapper|Repository|Dao|Client)\.\w{1,60})\s*\(/i.exec(code)?.[1];
      this.endpoint({ repo, source: file + ":" + (i + 1), server: true, method,
        path: joinPath(base, literal ?? ""), symbol, downstream });
    }
  }

  private web(repo: string, file: string, lines: string[], selected: boolean) {
    const constants = new Map<string, string>();
    const imports = new Map<string, string>();
    let symbol: string | undefined;
    for (const [i, line] of lines.entries()) {
      if (!line || this.remaining <= 0) continue;
      const binding = /\bconst\s+(\w+)\s*=\s*["'`](\/[\w./-]*)["'`]\s*;?$/.exec(line);
      if (binding) constants.set(binding[1], binding[2]);
      if (selected && this.wants("impact") && line.startsWith("import")) {
        const from = /^import\s*\{([^}]+)\}\s*from\s*["'](\.\.?\/[\w./-]+)["']/.exec(lines.slice(i, i + 40).join(" "));
        if (from) {
          const module = posix.join(posix.dirname(file), from[2]).replace(/\.[jt]sx?$/, "");
          for (const name of from[1].split(",")) {
            const [original, local = original] = name.trim().split(/\s+as\s+/);
            if (/^\w{1,80}$/.test(local)) imports.set(local, repo + "/" + module + "#" + original);
          }
        }
      }
      const code = line.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, value => " ".repeat(value.length));
      if (imports.size) {
        for (const call of code.matchAll(/\b(\w{1,80})\s*\(/g)) {
          const key = imports.get(call[1]);
          if (!key) continue;
          const uses = this.usages.get(key) ?? [];
          if (uses.length < 3 && this.remaining-- > 0) {
            uses.push({ repo, source: file + ":" + (i + 1) });
            this.usages.set(key, uses);
          }
        }
      }
      const fn = /^(?:export\s+)?(?:async\s+)?(?:function\s+(\w{1,80})|const\s+(\w{1,80})\s*=\s*(?:async\s+)?\()/.exec(line);
      if (fn) symbol = fn[1] ?? fn[2];
      else if (/^};?$/.test(line)) symbol = undefined;
      const request = /\b(?:(\w+)\.(get|post|put|patch|delete)|fetch)\s*\(/i.exec(code);
      if (!request) continue;
      const args = lines.slice(i, i + 5).join(" ").slice(request.index + request[0].length);
      const literal = /^\s*(?:\w+\(\s*)?(["'`])([^"'`\s]{1,200})\1\s*(?=[,)])/.exec(args);
      if (!literal) continue;
      const raw = literal[2].split(/[?#]/, 1)[0];
      if (!raw.startsWith("/") && !raw.startsWith("${")) continue;
      if (raw.startsWith("//") || (raw.startsWith("${") && !constants.has(raw.split("}", 1)[0].slice(2)))) continue;
      const path = raw.replace(/\$\{(\w+)\}/g, (_, name) => constants.get(name) ?? "{id}");
      const method = request[2]?.toUpperCase() ?? fetchMethod(args.slice(literal[0].length));
      const server = /^(?:app|router|server)$/i.test(request[1]);
      if (!method || (!selected && !server)) continue;
      this.endpoint({ repo, source: file + ":" + (i + 1), server, method, path: joinPath("", path), symbol });
    }
  }

  link() {
    for (const client of this.clients) {
      const { path, method, repo, source, symbol } = client;
      let matches = this.servers.get(apiKey(method, path));
      const exact = !!matches;
      if (!exact) {
        // A gateway may add one or two segments. Never guess between candidates.
        const parts = path.slice(1).split("/");
        matches = [];
        for (let i = 1; i <= 2 && i <= parts.length - 2; i++) {
          const suffix = "/" + parts.slice(i).join("/");
          const group = this.servers.get(apiKey(method, suffix));
          if (group) matches.push(...group);
        }
      }
      if (!matches?.length) continue;
      const title = method + " " + path;
      if (matches.length > 1) {
        this.emit({ kind: "impact", repo, source, title, summary: "多个候选声明，请核对路由 · " +
          matches.slice(0, 4).map(format).join(" · ") });
        continue;
      }
      const server = matches[0];
      const key = repo + "/" + source.replace(/\.[jt]sx?:\d+$/, "") + "#" + symbol;
      const upstream = symbol ? this.usages.get(key)?.map(format) ?? [] : [];
      const summary = [
        exact ? "同方法与路径模式" : "网关前缀推测，需核对",
        ...upstream, format(client), symbol, server.method + " " + server.path,
        format(server), server.symbol, server.downstream,
      ].filter(Boolean).join(" → ");
      this.emit({ kind: "impact", repo, source, title, summary });
    }
  }
}
