import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, linkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, beforeEach, afterEach, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { Command } from "commander";
import { registerTeamScan } from "../src/teamScanCli.js";
import { codeGraph } from "../src/services/teamGraph.js";

let dir: string, repos: string[];
function put(path: string, body: string) { writeFileSync(join(dir, path), body); }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-graph-"));
  for (const d of ["app", "api"]) mkdirSync(join(dir, d));
  repos = ["app=" + join(dir, "app"), "api=" + join(dir, "api")];
  put("app/view.ts", "import { send as save } from './http.js';\nexport function submit() { return save() }");
  put("app/http.ts", "export function send() {\n return fetch('/store/items/42?extra=hidden');\n}");
  put("api/Items.java", `@RequestMapping("/store")
class Items {
  private ItemService service;
  @GetMapping("/items/42")
  public String list() { return service.load(); }
}`);
  put("api/Impl.java", "class Impl implements ItemService { public String load(){ return read(); }\n String read(){return null;} }");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("traces from an aliased import through HTTP to a unique implementation and back", () => {
  const page = codeGraph({ repos, query: "submit", depth: 8 });
  const names = page.nodes.map(n => n.name);
  expect(names).toEqual(["submit", "send", "GET /store/items/42", "Items.list", "Impl.load", "Impl.read"]);
  expect(page.edges.map(e => [e.kind, e.evidence, e.line])).toEqual([
    ["calls", "relative", 2], ["requests", "route", 2], ["handles", "route", 4],
    ["calls", "implementation", 5], ["calls", "type", 1],
  ]);
  const ids = page.nodes.map(n => n.id);
  const upstream = codeGraph({ repos, focus: ids.at(-1), depth: 8, direction: "upstream" });
  expect(upstream.paths.at(-1)).toEqual({ direction: "upstream", ids: ids.reverse() });
  expect(upstream.truncated).toBe(false);
  expect(JSON.stringify(upstream)).not.toContain("extra");
  expect(codeGraph({ repos, query: "submit", depth: 1 })).toMatchObject({ truncated: true });
  const affected = codeGraph({ repos, focus: "api/Impl.java", direction: "upstream" });
  expect(affected.paths.at(-1)?.ids).toEqual(["api/Impl.java", "api/Items.java", "app/http.ts", "app/view.ts"]);
  expect(codeGraph({ repos, focus: "app/http.ts", direction: "upstream" }).edges).toEqual([
    { kind: "imports", evidence: "relative", from: "app/view.ts", to: "app/http.ts", line: 1 },
  ]);
});

it("distinguishes gateway inferences from ambiguous routes and implementations", () => {
  put("app/http.ts", "export function send() { return fetch('/proxy/store/items/42') }");
  const query = () => codeGraph({ repos, query: "submit", depth: 8 });
  expect(query().edges[1].evidence).toBe("gateway");
  put("api/Second.java", "class Second implements ItemService { public String load(){return null;} }");
  expect(query().nodes.at(-1)?.name).toBe("Items.list");
  put("api/Extra.java", 'class Extra {\n@GetMapping("/store/items/42")\npublic String run(){return null;}\n}');
  expect(query().nodes.map(n => n.name)).toEqual(["submit", "send"]);
  expect(query().stats.unresolved).toBeGreaterThan(0);
});

it("does not follow links, execute scripts, export text, or emit secret-like identifiers", () => {
  put("app/.hidden.js", "export function hidden(){}");
  put("app/secrets.ts", "export function hidden(){}");
  put("app/app.ts", "throw Error('never-execute'); export function privateToken(){}; export const load = () => 'raw-value';");
  put("outside.ts", "export function hidden(){}");
  linkSync(join(dir,"outside.ts"), join(dir,"app/hard.ts"));
  symlinkSync(join(dir,"outside.ts"), join(dir,"app/link.ts"));
  const page = codeGraph({ repos });
  expect(JSON.stringify(page)).not.toMatch(/hidden|privateToken|never-execute|raw-value|outside|hard\.ts|link\.ts/);
  expect(JSON.stringify(page)).not.toContain(dir);
  expect(page.nodes.some(n => n.name === "load")).toBe(true);
  expect(readdirSync(join(dir,"app")).sort()).toEqual([".hidden.js","app.ts","hard.ts","http.ts","link.ts","secrets.ts","view.ts"]);
});

it("rebuilds after edits, skips ambiguous modules and rejects invalid options", () => {
  const inspect = () => codeGraph({ repos, query: "submit" });
  expect(inspect().edges.length).toBeGreaterThan(0);
  put("app/http.js", "export function send(){}");
  expect(inspect().edges).toEqual([]);
  for (const wrong of [{depth:9}, {limit:0}, {repos:[]}, {query:"xx",focus:"abc"}, {direction:"sideways"}, {send:true}])
    expect(() => codeGraph({ repos, ...wrong })).toThrow();
});

it("serves the same graph via the local read-only MCP tool", async () => {
  const client = new Client({ name: "test", version: "1" });
  const server = createMcpServer();
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  try {
    const tool = (await client.listTools()).tools.find(t => t.name === "code_graph");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    const args = { repos, query: "submit", depth: 6 };
    const result = await client.callTool({ name: "code_graph", arguments: args });
    expect(result.structuredContent).toEqual(codeGraph(args));
    expect((await client.callTool({ name: "code_graph", arguments: { repos, limit: -1 } })).isError).toBe(true);
  } finally { await client.close(); await server.close(); }
});

it("binds HTTP to actual script calls and a named Express handler, not template text", () => {
  put("app/Page.vue", `<template>
  <code>fetch('/list')</code>
</template>
<script>
function run(){ return fetch('/list'); } function unrelated(){}
</script>`);
  put("api/routes.js", "function list() {}\nrouter.get('/list', list)");
  const graph = codeGraph({ repos, query: "GET /list", full: true });
  expect(graph.nodes.map(n => n.name).sort()).toEqual(["GET /list", "list", "run"]);
  expect(graph.edges.find(e => e.kind === "requests")?.line).toBe(5);
  expect(graph.full).toBe(true);
});

it("prints an offline diagram with the same edge direction and no absolute paths", async () => {
  const cli = new Command();
  registerTeamScan(cli);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await cli.parseAsync(["graph", ...repos, "--focus", "api/Impl.java", "--direction", "upstream", "--mermaid"], { from: "user" });
    const output = log.mock.calls[0][0];
    expect(output).toContain("flowchart LR");
    expect(output).toContain("n1 -->|depends · implementation · L5| n0");
    expect(output).toContain('n0["api/Impl.java"]');
    expect(output).not.toContain(dir);
    const invalid = new Command();
    registerTeamScan(invalid);
    await expect(invalid.parseAsync(["graph", ...repos, "--json", "--mermaid"], { from: "user" })).rejects.toThrow();
  } finally { log.mockRestore(); }
});

it("bounds partial and invalid inputs while retaining independent files", () => {
  put("app/malformed.js", "function incomplete(");
  put("app/deep.ts", "(".repeat(10000) + "run()" + ")".repeat(10000));
  const report = codeGraph({ repos, full: true, query: "submit" });
  expect(report.stats).toMatchObject({ skipped: 2, indexTruncated: true });
  expect(report.truncated).toBe(true);
  expect(report.nodes.some(n => n.name === "submit")).toBe(true);
  expect(() => codeGraph({ repos, full: "true" })).toThrow();
});

it("keeps Spring client interfaces out of server matching, even beside a real controller", () => {
  put("api/Client.java", `@org.springframework.cloud.openfeign.FeignClient(name = "inventory")
interface Inventory {
  @GetMapping("/store/items/42")
  String duplicate();
  @GetMapping("/client/only")
  public String other();
}
class Local {
  @GetMapping("/real")
  public String get() { return ""; }
}`);
  const all = codeGraph({ repos });
  expect(all.nodes.filter(n => n.kind === "endpoint").map(n => n.name).sort())
    .toEqual(["GET /real", "GET /store/items/42"]);
  const traced = codeGraph({ repos, query: "submit" });
  expect(traced.nodes.map(n => n.name)).toContain("Items.list");
});

it("ignores mapping examples in Java text blocks without hiding a real handler", () => {
  put("api/Guide.java", `class Guide {
  String example = """
    @GetMapping("/store/items/42")
    public String fake() { return ""; }
    """;
  @GetMapping("/actual")
  String actual() { return ""; }
}`);
  const all = codeGraph({ repos });
  expect(all.nodes.filter(n => n.kind === "endpoint").map(n => n.name).sort())
    .toEqual(["GET /actual", "GET /store/items/42"]);
  expect(codeGraph({ repos, query: "submit" }).nodes.map(n => n.name)).toContain("Items.list");
  expect(codeGraph({ repos, query: "GET /actual" }).nodes.map(n => n.name)).toContain("Guide.actual");
});

it("isolates route prefixes of sibling and nested controllers in one Java file", () => {
  put("api/Many.java", `@RequestMapping("/legacy")
interface Contract {
  @GetMapping("/only")
  String only();
}
@RequestMapping("/first")
final class First {
  @GetMapping("/read")
  public void read() {}
  @RequestMapping("/nested")
  static class Inner {
    @GetMapping("/read")
    public void get() {}
  }
  @GetMapping("/later")
  public void later() {}
}
class Second {
  @GetMapping("/read")
  public void list() {}
}`);
  const all = codeGraph({ repos });
  expect(all.nodes.filter(n => n.source === "Many.java" && n.kind === "endpoint").map(n => n.name).sort())
    .toEqual(["GET /first/later", "GET /first/read", "GET /nested/read", "GET /read"]);
});
