import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync,
  unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";
import { z } from "zod";
import type { GraphFacts } from "../domain/teamGraph.js";
import { twigHomePath } from "../storage/db.js";
import { checkedPath, pathKey } from "./dataPaths.js";
import { scanRoots } from "./teamScan.js";

// Bump for changes to extraction or the wire format. Linking and queries run afresh.
const version = "graph-3/" + ts.version;
const maxFile = 128 * 1024 * 1024, maxRecord = 4 * 1024 * 1024, maxEntries = 100_000;
const headerSize = 36; // SHA-256 lookup digest and uint32 payload length
const unsafe = "本地图谱缓存位置不安全或不可访问，请检查目录和权限";

function privateEntry(st: Stats) {
  return !process.getuid || (st.uid === process.getuid() && !(st.mode & 0o077));
}
function checkFile(file: string) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || !privateEntry(st))) throw new Error(unsafe);
  return st;
}
function location(repos: string[], create: boolean) {
  const inputs = scanRoots(repos).sort((a, b) => a.repo.localeCompare(b.repo));
  try {
    const identity = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
    const dir = checkedPath(join(twigHomePath(), "team-graph"));
    const roots = inputs.map(({ root }) => ({ root, st: lstatSync(root, { bigint: true }) }));
    for (let here = dir; ; here = dirname(here)) {
      const st = lstatSync(here, { bigint: true, throwIfNoEntry: false });
      // A non-sticky writable ancestor allows other users to replace the directory.
      if (process.getuid && st && (st.mode & 0o022n) && !(st.mode & 0o1000n)) throw new Error();
      if (roots.some(({ root, st: input }) => pathKey(here) === pathKey(root) ||
        (st && st.dev === input.dev && st.ino === input.ino))) throw new Error();
      if (here === dirname(here)) break;
    }
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(dir, { throwIfNoEntry: false });
    if (!directory && !create) return;
    if (!directory?.isDirectory() || !privateEntry(directory)) throw new Error();
    const file = join(dir, identity + ".idx");
    return { file, identity, directory, st: checkFile(file) };
  } catch { throw new Error(unsafe); }
}

// A per-index exclusive file serializes only the final check and mutation.
// Never remove another writer's lock on contention.
function locked(file: string, mutate: () => boolean) {
  const lock = file + ".lock";
  let fd: number;
  try { fd = openSync(lock, "wx", 0o600); }
  catch { throw new Error("图谱索引被占用或无法锁定，请确认没有并发操作并检查 .idx.lock 文件"); }
  try { return mutate(); }
  finally {
    try { closeSync(fd); }
    finally { unlinkSync(lock); }
  }
}

export function clearGraphCache(repos: string[]) {
  const path = location(repos, false);
  if (!path?.st) return false;
  return locked(path.file, () => {
    try {
      const current = checkFile(path.file);
      if (!current || current.ino !== path.st!.ino || current.dev !== path.st!.dev) return false;
      unlinkSync(path.file);
      return true;
    } catch { throw new Error(unsafe); }
  });
}

// Only JSON data is accepted. Symbol references are indices, never names (overloads,
// shadowed declarations and handler identity must survive a round trip).
const n = z.int().nonnegative(), str = z.string(), flag = z.boolean();
const record = z.strictObject({
  complete: flag,
  routes: z.array(z.strictObject({
    repo: str, source: str, server: flag, path: str, method: str, symbol: str.optional(), downstream: str.optional(),
  })),
  facts: z.strictObject({
    symbols: z.array(z.strictObject({ name: str, line: n, end: n, owner: str.optional(), nonVirtual: flag.optional(), exported: z.array(str).optional() })),
    calls: z.array(z.strictObject({ from: n, target: n.optional(), name: str, line: n, module: str.optional(), owner: str.optional() })),
    imports: z.array(z.strictObject({ module: str, line: n })),
    types: z.array(z.strictObject({ name: str, bases: z.array(str) })).optional(),
    interfaceRanges: z.array(z.strictObject({ start: n, end: n })).optional(),
    mappingBases: z.array(z.tuple([n, n])).optional(),
    httpSites: z.array(z.tuple([n, z.strictObject({ from: n.optional(), handler: n.optional() }).nullable()])).optional(),
    truncated: flag.optional(), skipped: flag.optional(),
  }),
});

function encode({ facts, routes, complete }: GraphFacts) {
  const indices = new Map(facts.symbols.map((s, i) => [s, i]));
  const calls = facts.calls.map(c => ({ ...c, from: indices.get(c.from), target: c.target && indices.get(c.target) }));
  const httpSites = facts.httpSites && Array.from(facts.httpSites, ([line, site]) => [line, site && {
    from: site.from && indices.get(site.from), handler: site.handler && indices.get(site.handler),
  }]);
  const mappingBases = facts.mappingBases && [...facts.mappingBases];
  // Repeated references to a single long owner name can expand well beyond
  // the scanner’s input byte limit. Stop before creating that entire string.
  let budget = maxRecord;
  return JSON.stringify({ facts: { ...facts, calls, httpSites, mappingBases }, routes, complete }, (_, value) => {
    if (typeof value === "string" && (budget -= value.length) < 0) throw new Error();
    return value;
  });
}
function decode(json: string): GraphFacts {
  const { facts, routes, complete } = record.parse(JSON.parse(json));
  const symbol = (i: number) => {
    if (!facts.symbols[i]) throw new Error();
    return facts.symbols[i];
  };
  const calls = facts.calls.map(c => ({ ...c, from: symbol(c.from), target: c.target === undefined ? undefined : symbol(c.target) }));
  const httpSites = facts.httpSites && new Map(facts.httpSites.map(([line, site]) => [line, site && {
    from: site.from === undefined ? undefined : symbol(site.from),
    handler: site.handler === undefined ? undefined : symbol(site.handler),
  }]));
  const mappingBases = facts.mappingBases && new Map(facts.mappingBases);
  return { facts: { ...facts, calls, httpSites, mappingBases }, routes, complete };
}

// Bind each payload to the source already read by the scanner. Neither source nor
// key goes on disk. This avoids plaintext literals, not a secret from source holders.
function seal(value: GraphFacts, key: Buffer) {
  const json = encode(value);
  if (Buffer.byteLength(json) > maxRecord - 28) throw new Error();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = cipher.update(json, "utf8");
  const end = cipher.final();
  return Buffer.concat([iv, cipher.getAuthTag(), body, end]);
}
function unseal(payload: Buffer, key: Buffer) {
  const decipher = createDecipheriv("aes-256-gcm", key, payload.subarray(0, 12));
  decipher.setAuthTag(payload.subarray(12, 28));
  const body = decipher.update(payload.subarray(28));
  decipher.final();
  return decode(body.toString());
}

function read(fd: number, offset: number, length: number) {
  const bytes = Buffer.allocUnsafe(length);
  if (readSync(fd, bytes, 0, length, offset) !== length) throw new Error();
  return bytes;
}

export class GraphCache {
  private readonly entries = new Map<string, { offset: number; length: number; used?: boolean }>();
  private input?: number;
  private output?: number;
  private temp?: string;
  private path?: NonNullable<ReturnType<typeof location>>;
  private identity = "";
  private parsed = 0;
  private reused = 0;
  private bytes = 0;

  constructor(repos: string[], readOnly = false) {
    let path;
    try { path = location(repos, !readOnly); }
    catch (e) { if (readOnly) return; throw e; }
    if (!path) return;
    this.identity = path.identity;
    if (!readOnly) this.path = path;
    if (path.st && path.st.size <= maxFile) {
      try {
        const fd = this.input = openSync(path.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = fstatSync(fd);
        if (!st.isFile() || !privateEntry(st) || st.nlink !== 1 || st.size > maxFile) throw new Error();
        // Keep only offsets in memory. A damaged frame never controls an unbounded allocation.
        for (let offset = 0; offset < st.size;) {
          const header = read(fd, offset, headerSize);
          offset += headerSize;
          const length = header.readUInt32BE(32);
          if (length < 28 || length > maxRecord || offset + length > st.size || this.entries.size >= maxEntries) throw new Error();
          this.entries.set(header.toString("hex", 0, 32), { offset, length });
          offset += length;
        }
      } catch {
        this.abort();
        if (!readOnly) this.path = path;
      }
    }
  }

  // The scan may take minutes. Recheck the directory before each path mutation.
  private checkedFile() {
    if (!this.path) throw new Error();
    const { file, directory } = this.path;
    const st = lstatSync(checkedPath(dirname(file)));
    if (st.dev !== directory.dev || st.ino !== directory.ino || !privateEntry(st)) throw new Error();
    return file;
  }

  // Delay creating a replacement until a miss or deletion. Hits are copied at
  // finish, so an unchanged scan never rewrites the snapshot.
  private writer() {
    if (this.output === undefined) {
      const temp = this.checkedFile() + "." + randomBytes(12).toString("hex") + ".tmp";
      this.output = openSync(temp, "wx", 0o600);
      this.temp = temp;
    }
    return this.output;
  }

  get(repo: string, source: string, body: string, compute: () => GraphFacts): GraphFacts {
    if (this.input === undefined && !this.path) { this.parsed++; return compute(); }
    const key = createHash("sha256").update(JSON.stringify([version, this.identity, repo, source])).update(body).digest();
    const id = createHash("sha256").update(key).digest();
    const entry = this.entries.get(id.toString("hex"));
    let found: GraphFacts | undefined;
    if (entry && this.input !== undefined) {
      try {
        found = unseal(read(this.input, entry.offset, entry.length), key);
      } catch { /* Recompute damaged records. */ }
    }
    if (found && entry) {
      entry.used = true;
      this.reused++;
      this.bytes += headerSize + entry.length;
      return found;
    }
    this.parsed++;
    try { found = compute(); }
    catch (e) { this.abort(); throw e; }
    if (this.path) {
      try {
        const payload = seal(found, key);
        this.bytes += headerSize + payload.length;
        if (this.bytes > maxFile || this.parsed + this.reused > maxEntries) throw new Error();
        const header = Buffer.allocUnsafe(headerSize);
        id.copy(header);
        header.writeUInt32BE(payload.length, 32);
        writeFileSync(this.writer(), header);
        writeFileSync(this.writer(), payload);
      } catch { this.abort(); }
    }
    return found;
  }

  abort() {
    this.entries.clear();
    for (const fd of [this.input, this.output]) {
      if (fd !== undefined) try { closeSync(fd); } catch { /* best effort */ }
    }
    this.input = this.output = undefined;
    if (this.temp) try { this.checkedFile(); unlinkSync(this.temp); } catch { /* best effort */ }
    this.temp = undefined;
    this.path = undefined;
  }

  // Recheck the snapshot even for full hits. A concurrent clear or replacement
  // must not be reported as a successful save of the old snapshot.
  private unchanged(file: string) {
    const current = checkFile(file);
    const original = this.path?.st;
    return current?.ino === original?.ino && current?.dev === original?.dev &&
      current?.size === original?.size && current?.mtimeMs === original?.mtimeMs;
  }

  private publish(partial: boolean) {
    const count = this.parsed + this.reused;
    if (!this.path || count > maxEntries || this.bytes > maxFile) return false;
    if (partial && this.reused < this.entries.size) return false;
    if (!this.parsed && this.input !== undefined && this.reused === this.entries.size) {
      return this.unchanged(this.checkedFile());
    }
    const output = this.writer();
    if (this.input !== undefined) {
      for (const { used, offset, length } of this.entries.values()) {
        if (used) writeFileSync(output, read(this.input, offset - headerSize, headerSize + length));
      }
    }
    closeSync(output);
    this.output = undefined;
    const file = this.checkedFile();
    return locked(file, () => {
      if (!this.unchanged(this.checkedFile())) return false;
      if (!this.temp || !checkFile(this.temp)) return false;
      renameSync(this.temp, file);
      this.temp = undefined;
      return true;
    });
  }

  finish(partial = false) {
    let stored = false;
    try { stored = this.publish(partial); }
    catch { /* The previous snapshot remains usable. */ }
    finally { this.abort(); }
    return { parsed: this.parsed, reused: this.reused, stored };
  }
}
