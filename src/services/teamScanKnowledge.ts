import { posix } from "node:path";
import { hash } from "node:crypto";
import type { ScanItem, ScanKind } from "../domain/teamScan.js";
import { tableFacts } from "./teamScanTables.js";
import type { IndexBudget } from "./teamScanBudget.js";

interface Location { repo: string; source: string }
export interface Endpoint extends Location {
  server: boolean;
  method: string;
  path: string;
  symbol?: string;
  downstream?: string;
}

// Only the join key is needed outside this file. Never cache raw import strings.
export interface FileLinks {
  routes: Endpoint[];
  uses: [string, Location[]][];
}

export interface LinkSource {
  clients: Iterable<Endpoint>;
  serversFor(key: string): Endpoint[] | undefined;
  usesFor(key: string): Location[] | undefined;
}

// Comments or masked literals can separate these names from the opening parenthesis.
const requestName = /\b(?:(\w+)\.(get|post|put|patch|delete)|fetch)\b/i;
const requestCall = new RegExp(requestName.source + "\\s*\\(", "i");

function format(loc: Location) { return loc.repo + "/" + loc.source; }
export function apiKey(method: string, path: string) {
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
  const marker = sql ? /['"`$]|\/\*|--|<!--/g : /['"`]|\/[/*]|<!--/g;
  let block = "";
  let quote = "";
  let rules = 0;
  return body.split("\n").map((raw, i) => {
    const line = raw.trim();
    if (!quote && (!block || block === "*/") && rules < 12 && line.length <= 4096 &&
      (block || line.startsWith("/*") || line.startsWith(sql ? "--" : "//"))) {
      // Only the comment prefix can be published or cached. The lexer still needs the entire line.
      const prefix = block || line.startsWith("/*") ? line.split("*/", 1)[0].trimEnd() : line;
      const comment = /^(?:\/\/|\/\*+|\*|--)?\s*(?:@rule\b|业务规则|business rule)\s*[:：]?\s*(.+?)\s*$/i.exec(prefix);
      if (comment) { rule(i + 1, comment[1]); rules++; }
    }
    let code = "";
    for (let j = 0; j < line.length;) {
      if (!block && !quote) {
        marker.lastIndex = j;
        const next = marker.exec(line);
        if (!next) {
          if (j === 0) return line.length > 4096 ? "" : line;
          code += line.slice(j);
          break;
        }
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
        code += continued || quote || (sql && !/^["`][\w.]+["`]$/.test(literal)) ? " " : literal;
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

  constructor(
    private readonly budget: IndexBudget,
    private readonly emit: (item: ScanItem) => void,
    private readonly safe: (text: string) => boolean,
    private readonly wants: (kind: ScanKind) => boolean,
  ) {}

  *inspect(repo: string, source: string, body: string, selected: boolean, mappingBases?: ReadonlyMap<number, number>): Generator<void, boolean> {
    // Comments and masked literals never join tokens. A missing required token
    // rules out the fact, but any possible match still needs full parsing.
    // Relative imports alone may contribute upstream calls to a different file.
    const java = /\.java$/i.test(source);
    const routes = this.wants("api") || this.wants("impact");
    const spring = routes && java && body.includes("Mapping");
    const web = routes && /\.(?:[jt]sx?|vue)$/i.test(source) && body.includes("(") &&
      (requestName.test(body) ||
        (selected && this.wants("impact") && /["']\.\.?\//.test(body)));
    const tables = selected && ((this.wants("table") && /\.sql$/i.test(source)) ||
      (this.wants("impact") && (java ? /@table/i.test(body) : /\.xml$/i.test(source))));
    const rules = selected && this.wants("rule");
    if (!spring && !web && !tables && (!rules || !/@rule|业务规则|business rule/i.test(body))) return true;
    // codeLines reports at most twelve rule comments, before any routes.
    const comments: ScanItem[] = [];
    const lines = codeLines(source, body, (line, summary) => {
      if (!rules) return;
      if (summary.length > 180 || !this.safe(summary) || /[<>{}\[\]=\\]|[\w-]{24,}|\d(?:[ -]?\d){6}/.test(summary)) return;
      comments.push({ kind: "rule", repo, source: source + ":" + line, title: "业务规则", summary });
    });
    for (const comment of comments) {
      if (!(yield* this.budget.take())) return false;
      this.emit(comment);
    }
    if (spring && !(yield* this.spring(repo, source, lines, mappingBases))) return false;
    if (web && !(yield* this.web(repo, source, lines, selected))) return false;
    if (tables) {
      for (const item of tableFacts(repo, source, lines)) {
        if (!(yield* this.budget.take())) return false;
        if (this.safe(item.title) && this.safe(item.summary)) this.emit(item);
      }
    }
    return true;
  }

  private *endpoint(route: Endpoint) {
    const { method, path, server, repo, source } = route;
    if (path.length > 142 || !this.safe(path)
      || !/^\/(?:[\w.:-]|\{\w+\}|\/)*$/.test(path) || path.includes("..")) return true;
    if (!(yield* this.budget.take())) return false;
    if (route.symbol && !this.safe(route.symbol)) delete route.symbol;
    if (route.downstream && !this.safe(route.downstream)) delete route.downstream;
    const key = apiKey(method, path);
    const endpoints = server ? (this.servers.get(key) ?? []) : this.clients;
    endpoints.push(route);
    if (server) this.servers.set(key, endpoints);
    const summary = (server ? "服务端声明" : "客户端请求") + (route.symbol ? " · " + route.symbol : "")
      + (route.downstream ? " → " + route.downstream : "");
    this.emit({ kind: "api", repo, source, title: method + " " + path, summary });
    return true;
  }

  private *spring(repo: string, file: string, lines: string[], mappingBases?: ReadonlyMap<number, number>) {
    // Graph callers supply Java declaration locations. Plain scan keeps its existing extraction.
    const prefixes = new Map<number, string | undefined>();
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
      if (mappingBases) {
        const prefix = mappingBases.get(i + 1);
        if (prefix === undefined) continue;
        if (prefix === i + 1) {
          prefixes.set(prefix, dynamic ? undefined : literal ?? "");
          continue;
        }
        base = prefix ? prefixes.get(prefix) : "";
      } else if (!inClass) { base = dynamic ? undefined : literal ?? ""; continue; }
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
      if (!(yield* this.endpoint({ repo, source: file + ":" + (i + 1), server: true, method,
        path: joinPath(base, literal ?? ""), symbol, downstream }))) return false;
    }
    return true;
  }

  private *web(repo: string, file: string, lines: string[], selected: boolean) {
    const constants = new Map<string, string>();
    const imports = new Map<string, string>();
    let symbol: string | undefined;
    for (const [i, line] of lines.entries()) {
      if (!line) continue;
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
      const fn = /^(?:export\s+)?(?:async\s+)?(?:function\s+(\w{1,80})|const\s+(\w{1,80})\s*=\s*(?:async\s+)?\()/.exec(line);
      if (fn) symbol = fn[1] ?? fn[2];
      else if (/^};?$/.test(line)) symbol = undefined;
      if (!line.includes("(")) continue;
      const code = line.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, value => " ".repeat(value.length));
      if (imports.size) {
        for (const call of code.matchAll(/\b(\w{1,80})\s*\(/g)) {
          const key = imports.get(call[1]);
          if (!key) continue;
          const uses = this.usages.get(key) ?? [];
          if (uses.length < 3) {
            if (!(yield* this.budget.take())) return false;
            uses.push({ repo, source: file + ":" + (i + 1) });
            this.usages.set(key, uses);
          }
        }
      }
      const request = requestCall.exec(code);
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
      if (!(yield* this.endpoint({ repo, source: file + ":" + (i + 1), server, method, path: joinPath("", path), symbol }))) return false;
    }
    return true;
  }

  fileLinks(): FileLinks {
    const routes = [...this.clients];
    for (const group of this.servers.values()) for (const endpoint of group) routes.push(endpoint);
    return { routes, uses: Array.from(this.usages, ([key, uses]) => [hash("sha256", key), uses]) };
  }

  link(graph?: LinkSource) {
    const servers = (key: string) => graph ? graph.serversFor(key) : this.servers.get(key);
    for (const client of graph ? graph.clients : this.clients) {
      const { path, method, repo, source, symbol } = client;
      let matches = servers(apiKey(method, path));
      const exact = !!matches;
      if (!exact) {
        // A gateway may add one or two segments. Never guess between candidates.
        const parts = path.slice(1).split("/");
        matches = [];
        for (let i = 1; i <= 2 && i <= parts.length - 2; i++) {
          const suffix = "/" + parts.slice(i).join("/");
          const group = servers(apiKey(method, suffix));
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
      const upstream = symbol ? (graph ? graph.usesFor(hash("sha256", key)) : this.usages.get(key))?.map(format) ?? [] : [];
      const summary = [
        exact ? "同方法与路径模式" : "网关前缀推测，需核对",
        ...upstream, format(client), symbol, server.method + " " + server.path,
        format(server), server.symbol, server.downstream,
      ].filter(Boolean).join(" → ");
      this.emit({ kind: "impact", repo, source, title, summary });
    }
  }
}
