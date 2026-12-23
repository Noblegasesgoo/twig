import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import { scanTeam } from "../src/services/teamScan.js";
import { registerTeamScan } from "../src/teamScanCli.js";

vi.mock("../src/services/teamScanBudget.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/services/teamScanBudget.js")>(),
  scanLimits: { bytes: 256, knowledge: 4 },
}));

let dir: string, home: string, roots: string[];
const full = { full: true };
const incremental = { incremental: true };
const once = { incremental: true, maxBatches: 1 };
const listing = vi.hoisted(() => ({ pad: false }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readdirSync: (path: string, opts: { withFileTypes: true }) => {
    const entries = fs.readdirSync(path, opts);
    if (!listing.pad || !opts?.withFileTypes) return entries;
    // Exercise the real entry ceiling without creating 50k fixture files.
    return [...Array(50_000).fill({ name: ".ignored" }), ...entries];
  } };
});
function put(file: string, content: string) { writeFileSync(join(dir, file), content); }
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-batches-")));
  home = join(dir, "private");
  vi.stubEnv("TWIG_HOME", home);
  roots = ["web", "server"].map(name => {
    mkdirSync(join(dir, name));
    return name + "=" + join(dir, name);
  });
});
afterEach(() => {
  listing.pad = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("continues beyond 50,000 directory entries and keeps excluded paths excluded", () => {
  put("web/z.ts", 'fetch("/late")');
  listing.pad = true;
  const old = scanTeam([roots[0]]);
  expect(old.repositories[0].limits).toEqual({ entries: 1 });
  expect(old.items).toHaveLength(0);
  const result = scanTeam([roots[0]], full);
  expect(result.repositories[0]).toEqual({ repo: "web", files: 1, skipped: 50_000, truncated: false });
  expect(result.items[0].title).toBe("GET /late");
  expect(result.scan?.batches).toBe(2);
});

it("makes progress on each limited resume and excludes deleted or moved checkpoint items", () => {
  for (const file of ["a", "b", "c", "d"]) put("web/" + file + ".ts", ('fetch("/' + file + '")').padEnd(180));
  expect(scanTeam(roots, once).scan?.complete).toBe(false);
  const resume = { resume: true, maxBatches: 1 };
  expect(scanTeam(roots, resume).scan).toMatchObject({ complete: false, reused: 1, parsed: 1 });
  rmSync(join(dir, "web/a.ts"));
  renameSync(join(dir, "web/b.ts"), join(dir, "web/new.ts"));
  expect(scanTeam(roots, resume).scan).toMatchObject({ complete: false, reused: 0, parsed: 1 });
  expect(scanTeam(roots, resume).scan).toMatchObject({ complete: false, reused: 1, parsed: 1 });
  const done = scanTeam(roots, resume);
  expect(done.scan).toMatchObject({ complete: true, reused: 2, parsed: 1 });
  expect(done.items).toEqual(scanTeam(roots, full).items);
  expect(done.items.map(i => i.source)).not.toContain("b.ts:1");
});

it("keeps the default preview bounded and recovers late routes across byte windows without a cache", () => {
  put("web/a.ts", " ".repeat(241));
  put("web/b.ts", 'fetch("/orders")');
  put("server/a.ts", 'app.get("/orders")');
  const old = scanTeam(roots);
  expect(old.scan).toBeUndefined();
  expect(old.repositories[0].limits?.bytes).toBe(1);
  const report = scanTeam(roots, full);
  expect(report.scan).toMatchObject({ complete: true, batches: 2, parsed: 3, reused: 0 });
  expect(report.repositories.every(r => !r.truncated)).toBe(true);
  expect(report.items.filter(i => i.kind === "impact")).toHaveLength(1);
  expect(existsSync(home)).toBe(false);
});

it("continues in a dense file and preserves every line exactly once", () => {
  put("web/a.ts", 'fetch("/x")\n'.repeat(13));
  put("server/a.ts", 'app.get("/x")');
  const report = scanTeam(roots, full);
  expect(report.scan!.batches).toBeGreaterThanOrEqual(4);
  const lines = report.items.filter(i => i.kind === "impact").map(i => i.source);
  expect(lines).toEqual(Array.from({ length: 13 }, (_, i) => "a.ts:" + (i + 1)));
  expect(scanTeam(roots, incremental).items).toEqual(report.items);
  expect(scanTeam(roots, incremental).items).toEqual(report.items);
});

it("joins upstream usage and routes again when a same-size server edit restores mtime", () => {
  put("web/component.ts", 'import { load } from "./api"\nload()');
  put("web/api.ts", 'export function load() {\n fetch("/orders")\n}');
  put("server/api.ts", 'app.get("/orders")');
  const start = scanTeam(roots, incremental);
  expect(start.items).toEqual(scanTeam(roots).items);
  expect(start.items.find(i => i.kind === "impact")?.summary).toContain("component.ts:2");
  const warm = scanTeam(roots, incremental);
  expect(warm.scan).toMatchObject({ parsed: 0, reused: 3 });
  expect(warm.items).toEqual(start.items);
  const file = join(dir, "server/api.ts");
  const st = statSync(file);
  put("server/api.ts", 'app.get("/others")');
  utimesSync(file, st.atime, st.mtime);
  const changed = scanTeam(roots, incremental);
  expect(changed.scan).toMatchObject({ parsed: 1, reused: 2 });
  expect(changed.items.some(i => i.kind === "impact")).toBe(false);
  expect(changed.items).toEqual(scanTeam(roots, full).items);
});

it("reparses a BOM-only change while preserving decoded routes on resume", () => {
  put("web/a.ts", 'fetch("/a")'.padEnd(160));
  put("web/b.ts", 'fetch("/b")'.padEnd(160));
  expect(scanTeam(roots, once).scan).toMatchObject({ complete: false, parsed: 1 });
  put("web/a.ts", '\uFEFF' + 'fetch("/a")'.padEnd(160));
  const resumed = scanTeam(roots, { resume: true });
  expect(resumed.scan).toMatchObject({ complete: true, parsed: 2, reused: 0 });
  expect(resumed.items).toEqual(scanTeam(roots, full).items);
  expect(scanTeam(roots, incremental).scan).toMatchObject({ parsed: 0, reused: 2 });
});

it("rebuilds the live file set on resume, never returning a partial or stale preview", () => {
  put("web/a.ts", 'fetch("/old")'.padEnd(240));
  put("web/b.ts", 'fetch("/orders")'.padEnd(100));
  put("server/api.ts", 'app.get("/orders")');
  const partial = scanTeam(roots, once);
  expect(partial.scan).toMatchObject({ complete: false, parsed: 1, batches: 1 });
  expect(partial.items).toEqual([]);
  expect(() => scanTeam([...roots].reverse(), { resume: true })).toThrow(/未完成/);
  expect(() => scanTeam(roots, { resume: true, query: "orders" })).toThrow(/未完成/);
  put("web/a.ts", 'fetch("/new")'.padEnd(240));
  const next = scanTeam(roots, { resume: true, maxBatches: 1 });
  expect(next.scan).toMatchObject({ complete: false, parsed: 1 });
  const result = scanTeam(roots, { resume: true });
  expect(result.scan).toMatchObject({ complete: true, reused: 1, parsed: 2 });
  expect(result.items).toEqual(scanTeam(roots, full).items);
  expect(JSON.stringify(result)).not.toContain("/old");
  expect(() => scanTeam(roots, { resume: true })).toThrow(/未完成/);
});

it("drops renamed, deleted and excluded paths and any links that referenced them", () => {
  put("web/a.ts", 'fetch("/a")');
  put("server/a.ts", 'app.get("/a")');
  scanTeam(roots, incremental);
  renameSync(join(dir, "web/a.ts"), join(dir, "web/b.ts"));
  rmSync(join(dir, "server/a.ts"));
  symlinkSync(join(dir, "web/b.ts"), join(dir, "server/a.ts"));
  put("web/secret.ts", 'fetch("/hidden")');
  const result = scanTeam(roots, incremental);
  expect(result.scan).toMatchObject({ parsed: 1, reused: 0 });
  expect(result.items).toEqual(scanTeam(roots, full).items);
  expect(JSON.stringify(result.items)).not.toMatch(/hidden|a\.ts|impact/);
});

it("preserves rule, stack, archive, SQL and filtered impact results through cache replay", () => {
  put("web/README.md", "# Workflow\nAlways verify changes.");
  put("web/package.json", '{"dependencies":{"vue":"1"}}');
  put("web/a.ts", 'fetch("/orders")');
  put("server/a.ts", 'app.get("/orders")');
  put("server/a.sql", "CREATE TABLE orders (id int);");
  put("server/A.java", '@TableName("orders")');
  for (const filter of [{}, { kind: "impact", repo: "web", query: "ord" }, { kind: "table" },
    { kind: "archive,rule,stack" }, { kind: "api", query: "missing" }]) {
    const expected = scanTeam(roots, { ...full, ...filter });
    expect(scanTeam(roots, { ...incremental, ...filter }).items).toEqual(expected.items);
    const hit = scanTeam(roots, { ...incremental, ...filter });
    expect(hit.scan?.parsed).toBe(0);
    expect(hit.items).toEqual(expected.items);
    expect(hit.repositories).toEqual(expected.repositories);
  }
});

it("keeps code after a block rule comment out of previews and cached facts", () => {
  put("web/a.ts", [
    '/* @rule: Always check stock */ console.log("unsharedText");',
    '/*', ' * 业务规则：检查库存 */ fetch("/unsharedText");',
  ].join("\n"));
  const expected = ["Always check stock", "检查库存"];
  for (const mode of [{}, full, incremental, incremental]) {
    const report = scanTeam(roots, { ...mode, kind: "rule" });
    expect(report.items.map(item => item.summary)).toEqual(expected);
  }
  const cache = join(home, "team-scan");
  for (const file of readdirSync(cache)) {
    expect(readFileSync(join(cache, file)).includes("unsharedText")).toBe(false);
  }
});

it("keeps raw code, import names, absolute paths and sensitive candidates out of cache files", () => {
  put("web/a.ts", 'import { doWork } from "./internalModule"\ndoWork()\n// unsharedText\nfetch("/secret")');
  put("web/README.md", "# Public\npassword=privateValue");
  scanTeam(roots, incremental);
  const cache = join(home, "team-scan");
  for (const file of readdirSync(cache)) {
    const data = readFileSync(join(cache, file)).toString();
    expect(data).not.toContain(dir);
    expect(data).not.toMatch(/internalModule|unsharedText|privateValue|doWork|\/secret/);
  }
});

it("does not persist anything for invalid mode combinations or unknown filters", () => {
  for (const options of [{ full: true, resume: true }, { incremental: true, resume: true },
    { full: true, incremental: true }, { maxBatches: 1 }, { ...once, maxBatches: -1 },
    { ...once, maxBatches: 0.5 }, { ...once, kind: "bad" }]) {
    expect(() => scanTeam(roots, options)).toThrow();
  }
  expect(existsSync(home)).toBe(false);
});

it("commits a dense file atomically before pausing and never starts the next file", () => {
  put("web/a.ts", 'fetch("/a")\n'.repeat(3));
  put("web/b.ts", 'fetch("/b")\n'.repeat(2));
  put("web/c.ts", 'fetch("/c")');
  const pause = scanTeam(roots, once);
  expect(pause.scan).toMatchObject({ complete: false, parsed: 2 });
  expect(pause.items).toEqual([]);
  const done = scanTeam(roots, { resume: true });
  expect(done.scan).toMatchObject({ complete: true, reused: 2, parsed: 1 });
  expect(done.items).toEqual(scanTeam(roots, full).items);
});

it("never caches discarded Markdown rules when filtering by category or query", () => {
  put("web/README.md", "# Overview\nAlways check BudgetApproval.");
  for (const filter of [{ kind: "archive" }, { query: "OverviewOnly" }]) {
    const report = scanTeam(roots, { ...incremental, ...filter });
    expect(JSON.stringify(report)).not.toContain("BudgetApproval");
    const cache = join(home, "team-scan");
    for (const file of readdirSync(cache)) {
      expect(readFileSync(join(cache, file)).includes("BudgetApproval")).toBe(false);
    }
  }
});

it("returns JSON without a preview on pause and resumes with the same agent command", async () => {
  put("web/a.ts", " ".repeat(245));
  put("web/b.ts", 'fetch("/second")');
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  async function run(args: string[]) {
    const team = new Command("team");
    registerTeamScan(team);
    await team.parseAsync(["scan", ...roots, "--json", ...args], { from: "user" });
    return JSON.parse(log.mock.calls.at(-1)![0]);
  }
  expect(await run(["--incremental", "--max-batches", "1"])).toMatchObject({ items: [], scan: { complete: false } });
  expect(await run(["--resume"])).toMatchObject({ scan: { complete: true, reused: 1, parsed: 1 } });
});
