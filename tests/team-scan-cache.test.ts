import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openScanCache } from "../src/services/teamScanCache.js";

const id = "a".repeat(64), other = "b".repeat(64), first = "1".repeat(64), second = "2".repeat(64);
const value = '{"facts":["route"]}';
let tmp: string, root: string, home: string, dir: string, file: string;
const open = (resume = false, identity = id) => openScanCache([root], identity, resume);

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "twig-scan-cache-")));
  root = join(tmp, "input");
  mkdirSync(root);
  home = join(tmp, "home");
  vi.stubEnv("TWIG_HOME", home);
  dir = join(home, "team-scan");
  file = join(dir, id + ".sqlite");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

it("keeps hits, prunes missing entries only on success and isolates scan parameters", () => {
  expect(() => open(true)).toThrow(/未完成/);
  expect(existsSync(home)).toBe(false);
  const initial = open();
  initial.put(first, value);
  initial.put(second, "[]");
  initial.finish();
  initial.close();
  expect(() => open(true)).toThrow(/未完成/);
  const next = open();
  expect(next.get(first)).toBe(value);
  next.checkpoint();
  expect(() => open(true, other)).toThrow(/未完成/);
  const independent = open(false, other);
  expect(independent.get(first)).toBeUndefined();
  independent.put(second, value);
  independent.close();
  next.finish();
  const last = open();
  expect(last.get(first)).toBe(value);
  expect(last.get(second)).toBeUndefined();
  last.finish();
  open(true, other).finish();
});

it("discards unfinished batches on a fresh incremental run without losing the last success", () => {
  const initial = open();
  initial.put(first, value);
  initial.finish();
  const next = open();
  next.put(first, "[]");
  next.put(second, "[]");
  next.checkpoint();
  next.put(first, "{}");
  next.close();
  const resumed = open(true);
  expect(resumed.get(first)).toBe("[]");
  expect(resumed.get(second)).toBe("[]");
  resumed.close();
  const fresh = open();
  expect(fresh.get(first)).toBe(value);
  expect(fresh.get(second)).toBeUndefined();
  fresh.finish();
});

it("recovers a checkpoint after process death and prunes keys absent on the resumed walk", () => {
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { openScanCache } from "./src/services/teamScanCache.ts";
    const cache = openScanCache([process.argv[1]], "${id}", false);
    cache.put("${first}", '${value}');
    cache.put("${second}", "[]");
    cache.checkpoint();
    cache.put("${first}", "{}");
    // Force dirty pages out of SQLite's page cache before the crash.
    for (let i=0; i<16; i++) cache.put(String(i).padStart(64,"0"), JSON.stringify("x".repeat(262144)));
    process.kill(process.pid, "SIGKILL");
  `, root], { encoding: "utf8" });
  expect(child.signal, child.stderr).toBe("SIGKILL");
  const resumed = open(true);
  expect(resumed.get(first)).toBe(value);
  expect(resumed.get("0".repeat(64))).toBeUndefined();
  resumed.finish();
  const final = open();
  expect(final.get(first)).toBe(value);
  expect(final.get(second)).toBeUndefined();
  final.finish();
}, 15000);

it("excludes competing writers on both sides of a checkpoint and releases on close", () => {
  const writer = open();
  expect(() => open()).toThrow(/其他写入/);
  writer.put(first, value);
  writer.checkpoint();
  expect(() => open(true)).toThrow(/其他写入/);
  writer.close();
  const resumed = open(true);
  expect(resumed.get(first)).toBe(value);
  resumed.finish();
});

it("creates private files outside the repository and leaves the user database untouched", () => {
  mkdirSync(home);
  const userDb = join(home, "twig.db");
  writeFileSync(userDb, "do not open");
  const cache = open();
  cache.put(first, value);
  cache.finish();
  expect(readdirSync(root)).toEqual([]);
  expect(readFileSync(userDb, "utf8")).toBe("do not open");
  expect(readdirSync(dir)).toEqual([id + ".sqlite"]);
  expect(readFileSync(file).includes(root)).toBe(false);
  if (process.getuid) {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
});

it("rejects roots and links before creating any missing parents", () => {
  const alias = join(tmp, "alias");
  symlinkSync(root, alias, "dir");
  for (const base of [root, alias]) {
    vi.stubEnv("TWIG_HOME", join(base, "missing", "nested"));
    expect(() => open()).toThrow(/^本地扫描缓存位置不安全或不可访问，请检查目录和权限$/);
  }
  vi.stubEnv("TWIG_HOME", home);
  mkdirSync(home);
  symlinkSync(root, dir, "dir");
  expect(() => open()).toThrow(/不安全/);
  expect(readdirSync(root)).toEqual([]);
});

it.each(["", "-journal", "-wal", "-shm"])("rejects a linked database or SQLite sidecar %s", suffix => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(root, "keep");
  writeFileSync(target, "untouched", { mode: 0o600 });
  if (suffix) open().finish();
  symlinkSync(target, file + suffix);
  expect(() => open()).toThrow(/不安全/);
  expect(readFileSync(target, "utf8")).toBe("untouched");
});

it("rejects hard links, exposed permissions and unsafe identity strings", () => {
  expect(() => open(false, "../input/x")).toThrow(/不安全/);
  expect(existsSync(home)).toBe(false);
  open().finish();
  const link = join(root, "hard");
  linkSync(file, link);
  expect(() => open()).toThrow(/不安全/);
  rmSync(link);
  if (process.getuid) {
    chmodSync(file, 0o644);
    expect(() => open()).toThrow(/不安全/);
    chmodSync(file, 0o600);
    chmodSync(dir, 0o755);
    expect(() => open()).toThrow(/不安全/);
  }
});

it("rejects damaged data without leaking the file name, SQL or contents", () => {
  const cache = open();
  cache.put(first, value);
  cache.finish();
  const bytes = readFileSync(file);
  const offset = bytes.indexOf(value);
  expect(offset).toBeGreaterThan(0);
  bytes.write("other", offset + value.indexOf("route"));
  writeFileSync(file, bytes);
  const damaged = open();
  expect(() => damaged.get(first)).toThrow(/^本地扫描缓存损坏、版本不兼容或不可读写$/);
  writeFileSync(file, "not a database");
  expect(() => open()).toThrow(/^本地扫描缓存损坏、版本不兼容或不可读写$/);
  expect(readFileSync(file, "utf8")).toBe("not a database");
});
