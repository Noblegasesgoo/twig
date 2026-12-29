import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { scanTeam } from "../src/services/teamScan.js";

let root: string, repos: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-knowledge-"));
  repos = ["server", "web"].map(repo => {
    mkdirSync(join(root, repo));
    return repo + "=" + join(root, repo);
  });
});
afterEach(() => { rmSync(root, { force: true, recursive: true }); });

it("traces an imported call through a possible gateway and Spring handler into the service", () => {
  writeFileSync(join(root, "web/component.vue"), [
    'import {', 'quote as calculate', '} from "./api";', 'await calculate()',
  ].join("\n"));
  writeFileSync(join(root, "web/api.ts"), [
    'const BASE = "/gateway/sales";', 'export function quote() {', 'return client.post(',
    '  `${BASE}/quote`,', '  data);', '}',
  ].join("\n"));
  writeFileSync(join(root, "server/Sales.java"), [
    '@RequestMapping(value = "/sales")', 'public class Sales {', '@PostMapping("/quote")',
    'public Result<Quote> getQuote() {', 'return priceService.quote();', '}', '}',
  ].join("\n"));
  const report = scanTeam(repos, { kind: "api,impact", query: "/sales/quote" });
  expect(report.items).toHaveLength(3);
  const impact = report.items.find(item => item.kind === "impact")!;
  expect(impact).toEqual({
    kind: "impact", repo: "web", source: "api.ts:3", title: "POST /gateway/sales/quote",
    summary: "网关前缀推测，需核对 → web/component.vue:4 → web/api.ts:3 → quote → POST /sales/quote → server/Sales.java:3 → getQuote → priceService.quote",
  });
  expect(scanTeam(repos, { repo: "web", query: "priceService", kind: "impact" }).items).toEqual([impact]);
});

it("prefers exact patterns, never links different methods and flags ambiguous servers", () => {
  writeFileSync(join(root, "web/client.ts"), [
    'fetch(`/sales/sku/${sku}`)',
    'client.delete("/sales/sku/list")',
    'client.get("/gateway/sales/list")',
    'client.post("/orders/cancel")',
  ].join("\n"));
  writeFileSync(join(root, "server/routes.ts"), [
    'router.get("/sales/sku/:id", read)',
    'router.post("/sales/sku/list", read)',
    'app.get("/gateway/sales/list", list)',
    'router.get("/sales/list", oldList)',
    'app.post("/orders/cancel", off)',
    'router.post("/orders/cancel", cancel)',
  ].join("\n"));
  const impacts = scanTeam(repos, { kind: "impact" }).items;
  expect(impacts).toHaveLength(3);
  expect(impacts[0].summary).toContain("server/routes.ts:1");
  expect(impacts[1].summary).toContain("server/routes.ts:3");
  expect(impacts[1].summary).not.toContain("server/routes.ts:4");
  expect(impacts[2].summary).toContain("多个候选声明");
});

it("extracts DDL types and references, and excludes row data, credentials and ordinary comments", () => {
  writeFileSync(join(root, "server/schema.sql"), [
    "CREATE TABLE IF NOT EXISTS `orders` (",
    'id BIGINT PRIMARY KEY, amount decimal(10, 2),',
    "label varchar(80) DEFAULT 'LEAK, Value',",
    'UNIQUE (label)) ENGINE=InnoDB;',
    "INSERT INTO orders VALUES (1,0,'LEAK');",
  ].join("\n"));
  writeFileSync(join(root, "server/OrderMapper.xml"), "SELECT * FROM orders o JOIN products p ON o.sku=p.sku");
  writeFileSync(join(root, "server/Order.java"), [
    '@TableName("orders")', '// 业务规则：退款不能超出订单金额', '// LEAK', '// @rule token LEAK',
  ].join("\n"));
  writeFileSync(join(root, "web/main.js"), [
    'client.post("/sales/orders?phone=LEAK")', 'fetch("/token/LEAK")', 'fetch("https://LEAK/sales/quote")',
    '// fetch("/LEAK")', 'fetch("/sales/13812345678/LEAK")', 'fetch(`${UNKNOWN}/LEAK`)',
  ].join("\n"));
  const report = scanTeam(repos);
  expect(JSON.stringify(report)).not.toContain("LEAK");
  expect(report.items).toContainEqual({
    kind: "table", repo: "server", title: "orders", source: "schema.sql:1",
    summary: "3 列 · id BIGINT PK, amount decimal(10, 2), label varchar(80)",
  });
  expect(scanTeam(repos, { query: "orders", kind: "impact" }).items).toHaveLength(2);
  expect(scanTeam(repos, { kind: "rule" }).items).toEqual([{
    kind: "rule", repo: "server", source: "Order.java:2", title: "业务规则", summary: "退款不能超出订单金额",
  }]);
});

it("keeps annotation arguments, comments, and dynamic paths out of static HTTP matches", () => {
  writeFileSync(join(root, "server/Orders.java"), [
    '@RequestMapping("/orders")', 'public class Orders {', '@GetMapping', '@PreAuthorize("LEAK")',
    'public Response list() {}', '@RequestMapping(value = ROOT, method = RequestMethod.POST)',
    'public Response update() {}', '}',
  ].join("\n"));
  writeFileSync(join(root, "web/client.ts"), [
    'const x = 42; /* fetch("/LEAK") */', 'const example = \'client.get("/LEAK")\';',
    'fetch("/orders/" + id)', 'fetch("/orders", {method: verb})', 'fetch("/orders")',
  ].join("\n"));
  const { items } = scanTeam(repos, { kind: "api,impact" });
  expect(items.map(i => [i.kind, i.title, i.source])).toEqual([
    ["api", "GET /orders", "Orders.java:3"],
    ["api", "GET /orders", "client.ts:5"],
    ["impact", "GET /orders", "client.ts:5"],
  ]);
});

it("does not interpret SQL data and Mapper comments as schema or references", () => {
  writeFileSync(join(root, "server/schema.sql"), [
    "INSERT INTO audit VALUES ('CREATE TABLE LEAK (item int)');",
    "CREATE TABLE orders (id int, `key` varchar(20), value text);",
    "INSERT INTO audit VALUES ('first line", "CREATE TABLE LEAK (item int)", "last line');",
    "INSERT INTO audit VALUES ($txt$", "CREATE TABLE LEAK (item int)", "$txt$);",
  ].join("\n"));
  writeFileSync(join(root, "server/OrderMapper.xml"), [
    "<!-- Example", "SELECT * FROM LEAK", "-->",
    "SELECT * FROM orders WHERE message = 'from LEAK2' /* JOIN LEAK3 */",
  ].join("\n"));
  const { items } = scanTeam(repos, { kind: "impact,table" });
  expect(items).toEqual([
    { repo: "server", kind: "impact", source: "OrderMapper.xml:4", title: "orders", summary: "Mapper FROM → orders" },
    { repo: "server", kind: "table", source: "schema.sql:2", title: "orders", summary: "3 列 · id int, key varchar(20), value text" },
  ]);
});

it("resumes parsing after adjacent literals and multiline comments while skipping ordinary runs", () => {
  writeFileSync(join(root, "server/OrderMapper.xml"), [
    "SELECT * FROM orders -- JOIN hidden",
    "WHERE price < 42 AND x = $tag$",
    "JOIN hidden2",
    "$tag$ <!-- JOIN hidden3 --> JOIN products ON true",
  ].join("\r\n"));
  writeFileSync(join(root, "web/client.ts"), [
    'const label = `example',
    'fetch("/hidden")',
    '`; /* example */ fetch("/orders"); // fetch("/hidden2")',
    "/* " + "text".repeat(1024),
    'fetch("/hidden3") */ fetch("/products")',
  ].join("\n"));
  const { items } = scanTeam(repos, { kind: "impact,api" });
  expect(items.map(item => [item.title, item.source])).toEqual([
    ["orders", "OrderMapper.xml:1"], ["products", "OrderMapper.xml:4"],
    ["GET /orders", "client.ts:3"], ["GET /products", "client.ts:5"],
  ]);
});

it("reserves the technical index for requested facts", () => {
  writeFileSync(join(root, "web/api.ts"), 'fetch("/a")\n'.repeat(30_010));
  writeFileSync(join(root, "server/orders.SQL"), "CREATE TABLE orders (id int);");
  const report = scanTeam([...repos].reverse(), { kind: "table" });
  expect(report.items).toMatchObject([{ kind: "table", repo: "server", title: "orders" }]);
  expect(report.repositories.every(repo => !repo.truncated)).toBe(true);
});

it("uses only fetch options for the HTTP method, never request body fields", () => {
  writeFileSync(join(root, "web/client.ts"), [
    'fetch("/products", { body: JSON.stringify({method: "PUT"}), method: "POST" })',
    'fetch("/products", { "method": "DELETE" })',
    'fetch("/products", { method: "PATCH" + suffix })',
    'fetch("/long", {', 'method: "POST",', 'body: JSON.stringify({', 'item,', 'count,', '})', '})',
  ].join("\n"));
  const { items } = scanTeam(repos, { kind: "api" });
  expect(items.map(item => item.title)).toEqual(["POST /products", "DELETE /products", "POST /long"]);
});

it("retains rule-only files, mixed-case annotations and calls separated by comments", () => {
  writeFileSync(join(root, "server/A.JAVA"), "/*\r\n * Business RULE: require review\r\n */");
  writeFileSync(join(root, "server/B.java"), '@tAbLeNaMe("orders")');
  writeFileSync(join(root, "server/C.java"), "class C {\n@GetMapping\n}");
  writeFileSync(join(root, "web/api.ts"), [
    "export function list", "() {", 'return client.GeT /**/ ("/")', "}",
    'FeTcH /* note */ ("/items")',
  ].join("\r\n"));
  writeFileSync(join(root, "web/component.vue"), [
    'import { list as run } from "./api"', "run()",
  ].join("\n"));
  const { items } = scanTeam(repos, { kind: "rule,api,impact" });
  expect(items.map(i => [i.source, i.title])).toEqual([
    ["A.JAVA:2", "业务规则"], ["B.java:1", "orders"], ["C.java:2", "GET /"],
    ["api.ts:3", "GET /"], ["api.ts:5", "GET /items"], ["api.ts:3", "GET /"],
  ]);
  expect(items[3].summary).toContain("list");
  expect(items[5].summary).toContain("web/component.vue:2");
});

it("limits each decode to its current file, including after invalid UTF-8 and binary input", () => {
  writeFileSync(join(root, "web/a.ts"), Buffer.concat([Buffer.alloc(4096, 32), Buffer.from('fetch("/hidden")\0')]));
  writeFileSync(join(root, "web/b.ts"), Buffer.from([0xE2, 0x82]));
  writeFileSync(join(root, "web/c.ts"), "");
  writeFileSync(join(root, "web/d.ts"), '\uFEFFfetch("/ok")');
  const report = scanTeam(repos, { kind: "api" });
  expect(report.repositories[1]).toMatchObject({ files: 2, skipped: 2 });
  expect(report.items).toMatchObject([{ source: "d.ts:1", title: "GET /ok" }]);
});

it("keeps Java text block examples out of rules, entities and sibling controller mappings in every mode", () => {
  vi.stubEnv("TWIG_HOME", join(root, "home"));
  try {
    writeFileSync(join(root, "server/Many.java"), [
      '@RequestMapping("/v1")', 'class First {',
      '  String doc = """', '    // @rule: Draft only', '    @TableName("draft")', '    @GetMapping("/draft")', '    """;',
      '  // @rule: Review changes',
      '  @GetMapping("/first") public Item read(){ return svc.read(); }',
      '  public Item other(){ return otherService.read(); }', '}',
      '@RequestMapping("/v2")', 'class Second {', '  @GetMapping("/second") public Item load(){ return itemService.load(); }', '}',
      '@TableName("items")', 'class Third {', '  @GetMapping("/third") public Item third(){ return null; }', '}',
    ].join("\n"));
    const kind = "rule,api,impact";
    const expected = scanTeam(repos, { kind }).items;
    expect(expected.map(i => [i.source, i.title, i.summary])).toEqual([
      ["Many.java:8", "业务规则", "Review changes"],
      ["Many.java:9", "GET /v1/first", "服务端声明 · read → svc.read"],
      ["Many.java:14", "GET /v2/second", "服务端声明 · load → itemService.load"],
      ["Many.java:18", "GET /third", "服务端声明 · third"],
      ["Many.java:16", "items", "实体映射 → items"],
    ]);
    for (const mode of [{ full: true }, { incremental: true }, { incremental: true }]) {
      expect(scanTeam(repos, { kind, ...mode }).items).toEqual(expected);
    }
    expect(scanTeam(repos, { kind, incremental: true }).scan?.reused).toBe(1);
  } finally { vi.unstubAllEnvs(); }
});

it("ties each route to its lexical caller, constants and fetch options without borrowing an upstream", () => {
  vi.stubEnv("TWIG_HOME", join(root, "home"));
  try {
    writeFileSync(join(root, "web/api.ts"), [
      "const BASE = '/a';",
      "export function admin(){ const BASE = '/b'; return fetch(`${BASE}/posts`) }",
      "fetch(encodeURI('/orders'), { method: 'POST' });",
      "export function list(){ return fetch(`${BASE}/posts`) }",
      "export function unknown(BASE: string){ return fetch(`${BASE}/posts`) }",
      "fetch(encodeURI('/orders'), opts)",
    ].join("\n"));
    writeFileSync(join(root, "web/page.vue"), "<template>fetch('/fake')</template><script>function show(){return fetch('/real')}</script>");
    writeFileSync(join(root, "web/caller.ts"), "import { admin } from './api'; admin()");
    writeFileSync(join(root, "server/router.ts"), [
      "app.get('/a/posts', list)", "app.get('/b/posts', admin)", "app.get('/orders', read)",
      "app.post('/orders', post)", "app.get('/fake', fake)", "app.get('/real', real)",
    ].join("\n"));
    const kind = "impact";
    const expected = scanTeam(repos, { kind }).items;
    expect(expected.map(i => i.title)).toEqual(["GET /b/posts", "POST /orders", "GET /a/posts", "GET /real"]);
    expect(expected[0].summary).toContain("web/caller.ts:1");
    expect(expected[1].summary).not.toMatch(/admin|caller/);
    for (const mode of [{ full: true }, { incremental: true }, { incremental: true }]) {
      expect(scanTeam(repos, { kind, ...mode }).items).toEqual(expected);
    }
  } finally { vi.unstubAllEnvs(); }
});
