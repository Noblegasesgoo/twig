import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/mcp/server.js";
import { codeGraph } from "../src/services/teamGraph.js";
import { registerTeamScan } from "../src/teamScanCli.js";

let dir: string, home: string, repos: string[];
const request = "export function quote(){return fetch('/sales/quote')}";
const filters = { repo: "api", kind: "endpoint", cross_repo: true };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-query-"));
  home = join(dir, "home");
  vi.stubEnv("TWIG_HOME", home);
  for (const repo of ["app", "api"]) mkdirSync(join(dir, repo));
  repos = ["app=" + join(dir, "app"), "api=" + join(dir, "api")];
  writeFileSync(join(dir, "app/cart.ts"), "import {quote} from './http.js';\nexport function checkout(){return quote()}");
  writeFileSync(join(dir, "app/http.ts"), request);
  writeFileSync(join(dir, "api/Prices.java"), `class Prices {
  private Pricing service;
  @GetMapping("/sales/quote")
  public int get() {return service.amount();}
  @GetMapping("/internal")
  public int other() {return 0;}
}`);
  writeFileSync(join(dir, "api/Standard.java"), "class Standard implements Pricing { public int amount() {return 42;} }");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function snapshot() {
  return readdirSync(home, { recursive: true, encoding: "utf8" }).map(name => {
    const path = join(home, name), stat = statSync(path);
    return [name, stat.ino, stat.mtimeMs, stat.isFile() && readFileSync(path)];
  });
}
function check(parsed: number, reused: number, readOnly = false) {
  const args = { repos, query: "checkout", depth: 8 };
  const { index, ...report } = codeGraph({ ...args, indexed: readOnly }, !readOnly);
  expect(index).toMatchObject({ parsed, reused, stored: !readOnly });
  expect(report).toEqual(codeGraph(args));
  return report.nodes.map(n => n.name);
}

it("applies all filters only to roots and keeps upstream and downstream paths", () => {
  const report = codeGraph({ repos, ...filters });
  expect(report).not.toHaveProperty("index");
  expect(report.roots).toEqual(["api/Prices.java:3#GET /sales/quote"]);
  expect(report.nodes.map(n => n.name).sort()).toEqual(
    ["GET /sales/quote", "Prices.get", "Standard.amount", "checkout", "quote"]);
  expect(codeGraph({ repos, ...filters, query: "internal" }).matched).toBe(0);
  expect(codeGraph({ repos, repo: "app", kind: "symbol", cross_repo: true }).roots)
    .toEqual(["app/http.ts:1#quote"]);
  expect(codeGraph({ repos, kind: "file", cross_repo: true }).matched).toBe(2);
  expect(codeGraph({ repos, ...filters, limit: 1 }).truncated).toBe(true);
  expect(() => codeGraph({ repos, ...filters, focus: report.roots[0] })).toThrow(/focus/);
  expect(() => codeGraph({ repos, repo: "other" })).toThrow(/别名/);
  expect(existsSync(home)).toBe(false);
});

it("relinks unchanged callers after ambiguity, deletion, rename and same-size edits", () => {
  const file = join(dir, "app/http.ts");
  const time = new Date("2025-01-01");
  utimesSync(file, time, time);
  const names = check(4, 0);
  expect(names).toContain("Standard.amount");
  expect(check(0, 4)).toEqual(names);
  const extra = join(dir, "api/Extra.java");
  writeFileSync(extra, "class Extra implements Pricing { public int amount(){return 1;} }");
  expect(check(1, 4)).not.toContain("Standard.amount");
  rmSync(extra);
  expect(check(0, 4)).toEqual(names);
  const before = snapshot();
  writeFileSync(file, request.replace("sales", "other"));
  utimesSync(file, time, time);
  expect(check(1, 3, true)).toEqual(["checkout", "quote"]);
  expect(snapshot()).toEqual(before);
  renameSync(file, join(dir, "app/moved.ts"));
  expect(check(1, 3)).toEqual(["checkout"]);
  writeFileSync(file, request);
  expect(check(1, 4)).toEqual(names);
});

it("allows only an explicit standalone CLI clear and rejects ambiguous output and write modes", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  async function run(...options: string[]) {
    const cmd = new Command();
    registerTeamScan(cmd);
    await cmd.parseAsync(["graph", ...repos, ...options], { from: "user" });
    return JSON.parse(log.mock.lastCall![0]);
  }
  expect((await run("--incremental", "--json")).index.stored).toBe(true);
  const before = snapshot();
  for (const flag of ["--indexed", "--incremental", "--cross-repo", "--html", "--mermaid"]) {
    await expect(run("--clear-index", flag)).rejects.toThrow(/clear-index/);
  }
  await expect(run("--indexed", "--incremental")).rejects.toThrow(/indexed/);
  await expect(run("--html", "--json")).rejects.toThrow(/html/);
  expect(await run("--indexed", "--repo", "api", "--kind", "endpoint", "--cross-repo", "--json"))
    .toEqual(codeGraph({ repos, ...filters, indexed: true }));
  expect(snapshot()).toEqual(before);
  expect(await run("--clear-index", "--json")).toEqual({ cleared: true });
  expect(await run("--clear-index", "--json")).toEqual({ cleared: false });
});

it("keeps MCP read-only with a missing home, a valid index and invalid write requests", async () => {
  const client = new Client({ name: "test", version: "1" }), server = createMcpServer();
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  const args = { repos, ...filters, indexed: true };
  const call = (extra = {}) => client.callTool({ name: "code_graph", arguments: { ...args, ...extra } });
  try {
    expect((await call()).structuredContent).toMatchObject({ index: { parsed: 4, stored: false } });
    expect(existsSync(home)).toBe(false);
    codeGraph({ repos }, true);
    const before = snapshot();
    expect((await call()).structuredContent).toEqual(codeGraph(args));
    for (const op of [{ incremental: true }, { clear_index: true }, { html: true }]) {
      expect((await call(op)).isError).toBe(true);
    }
    expect(snapshot()).toEqual(before);
  } finally { await client.close(); await server.close(); }
});

it("refreshes every visited file even when a single file exceeds the symbol budget", () => {
  codeGraph({ repos }, true);
  const generated = Array.from({ length: 2001 }, (_, i) => "function f" + i + "(){}");
  writeFileSync(join(dir, "app/generated.ts"), generated.join("\n"));
  writeFileSync(join(dir, "app/http.ts"), request.replace("sales", "other"));
  const update = codeGraph({ repos, ...filters }, true);
  expect(update.stats.indexTruncated).toBe(true);
  expect(update.index).toMatchObject({ stored: true, parsed: 2, reused: 3 });
  const { index, ...hot } = codeGraph({ repos, ...filters, indexed: true });
  expect(index).toMatchObject({ parsed: 0, reused: 5 });
  expect(hot).toEqual(codeGraph({ repos, ...filters }));
  expect(hot.truncated).toBe(true);
});

it("aligns TypeScript and Vue request syntax with route lines without guessing dynamic options", () => {
  writeFileSync(join(dir, "app/http.ts"), [
    "export const quote = () => axios.get<Result<Array<number>>>('/sales/quote')",
    "export const refresh = () => fetch('/sales/quote',)",
    "export const unknown = () => fetch('/sales/quote', options)",
    "export const label = () => \"axios.get<string>('/sales/quote')\"",
  ].join("\u2028"));
  writeFileSync(join(dir, "app/view.vue"), [
    '<template>Example</template>', '<script setup lang="ts">',
    "const mounted = () => api.get<Quote>('/sales/quote')", "</script>",
  ].join("\r"));
  const args = { repos, repo: "app", kind: "symbol", cross_repo: true };
  const direct = codeGraph(args);
  expect(direct.roots).toEqual(["app/http.ts:1#quote", "app/http.ts:2#refresh", "app/view.vue:3#mounted"]);
  codeGraph(args, true);
  const { index, ...hot } = codeGraph({ ...args, indexed: true });
  expect(hot).toEqual(direct);
  expect(index?.parsed).toBe(0);
});

it("resolves dotted basenames without guessing between implementations", () => {
  writeFileSync(join(dir, "app/order.service.ts"), "export function load() {}");
  writeFileSync(join(dir, "app/read.ts"), "import { load } from './order.service'; export function read(){ load() }");
  const args = { repos, query: "read" };
  const cold = codeGraph(args);
  expect(cold.edges.map(e => e.kind).sort()).toEqual(["calls", "imports"]);
  codeGraph(args, true);
  const { index, ...hot } = codeGraph({ ...args, indexed: true });
  expect(index?.parsed).toBe(0);
  expect(hot).toEqual(cold);
  writeFileSync(join(dir, "app/order.service.js"), "export function load() {}");
  expect(codeGraph({ ...args, indexed: true }).edges).toEqual([]);
});

it("keeps inline Vue requests, wrapped fetch methods and scoped path constants across index modes", () => {
  writeFileSync(join(dir, "app/page.vue"), "<template>fetch('/manual')</template><script>function submit(){return fetch('/real')}</script>");
  writeFileSync(join(dir, "app/api.ts"), [
    "const BASE = '/public';",
    "function admin(){ const BASE = '/admin'; return fetch(`${BASE}/list`) }",
    "function list(){ return fetch(`${BASE}/list`) }",
    "function unknown(BASE: string){ return fetch(`${BASE}/list`) }",
    "function post(){ return fetch(encodeURI('/orders'), { method: 'POST' }) }",
  ].join("\n"));
  writeFileSync(join(dir, "api/routes.ts"), [
    "app.get('/manual', manual)", "app.get('/real', real)", "app.get('/admin/list', admin)",
    "app.get('/public/list', list)", "app.get('/orders', read)", "app.post('/orders', create)",
  ].join("\n"));
  const cold = codeGraph({ repos });
  expect(cold.edges.filter(e => e.kind === "requests" && !e.from.includes("http.ts"))
    .map(e => [e.from.split("#")[1], e.to.split("#")[1]])).toEqual([
      ["admin", "GET /admin/list"], ["list", "GET /public/list"], ["post", "POST /orders"], ["submit", "GET /real"],
    ]);
  expect(codeGraph({ repos }, true).index?.stored).toBe(true);
  const { index, ...hot } = codeGraph({ repos, indexed: true });
  expect(index?.parsed).toBe(0);
  expect(hot).toEqual(cold);
});

it("binds private, final and static methods to their declaring class and keeps overload IDs stable", () => {
  writeFileSync(join(dir, "api/Dispatch.java"), [
    "class Base {",
    " private void helper() {} static void check() {} final void finish() {}",
    " void run(){ helper(); Base.check(); finish(); }",
    " void load(){ helper(); } void load(int i){ check(); }",
    "}",
    "class Sub extends Base { private void helper() {} static void check() {} }",
  ].join("\n"));
  const graph = codeGraph({ repos }, true);
  const edges = graph.edges.filter(e => e.from.endsWith("#Base.run"));
  expect(edges.map(e => [e.to.split("#")[1], e.evidence])).toEqual([
    ["Base.check", "type"], ["Base.finish", "type"], ["Base.helper", "type"],
  ]);
  const ids = graph.nodes.filter(n => n.name === "Base.load").map(n => n.id);
  expect(new Set(ids).size).toBe(2);
  const reverse = [...repos].reverse();
  const indexed = codeGraph({ repos: reverse, indexed: true });
  expect(indexed.index?.parsed).toBe(0);
  expect(indexed.edges.filter(e => e.from.endsWith("#Base.run"))).toEqual(edges);
  expect(indexed.nodes.filter(n => n.name === "Base.load").map(n => n.id)).toEqual(ids);
  for (const focus of ids) {
    const expected = codeGraph({ repos, focus, direction: "downstream" });
    const { index, ...hot } = codeGraph({ repos: reverse, focus, direction: "downstream", indexed: true });
    expect(hot.edges).toEqual(expected.edges);
  }
});
