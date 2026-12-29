import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GraphFacts } from "../src/domain/teamGraph.js";
import { clearGraphCache, GraphCache } from "../src/services/teamGraphCache.js";

const beforePublish = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, renameSync(...args: Parameters<typeof fs.renameSync>) {
    beforePublish();
    return fs.renameSync(...args);
  } };
});

let tmp: string, root: string, other: string, home: string, dir: string, repos: string[];
const source = "src/item.ts";
const body = 'const x = "never store raw source"';
function compute(): GraphFacts {
  const first = { name: "duplicate", line: 1, end: 2 };
  const second = { ...first };
  return {
    facts: {
      symbols: [first, second],
      calls: [{ from: first, target: second, name: "duplicate", line: 1 }],
      imports: [{ module: "./path-literal", line: 1 }],
      mappingBases: new Map([[2, 0]]),
      httpSites: new Map([[2, { from: second, handler: first }], [3, null]]),
    },
    routes: [{ repo: "app", source: source + ":2", method: "GET", path: "/api/items", server: true }],
    complete: false,
  };
}
const get = (c: GraphCache, name = source, text = body) => c.get("app", name, text, compute);
function create() {
  const c = new GraphCache(repos);
  get(c);
  expect(c.finish()).toEqual({ parsed: 1, reused: 0, stored: true });
  return join(dir, readdirSync(dir)[0]);
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "twig-graph-cache-")));
  root = join(tmp, "root");
  other = join(tmp, "other");
  mkdirSync(root);
  mkdirSync(other);
  home = join(tmp, "home");
  dir = join(home, "team-graph");
  repos = ["app=" + root];
  vi.stubEnv("TWIG_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

it("keeps a private snapshot, preserves references by identity and skips writes on a full hit", () => {
  const file = create();
  const original = statSync(file);
  const bytes = readFileSync(file);
  for (const value of [root, body, source, "path-literal", "/api/items"]) expect(bytes.includes(value)).toBe(false);
  if (process.getuid) {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(original.mode & 0o777).toBe(0o600);
  }
  const c = new GraphCache(repos);
  const result = c.get("app", source, body, () => { throw new Error("unexpected miss"); });
  expect(result).toEqual(compute());
  const { symbols, calls, httpSites } = result.facts;
  expect(symbols[0]).not.toBe(symbols[1]);
  expect(calls[0].target).toBe(symbols[1]);
  expect(calls[0].from).toBe(symbols[0]);
  expect(httpSites!.get(2)!.handler).toBe(symbols[0]);
  expect(httpSites!.get(2)!.from).toBe(symbols[1]);
  expect(c.finish()).toEqual({ parsed: 0, reused: 1, stored: true });
  expect(statSync(file).ino).toBe(original.ino);
  expect(readdirSync(root)).toEqual([]);
});

it("rechecks content and path, prunes deletions and preserves larger snapshots on a truncated walk", () => {
  const file = create();
  const changed = new GraphCache(repos);
  get(changed, source, "changed");
  get(changed, "moved.ts");
  expect(changed.finish()).toEqual({ parsed: 2, reused: 0, stored: true });
  const before = readFileSync(file);
  const partial = new GraphCache(repos);
  get(partial);
  expect(partial.finish(true)).toEqual({ parsed: 1, reused: 0, stored: false });
  expect(readFileSync(file)).toEqual(before);
  const next = new GraphCache(repos);
  get(next, "moved.ts");
  get(next, source, "changed");
  expect(next.finish()).toEqual({ parsed: 0, reused: 2, stored: true });
  const prune = new GraphCache(repos);
  get(prune, "moved.ts");
  expect(prune.finish().stored).toBe(true);
  const mixed = new GraphCache(repos);
  get(mixed, "moved.ts");
  get(mixed, source, "changed");
  expect(mixed.finish()).toEqual({ parsed: 1, reused: 1, stored: true });
  const last = new GraphCache(repos, true);
  get(last, "moved.ts");
  get(last, source, "changed");
  expect(last.finish()).toEqual({ parsed: 0, reused: 2, stored: false });
});

it("isolates canonical root sets and only clears the selected aliases", () => {
  expect(clearGraphCache(repos)).toBe(false);
  expect(existsSync(home)).toBe(false);
  create();
  const pair = [...repos, "web=" + other];
  const c = new GraphCache(pair);
  get(c);
  expect(c.finish().parsed).toBe(1);
  const reversed = new GraphCache(["web=" + other + "/.", ...repos], true);
  get(reversed);
  expect(reversed.finish().reused).toBe(1);
  const isolated = new GraphCache(["app=" + other], true);
  get(isolated);
  expect(isolated.finish().parsed).toBe(1);
  expect(clearGraphCache(pair)).toBe(true);
  expect(clearGraphCache(pair)).toBe(false);
  expect(clearGraphCache(repos)).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
});

it("never creates or repairs in read-only mode and rebuilds bad frames and payloads on update", () => {
  const missing = new GraphCache(repos, true);
  get(missing);
  expect(missing.finish().stored).toBe(false);
  expect(existsSync(home)).toBe(false);
  const file = create();
  const damaged = readFileSync(file);
  damaged[damaged.length - 1] ^= 1;
  for (const bad of [damaged, Buffer.alloc(36, 255), Buffer.from("bad")]) {
    writeFileSync(file, bad);
    const reader = new GraphCache(repos, true);
    get(reader);
    expect(reader.finish()).toEqual({ parsed: 1, reused: 0, stored: false });
    expect(readFileSync(file)).toEqual(bad);
    create();
    const fixed = new GraphCache(repos, true);
    get(fixed);
    expect(fixed.finish().reused).toBe(1);
  }
});

it("cleans up failed computations and explicit aborts without losing the old snapshot", () => {
  const file = create();
  const before = readFileSync(file);
  const c = new GraphCache(repos);
  get(c, "another.ts");
  expect(() => c.get("app", source, "new", () => { throw new Error("stop"); })).toThrow("stop");
  const aborted = new GraphCache(repos);
  get(aborted, "other.ts");
  aborted.abort();
  expect(readdirSync(dir)).toHaveLength(1);
  expect(readFileSync(file)).toEqual(before);
});

it("refuses links and directories under any input before creating parents", () => {
  const alias = join(tmp, "alias");
  symlinkSync(other, alias, "dir");
  for (const base of [other, alias]) {
    vi.stubEnv("TWIG_HOME", join(base, "missing", "dir"));
    const pair = [...repos, "web=" + other];
    expect(() => new GraphCache(pair)).toThrow(/不安全/);
    expect(() => clearGraphCache(pair)).toThrow(/不安全/);
    expect(new GraphCache(pair, true).finish().stored).toBe(false);
  }
  expect(readdirSync(other)).toEqual([]);
});

it("rejects unsafe files, modes and links without modifying their targets", () => {
  const file = create();
  const target = join(root, "keep");
  const check = () => {
    expect(() => new GraphCache(repos)).toThrow(/不安全/);
    expect(() => clearGraphCache(repos)).toThrow(/不安全/);
    const reader = new GraphCache(repos, true);
    get(reader);
    expect(reader.finish().parsed).toBe(1);
  };
  if (process.getuid) {
    chmodSync(dir, 0o755);
    check();
    chmodSync(dir, 0o700);
    chmodSync(file, 0o644);
    check();
    chmodSync(file, 0o600);
  }
  linkSync(file, target);
  check();
  rmSync(file);
  symlinkSync(target, file);
  check();
  expect(statSync(target).size).toBeGreaterThan(0);
});

it("preserves unvisited records on partial walks even when the new set is larger", () => {
  const file = create();
  const before = readFileSync(file);
  const c = new GraphCache(repos);
  get(c, "first.ts");
  get(c, "second.ts");
  expect(c.finish(true).stored).toBe(false);
  expect(readFileSync(file)).toEqual(before);
});

it("backs out if the index was cleared or its directory was replaced mid-scan", () => {
  create();
  const c = new GraphCache(repos);
  get(c, "second.ts");
  expect(clearGraphCache(repos)).toBe(true);
  expect(c.finish().stored).toBe(false);
  expect(readdirSync(dir)).toEqual([]);
  const next = new GraphCache(repos);
  rmSync(dir, { recursive: true });
  symlinkSync(root, dir, "dir");
  get(next);
  expect(next.finish().stored).toBe(false);
  expect(readdirSync(root)).toEqual([]);
});

it("abandons oversized records without publishing a partial snapshot", () => {
  const c = new GraphCache(repos);
  get(c, "first.ts");
  const large = compute();
  const owner = "A".repeat(100_000);
  large.facts.symbols = Array.from({ length: 50 }, () => ({ owner, name: "f", line: 1, end: 1 }));
  c.get("app", source, body, () => large);
  expect(c.finish().stored).toBe(false);
  expect(readdirSync(dir)).toEqual([]);
});

it("does not report a full hit as stored after a concurrent clear or replacement", () => {
  create();
  for (const replace of [false, true]) {
    const reader = new GraphCache(repos);
    get(reader);
    expect(clearGraphCache(repos)).toBe(true);
    if (replace) create();
    expect(reader.finish()).toEqual({ parsed: 0, reused: 1, stored: false });
    if (!replace) create();
  }
});

it("excludes a competing process clearing the index between the final check and rename", () => {
  const file = create();
  const update = new GraphCache(repos);
  get(update, source, "changed");
  let result = "";
  beforePublish.mockImplementationOnce(() => {
    result = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", [
      'import { clearGraphCache } from "./src/services/teamGraphCache.ts";',
      'try { console.log(clearGraphCache(JSON.parse(process.argv[1]))) }',
      'catch (error) { console.log(error.message) }',
    ].join("\n"), JSON.stringify(repos)], { encoding: "utf8", timeout: 10000 });
  });
  expect(update.finish().stored).toBe(true);
  expect(result).toMatch(/索引被占用/);
  expect(existsSync(file)).toBe(true);
  expect(clearGraphCache(repos)).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
}, 15000);
