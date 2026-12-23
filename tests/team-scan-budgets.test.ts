import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Command } from "commander";
import { registerTeamScan } from "../src/teamScanCli.js";
import { scanTeam } from "../src/services/teamScan.js";

const opened = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, openSync: (...args: Parameters<typeof fs.openSync>) => {
    opened.add(basename(String(args[0])));
    return fs.openSync(...args);
  } };
});
vi.mock("../src/services/teamScanBudget.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/services/teamScanBudget.js")>(),
  scanLimits: { bytes: 256, knowledge: 6 },
}));

let dir: string, a: string, b: string;
function put(path: string, body: string) { writeFileSync(join(dir, path), body); }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-budgets-"));
  for (const name of ["a", "b"]) mkdirSync(join(dir, name));
  a = "a=" + join(dir, "a");
  b = "b=" + join(dir, "b");
  opened.clear();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

it("flags a budget skip with 15 bytes left but still accepts the following small file", async () => {
  put("a/1.ts", "\uFEFF" + " ".repeat(238));
  put("a/2.ts", 'fetch("/longer")');
  put("a/3.ts", 'fetch("/ok")');
  const report = scanTeam([a], { kind: "api" });
  expect(report.repositories[0]).toMatchObject({ files: 2, skipped: 1, truncated: true, limits: { bytes: 1 } });
  expect(report.items.map(i => i.title)).toEqual(["GET /ok"]);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const team = new Command("team");
  registerTeamScan(team);
  await team.parseAsync(["scan", a, "--kind", "api"], { from: "user" });
  expect(log.mock.calls.flat().join(" ")).toMatch(/已截断.*读取.*1/);
});

it("distinguishes file exclusions from byte budget loss and continues counting extensions at zero", () => {
  put("a/1.ts", " ".repeat(512 * 1024 + 1));
  put("a/2.ts", " ".repeat(256));
  put("a/3.py", "print()");
  const { repositories, items } = scanTeam([a]);
  expect(repositories[0]).toEqual({ repo: "a", files: 2, skipped: 1, truncated: false });
  expect(items.some(i => i.title === "Python")).toBe(true);
  put("a/4.ts", "x");
  expect(scanTeam([a]).repositories[0].limits).toEqual({ bytes: 1 });
});

it("prevents starvation in either order and still links served routes across repositories", () => {
  put("a/1.ts", 'fetch("/orders")\n'.repeat(9));
  put("b/1.ts", 'app.get("/orders")\n'.repeat(5));
  for (const inputs of [[a,b], [b,a]]) {
    const { items, repositories } = scanTeam(inputs);
    for (const r of repositories) {
      expect(r).toMatchObject({ truncated: true, limits: { knowledge: 1 } });
      expect(items.filter(i => i.repo === r.repo && i.kind === "api")).toHaveLength(3);
    }
    expect(items.filter(i => i.kind === "impact")).toHaveLength(3);
  }
});

it("redistributes unused shares mid-file, preserving order and exact-limit completeness", () => {
  put("a/1.ts", 'fetch("/orders")\n'.repeat(5));
  put("b/1.ts", 'app.get("/orders")');
  for (const inputs of [[a,b], [b,a]]) {
    const { items, repositories } = scanTeam(inputs);
    expect(repositories.every(r => !r.truncated)).toBe(true);
    expect(items.filter(i => i.kind === "impact")).toHaveLength(5);
    expect(items.filter(i => i.kind === "api").map(i => i.repo).join("")).toBe(inputs[0] === a ? "aaaaab" : "baaaaa");
  }
});

it("skips technical bodies after exhaustion, while keeping manifests, docs and extension counts", () => {
  put("a/1.ts", 'fetch("/orders")\n'.repeat(6));
  put("a/2.ts", 'fetch("/hidden")');
  put("a/3.sql", "CREATE TABLE hidden(id int);");
  put("a/README.md", "# Overview\nAlways test changes.");
  put("a/package.json", "{}");
  const { items, repositories } = scanTeam([a]);
  expect([...opened].sort()).toEqual(["1.ts", "README.md", "package.json"]);
  expect(repositories[0]).toMatchObject({ files: 3, skipped: 2, truncated: true, limits: { knowledge: 2 } });
  expect(items.map(i => i.kind)).toEqual([...Array(6).fill("api"), "rule", "archive", "stack", "stack", "stack"]);
  expect(items.find(i => i.title === "TypeScript")?.summary).toContain("2 个文件");
});

it("preserves the full share for a selected repo and does not index irrelevant roots", () => {
  put("a/1.ts", 'fetch("/x")\n'.repeat(20));
  put("b/2.ts", 'fetch("/y")\n'.repeat(6));
  const { repositories, items } = scanTeam([a, b], { kind: "api", repo: "b" });
  expect(repositories.every(r => !r.truncated)).toBe(true);
  expect(items.map(i => i.title)).toEqual(Array(6).fill("GET /y"));
  expect(opened.has("1.ts")).toBe(false);
});

it("resumes at the next SQL fact and shares slots with rules and imported calls", () => {
  put("a/1.sql", "CREATE TABLE orders (id int);\n".repeat(4));
  put("b/1.ts", '// @rule: Require review\nimport { act } from "./api"\nact()');
  const report = scanTeam([a, b]);
  expect(report.repositories.every(r => !r.truncated)).toBe(true);
  expect(report.items.filter(i => i.kind === "table").map(i => i.source))
    .toEqual(["1.sql:1", "1.sql:2", "1.sql:3", "1.sql:4"]);
  expect(report.items.filter(i => i.kind === "rule")).toHaveLength(1);
  put("b/2.ts", 'fetch("/late")');
  const limited = scanTeam([b, a]);
  expect(limited.items.filter(i => i.kind === "table")).toHaveLength(3);
  expect(limited.repositories[1].limits).toEqual({ knowledge: 1 });
});

it("allocates leftover slots by alias, with no starvation or dependency on input order", () => {
  const roots = ["a", "b", "c", "d"].map(name => {
    mkdirSync(join(dir, name), { recursive: true });
    put(name + "/api.ts", 'fetch("/x")\n'.repeat(4));
    return name + "=" + join(dir, name);
  });
  for (const inputs of [roots, [...roots].reverse()]) {
    const { items } = scanTeam(inputs, { kind: "api" });
    expect(items.map(i => i.repo).sort().join("")).toBe("aabbcd");
  }
});
