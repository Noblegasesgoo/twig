import { posix } from "node:path";
import { hash } from "node:crypto";
import type { Endpoint, ScanItem, ScanKind } from "../domain/teamScan.js";
import type { GraphSymbol, GraphUnit } from "../domain/teamGraph.js";
import { javaFacts } from "./teamGraphJava.js";
import { webGraphInput } from "./teamGraphWeb.js";
import { tableFacts } from "./teamScanTables.js";
import type { IndexBudget } from "./teamScanBudget.js";

interface Location { repo: string; source: string }
export type { Endpoint } from "../domain/teamScan.js";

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

function format(loc: Location) { return loc.repo + "/" + loc.source; }
export function apiKey(method: string, path: string) {
  return method + " " + path.replace(/\{[a-z_]\w*\}|:[a-z_]\w*/ig, "{}");
}

function joinPath(base: string, path: string) {
  return ("/" + base + "/" + path).replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

// Preserve line numbers. Strip comments and SQL values before looking for facts,
// including when a comment or literal crosses into a later line.
function codeLines(source: string, body: string, rule: (line: number, text: string) => void) {
  const java = /\.java$/i.test(source);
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
      } else if (java && (!quote && line.startsWith('"""', j) || quote === '"""')) {
        if (!quote) { quote = '"""'; j += 3; }
        while (j < line.length) {
          if (line.startsWith('"""', j)) { quote = ""; j += 3; break; }
          j += line[j] === "\\" ? 2 : 1;
        }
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
    if (!sql && quote !== '"""' && quote !== "`") quote = "";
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

  *inspect(repo: string, source: string, body: string, selected: boolean, parsed?: ReturnType<typeof webGraphInput>): Generator<void, boolean> {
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
    const hasRules = rules && /@rule|业务规则|business rule/i.test(body);
    if (!spring && !web && !tables && !hasRules) return true;
    // codeLines reports at most twelve rule comments, before any routes.
    const comments: ScanItem[] = [];
    const lines = spring || tables || hasRules ? codeLines(source, body, (line, summary) => {
      if (!rules) return;
      if (summary.length > 180 || !this.safe(summary) || /[<>{}\[\]=\\]|[\w-]{24,}|\d(?:[ -]?\d){6}/.test(summary)) return;
      comments.push({ kind: "rule", repo, source: source + ":" + line, title: "业务规则", summary });
    }) : [];
    for (const comment of comments) {
      if (!(yield* this.budget.take())) return false;
      this.emit(comment);
    }
    if (spring) {
      const downstream = new Map<GraphSymbol, string>();
      const facts = parsed?.facts ?? javaFacts(source, body, downstream);
      if (!(yield* this.spring(repo, source, lines, facts, downstream))) return false;
    }
    if (web) {
      // Legacy scans also accept script-only Vue fragments without a wrapper.
      const name = /\.vue$/i.test(source) && !/<(?:template|script|style)\b/i.test(body) ? "fragment.ts" : source;
      if (!(yield* this.web(repo, source, parsed ?? webGraphInput(name, body), selected))) return false;
    }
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
    if (route.symbol && (route.symbol.length > 80 || !this.safe(route.symbol))) delete route.symbol;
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

  private *spring(repo: string, file: string, lines: string[], facts: GraphUnit, downstreams: Map<GraphSymbol, string>) {
    const prefixes = new Map<number, string | undefined>();
    for (const [i, line] of lines.entries()) {
      const mapping = /^@(Request|Get|Post|Delete|Put|Patch)Mapping\b/.exec(line);
      if (!mapping) continue;
      const rest = lines.slice(i, i + 5).join(" ").slice(mapping[0].length).trimStart();
      const annotation = rest.startsWith("(") ? rest.split(")", 1)[0] : "";
      const literal = /(?:^\(|\b(?:value|path)\s*=)\s*"([^"]*)"\s*(?=,|$)/.exec(annotation)?.[1];
      const dynamic = literal === undefined && /\(\s*\S/.test(annotation) &&
        (/\b(?:value|path)\s*=/.test(annotation) || !/^\(\s*\w+\s*=/.test(annotation));
      const prefix = facts.mappingBases?.get(i + 1);
      if (prefix === undefined) continue;
      if (prefix === i + 1) {
        prefixes.set(prefix, dynamic ? undefined : literal ?? "");
        continue;
      }
      const base = prefix ? prefixes.get(prefix) : "";
      if (base === undefined || dynamic) continue;
      const method = mapping[1] === "Request" ? /RequestMethod\.(GET|POST|DELETE|PUT|PATCH)/.exec(annotation)?.[1]
        : mapping[1].toUpperCase();
      if (!method) continue;
      const handler = facts.httpSites?.get(i + 1)?.handler;
      const symbol = handler?.name;
      const downstream = handler && downstreams.get(handler);
      if (!(yield* this.endpoint({ repo, source: file + ":" + (i + 1), server: true, method,
        path: joinPath(base, literal ?? ""), symbol, downstream }))) return false;
    }
    return true;
  }

  private *web(repo: string, file: string, input: ReturnType<typeof webGraphInput>, selected: boolean) {
    if (selected && this.wants("impact")) {
      for (const call of input.facts.calls) {
        if (!call.module) continue;
        const module = posix.join(posix.dirname(file), call.module).replace(/\.[jt]sx?$/, "");
        const key = repo + "/" + module + "#" + call.name;
        const uses = this.usages.get(key) ?? [];
        if (uses.length >= 3) continue;
        if (!(yield* this.budget.take())) return false;
        uses.push({ repo, source: file + ":" + call.line });
        this.usages.set(key, uses);
      }
    }
    for (const { line, method, path, server, symbol } of input.requests) {
      if (!selected && !server) continue;
      if (!(yield* this.endpoint({ repo, source: file + ":" + line, server, method, path: joinPath("", path), symbol }))) return false;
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
