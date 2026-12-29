import { posix } from "node:path";
import { z } from "zod";
import type { GraphFacts, GraphNode, GraphEdge, GraphUnit, GraphSymbol, GraphOptions } from "../domain/teamGraph.js";
import { scanRoots, visitCode, safeScanText } from "./teamScan.js";
import { IndexBudget } from "./teamScanBudget.js";
import { KnowledgeIndex, apiKey, type Endpoint } from "./teamScanKnowledge.js";
import { javaFacts } from "./teamGraphJava.js";
import { webGraphInput } from "./teamGraphWeb.js";
import { GraphCache } from "./teamGraphCache.js";
import { queryGraph } from "./teamGraphQuery.js";

const input = z.strictObject({
  repos: z.array(z.string().max(4096)).min(1).max(16),
  full: z.boolean().optional(),
  indexed: z.boolean().optional(),
  repo: z.string().min(1).max(32).optional(),
  kind: z.enum(["file", "symbol", "endpoint"]).optional(),
  cross_repo: z.boolean().optional(),
  query: z.string().trim().min(1).max(256).optional(),
  focus: z.string().min(1).max(640).optional(),
  direction: z.enum(["upstream", "downstream", "both"]).optional(),
  depth: z.int().min(1).max(8).optional(),
  limit: z.int().min(1).max(200).optional(),
}).refine(o => !(o.query && o.focus));

type Unit = GraphUnit & { file: GraphNode; routes: Endpoint[] };
type Target = { node: GraphNode; evidence: GraphEdge["evidence"] };
type Index = Map<string, GraphNode | null>;

// Keep ambiguity, not the first match. Do not dereference module specifiers on disk.
function register(index: Index, key: string, node: GraphNode) {
  const old = index.get(key);
  index.set(key, old === undefined || old === node ? node : null);
}
function resolveModule(files: Map<string, Unit>, file: GraphNode, specifier: string) {
  if (!/^\.\.?\//.test(specifier) || specifier.length > 512 || specifier.includes("\\")) return;
  const path = posix.join(posix.dirname(file.source), specifier);
  if (path === ".." || path.startsWith("../")) return;
  const base = file.repo + "/" + path;
  const choices = [base];
  if (/\.jsx?$/.test(base)) choices.push(base.replace(/\.jsx?$/, ".ts"), base.replace(/\.jsx?$/, ".tsx"));
  if (!/\.(?:[jt]sx?|vue)$/i.test(path)) {
    for (const suffix of [".ts", ".tsx", ".js", ".jsx", ".vue"]) choices.push(base + suffix, base + "/index" + suffix);
  }
  const present = choices.filter(name => files.has(name));
  return present.length === 1 ? files.get(present[0]) : undefined;
}

function endpoints(repo: string, source: string, body: string, input: ReturnType<typeof webGraphInput>) {
  const budget = new IndexBudget();
  budget.remaining = 1000;
  budget.final = true;
  const index = new KnowledgeIndex(budget, () => {}, safeScanText, kind => kind === "api");
  const complete = index.inspect(repo, source, body, true, input).next().value;
  return { routes: index.fileLinks().routes, complete: complete === true };
}

const standard = { nodes: 80_000, facts: 150_000 };
const extended = { nodes: 260_000, facts: 600_000 };

// The write capability is deliberately separate from the MCP input object.
export function codeGraph(raw: unknown, updateIndex = false) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) throw new Error("请核对仓库、查询条件、方向、深度（1–8）和节点上限（1–200）");
  const { repos, full = false, indexed = false, ...options } = parsed.data;
  if (options.focus && (options.repo || options.kind || options.cross_repo)) {
    throw new Error("精确节点 focus 不能与起点筛选组合");
  }
  if (indexed && updateIndex) throw new Error("--indexed 与 --incremental 只能选一种");
  if (options.repo && !scanRoots(repos).some(r => r.repo === options.repo)) throw new Error("未提供所选仓库别名");
  const mode = updateIndex ? "incremental" as const : "read-only" as const;
  const cache = updateIndex || indexed ? new GraphCache(repos, indexed) : undefined;
  try {
    const graph = new CodeGraph(full ? extended : standard, cache);
    const repositories = visitCode(repos, (repo, source, body) => graph.inspect(repo, source, body), full);
    const report = graph.result(options);
    // A per-file parse limit is part of its cached facts. Only a shortened walk
    // risks replacing a complete snapshot with a subset of the input files.
    const partial = graph.missedFiles || repositories.some(r => r.truncated);
    const truncated = report.truncated || partial;
    return { version: 1, preview: true, full, repositories, ...report, truncated,
      ...(cache ? { index: { mode, ...cache.finish(partial) } } : {}) };
  } catch (error) {
    cache?.abort();
    throw error;
  }
}

function extract(repo: string, source: string, body: string, java: boolean): GraphFacts {
  const input = java ? { facts: javaFacts(source, body), requests: [] } : webGraphInput(source, body);
  const { facts } = input;
  if (facts.skipped) return { facts, routes: [], complete: true };
  return { facts, ...endpoints(repo, source, body, input) };
}

class CodeGraph {
  private nodes: GraphNode[] = [];
  private edges: GraphEdge[] = [];
  private files = new Map<string, Unit>();
  private symbols = new Map<GraphSymbol, GraphNode>();
  private exports: Index = new Map();
  private methods: Index = new Map();
  private implementations = new Map<string, string | null>();
  private declarations = new Map<string, string | null>();
  private servers: Index = new Map();
  private ids = new Map<string, number>();
  private nonVirtual = new Set<GraphNode>();
  private remaining: number;
  constructor(private readonly limits: typeof standard, private readonly cache?: GraphCache) { this.remaining = limits.facts; }
  missedFiles = false;
  private incomplete = false;
  private skipped = 0;
  private unresolved = 0;

  private node(kind: GraphNode["kind"], repo: string, source: string, line: number, name: string) {
    const file = repo + "/" + source;
    const base = kind === "file" ? file : file + ":" + line + "#" + name;
    const ordinal = this.ids.get(base) ?? 0;
    this.ids.set(base, ordinal + 1);
    const id = ordinal ? base + "~" + ordinal : base;
    const node = { id, kind, repo, source, line, name };
    this.nodes.push(node);
    return node;
  }

  inspect(repo: string, source: string, body: string) {
    if (!this.remaining || this.nodes.length >= this.limits.nodes) {
      this.missedFiles = true;
      this.incomplete = true;
      return;
    }
    const java = /\.java$/i.test(source);
    const compute = () => extract(repo, source, body, java);
    const found = this.cache ? this.cache.get(repo, source, body, compute) : compute();
    const { facts } = found;
    if (facts.truncated) this.incomplete = true;
    if (facts.skipped) { this.skipped++; return; }
    const routes = found.routes.filter(route => {
      const line = lineOf(route);
      // An interface mapping (e.g. Feign) alone does not establish a server.
      // Exclude before registering routes so it cannot shadow a real controller.
      if (java && facts.interfaceRanges?.some(r => r.start <= line && line <= r.end)) return false;
      const site = facts.httpSites?.get(line);
      if (site === null) this.unresolved++;
      return !!site;
    });
    const count = facts.imports.length + facts.calls.length + routes.length + (facts.types?.length ?? 0);
    if (this.nodes.length + 1 + facts.symbols.length + routes.length > this.limits.nodes || count > this.remaining) {
      this.incomplete = true;
      this.remaining = 0;
      return;
    }
    if (!found.complete) this.incomplete = true;
    this.remaining -= count;
    const file = this.node("file", repo, source, 1, posix.basename(source));
    this.files.set(file.id, { ...facts, file, routes });
    for (const { name, bases } of facts.types ?? []) {
      const key = repo + "/" + name;
      this.declarations.set(key, this.declarations.has(key) ? null : source);
      for (const base of bases) {
        const parent = repo + "/" + base;
        this.implementations.set(parent, this.implementations.has(parent) ? null : key);
      }
    }
    for (const symbol of facts.symbols) {
      const name = symbol.owner ? symbol.owner + "." + symbol.name : symbol.name;
      if (name.length > 192 || !safeScanText(name)) continue;
      const node = this.node("symbol", repo, source, symbol.line, name);
      this.symbols.set(symbol, node);
      for (const alias of symbol.exported ?? []) register(this.exports, file.id + "#" + alias, node);
      const owner = java ? repo + "/" + symbol.owner : file.id + "/" + (symbol.owner ?? "");
      if (symbol.nonVirtual) this.nonVirtual.add(node);
      register(this.methods, owner + "#" + symbol.name, node);
    }
    for (const endpoint of routes) {
      if (!endpoint.server) continue;
      const line = lineOf(endpoint);
      const node = this.node("endpoint", repo, source, line, endpoint.method + " " + endpoint.path);
      register(this.servers, apiKey(endpoint.method, endpoint.path), node);
      // The Spring annotation precedes the method. Never use a nearby service
      // name as proof of a call, or an unrelated preceding Express function.
      const handler = facts.httpSites?.get(line)?.handler;
      if (handler) this.connect(node, this.symbols.get(handler), "handles", "route", line);
    }
  }

  private connect(from: GraphNode | undefined, to: GraphNode | null | undefined,
    kind: GraphEdge["kind"], evidence: GraphEdge["evidence"], line: number) {
    if (!from || !to) { this.unresolved++; return; }
    if (this.edges.length >= this.limits.facts) { this.incomplete = true; return; }
    this.edges.push({ from: from.id, to: to.id, kind, evidence, line });
    // A file query follows the same cross-file evidence without inventing
    // calls between unrelated functions in the files.
    if ((kind === "requests" || (kind === "calls" && evidence !== "relative")) &&
        (from.repo !== to.repo || from.source !== to.source)) {
      this.connect(this.files.get(from.repo + "/" + from.source)?.file,
        this.files.get(to.repo + "/" + to.source)?.file, "depends", evidence, line);
    }
  }

  private javaTarget(repo: string, owner: string, name: string): Target | undefined {
    const key = repo + "/" + owner;
    const node = this.methods.get(key + "#" + name);
    if (this.declarations.get(key) === null || node === null) return;
    if (node && this.nonVirtual.has(node)) return { node, evidence: "type" };
    const impl = this.implementations.get(key);
    if (impl === null) return;
    if (impl && this.declarations.get(impl)) {
      const target = this.methods.get(impl + "#" + name);
      if (target === null) return;
      if (target) return { node: target, evidence: "implementation" };
    }
    if (node) return { node, evidence: "type" };
  }

  private routeTarget(route: Endpoint): Target | undefined {
    const { method, path } = route;
    const exact = this.servers.get(apiKey(method, path));
    if (exact === null) return;
    if (exact) return { node: exact, evidence: "route" };
    const parts = path.slice(1).split("/");
    let candidate: GraphNode | undefined;
    for (let i = 1; i <= 2 && i <= parts.length - 2; i++) {
      const found = this.servers.get(apiKey(method, "/" + parts.slice(i).join("/")));
      if (found === undefined) continue;
      if (!found || candidate) return;
      candidate = found;
    }
    if (candidate) return { node: candidate, evidence: "gateway" };
  }

  private link(unit: Unit) {
    const { file } = unit;
    for (const item of unit.imports) {
      this.connect(file, resolveModule(this.files, file, item.module)?.file, "imports", "relative", item.line);
    }
    for (const call of unit.calls) {
      const from = this.symbols.get(call.from);
      if (call.target) {
        this.connect(from, this.symbols.get(call.target), "calls", "local", call.line);
      } else if (call.module) {
        const other = resolveModule(this.files, file, call.module);
        this.connect(from, other && this.exports.get(other.file.id + "#" + call.name), "calls", "relative", call.line);
      } else if (call.owner && /\.java$/i.test(file.source)) {
        const target = this.javaTarget(file.repo, call.owner, call.name);
        this.connect(from, target?.node, "calls", target?.evidence ?? "type", call.line);
      } else {
        const id = file.id + "/" + (call.owner ?? "") + "#" + call.name;
        this.connect(from, this.methods.get(id), "calls", "local", call.line);
      }
    }
    for (const route of unit.routes) {
      if (route.server) continue;
      const line = lineOf(route);
      const caller = unit.httpSites?.get(line)?.from;
      const from = caller ? this.symbols.get(caller) : file;
      const target = this.routeTarget(route);
      this.connect(from, target?.node, "requests", target?.evidence ?? "route", line);
    }
  }

  result(options: GraphOptions) {
    for (const unit of this.files.values()) this.link(unit);
    const files = this.files.size;
    // A large scan need not retain file facts and lookup maps while sorting edges.
    this.files.clear();
    this.symbols.clear();
    this.exports.clear();
    this.methods.clear();
    this.declarations.clear();
    this.implementations.clear();
    this.servers.clear();
    this.ids.clear();
    this.nonVirtual.clear();
    const page = queryGraph(this.nodes, this.edges, options);
    return { ...page, truncated: page.truncated || this.incomplete,
      stats: { files, nodes: this.nodes.length, edges: this.edges.length,
        unresolved: this.unresolved, skipped: this.skipped, indexTruncated: this.incomplete } };
  }
}

function lineOf(endpoint: Endpoint) {
  return Number(endpoint.source.slice(endpoint.source.lastIndexOf(":") + 1));
}
