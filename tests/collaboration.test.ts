import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it } from "vitest";
import { Collaboration, normalizeScope } from "../src/services/collaboration.js";
import { FeatureService } from "../src/services/featureService.js";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { startWebServer } from "../src/web/server.js";

let dir: string;
const env = () => ({ ...process.env, HOME: dir, TWIG_HOME: join(dir, "home"), GIT_CONFIG_NOSYSTEM: "1" });
const args = (...options: string[]) => ["--import", "tsx", "src/cli.ts", ...options, "--root", dir];
function cli(code: number, ...options: string[]) {
  const r = spawnSync(process.execPath, args(...options), { env: env(), encoding: "utf8" });
  expect(r.status, r.stdout + r.stderr).toBe(code);
  return r.stdout;
}
function mcp(name: string, params = {}) {
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { root: dir, ...params } } }) + "\n";
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], { env: env(), input, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout).result;
}
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-co-"))); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("范围只按完整路径段交叠，未声明、不同项目、释放与同名重新取锁相互隔离", () => {
  for (const path of ["../x", "x/../y", "/etc", "C:\\a", "\\\\host", ".", "", "a\0b", "**"]) {
    expect(() => normalizeScope([path])).toThrow();
  }
  const db = openMemoryDb();
  const r = new Repositories(db);
  const p = r.upsertProject("one", dir, "docs", "docs/spec.md");
  const other = r.upsertProject("two", join(dir, "elsewhere"), "docs", "docs/spec.md");
  const svc = new Collaboration(r, p);
  const current = () => svc.overview().features.find(f => f.key === "api")!;
  for (const key of ["api", "app", "unknown"]) r.acquireLock(p.id, key, key);
  r.acquireLock(other.id, "else", "C");
  new Collaboration(r, other).declare("else", "C", ["src"]);
  expect(() => svc.declare("api", "B", ["src"])).toThrow();
  svc.declare("api", "api", ["./src//api/", "src\\api"]);
  svc.declare("app", "app", ["src/api.ts", "src/api2", "src/API/index.ts"]);
  expect(current()).toMatchObject({ paths: ["src/api"], unknown: [{ key: "unknown", session: "unknown" }],
    conflicts: [{ path: "src/api", other: "src/API/index.ts", key: "app", session: "app" }] });
  const { revision } = current();
  r.forceReleaseLock(p.id, "api");
  r.acquireLock(p.id, "api", "api");
  svc.declare("api", "api", ["src/api"]);
  expect(() => svc.verify("api", "api", revision)).toThrow(/变化/);
  r.releaseLock(p.id, "api", "api");
  r.acquireLock(p.id, "api", "B");
  expect(current().paths).toEqual([]);
  db.close();
});

it("并发 CLI 只有一个持有者，stdio 声明后只读快照一致，排队及重试不动 Git", async () => {
  const git = (...opts: string[]) => execFileSync("git", opts, { cwd: dir, env: env(), encoding: "utf8" });
  git("init", "-qb", "main");
  cli(0, "init");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  const race = await Promise.all(["one", "two"].map(session => new Promise<{ code:number|null; holder:string }>((resolve, reject) => {
    const child = spawn(process.execPath, args("lock", "acquire", "--session", session, "--key", "api"), { env:env() });
    let out = "", err = "";
    child.stdout.on("data", data => out += data);
    child.stderr.on("data", data => err += data);
    child.on("error", reject);
    child.on("close", code => {
      try { resolve({ code, holder: JSON.parse(out).holder }); } catch { reject(new Error(err + out)); }
    });
  })));
  expect(race.map(r=>r.code).sort()).toEqual([0,1]);
  expect(race[0].holder).toBe(race[1].holder);
  const session = race[0].holder;
  expect(mcp("declare_scope", { feature_key:"api", session_id: session, paths:["src"] }).isError).toBeFalsy();
  const db = join(dir, "home", "twig.db");
  const bytes = readFileSync(db);
  const view = mcp("collaboration").structuredContent;
  expect(view.features[0].paths).toEqual(["src"]);
  expect(JSON.parse(cli(0,"collaboration","--json")).features[0].revision).toBe(view.features[0].revision);
  expect(readFileSync(db).equals(bytes)).toBe(true);
  const stale = view.features[0].revision;
  cli(0, "declare-scope", "--key", "api", "--session", session, "--clear");
  for (const name of ["handoff", "release_lock"]) {
    const result = mcp(name, { feature_key:"api", session_id:session, revision:stale, progress:"已对齐", next:"复核" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("变化");
  }
  expect(mcp("collaboration").structuredContent.features[0].lock.sessionId).toBe(session);
  const branches = git("branch");
  const index = readFileSync(join(dir,".git/index"));
  for (const deps of [["--depends-on","api"], []]) {
    const result = cli(2,"start-feature","--key","report","--type","新需求","--session","B",...deps);
    expect(JSON.parse(result)).toMatchObject({ queued:true, branch:null, blockers:["api"] });
  }
  expect(git("branch")).toBe(branches);
  expect(readFileSync(join(dir,".git/index")).equals(index)).toBe(true);
}, 30000);

it("看板复核身份与旧快照，交接穿透文件与库，自检失败保留基线，释放后接续", async () => {
  const db = openMemoryDb();
  const repos = new Repositories(db);
  const p = repos.upsertProject("demo", dir, "notes", "guide.md");
  const { SpecService } = await import("../src/services/specService.js");
  new SpecService(repos).seedFor(p);
  writeFileSync(join(dir,"guide.md"), new SpecService(repos).getSpec(p).content);
  const { ArchiveService } = await import("../src/services/archiveService.js");
  new ArchiveService(p).ensureIndex();
  const svc = new FeatureService(repos,p);
  svc.appendSession("api","first","hello","today",null);
  svc.acquireLock("api","A");
  const server = await startWebServer(repos);
  const url = "http://127.0.0.1:" + server.port + "/api/";
  const get = async (path:string) => (await fetch(url + path)).json();
  const state = async () => (await get("overview")).projects[0].features[0];
  const send = (action:string, revision:string, session="A", origin?:string) =>
    fetch(url + "operate/demo", { method:"POST", headers:origin ? {origin} : {},
      body:JSON.stringify({action,revision,session,key:"api",progress:"已对齐",next:"复测"}) });
  try {
    const revision = (await state()).revision;
    expect((await send("release",revision,"A","https://invalid.example")).status).toBe(403);
    expect((await send("handoff",revision,"B")).status).toBe(409);
    const result = await (await send("handoff",revision)).json();
    expect(result.ok,JSON.stringify(result)).toBe(true);
    expect(readFileSync(result.path,"utf8")).toContain("已对齐");
    expect(repos.latestHandoff(p.id,"api")?.seq).toBe(2);
    expect((await send("handoff",revision)).status).toBe(409);
    const current = (await state()).revision;
    rmSync(join(dir,"guide.md"));
    expect((await (await send("handoff",current)).json()).ok).toBe(false);
    expect(repos.latestHandoff(p.id,"api")?.seq).toBe(2);
    expect((await state()).lock.sessionId).toBe("A");
    expect((await send("release",current)).status).toBe(200);
    expect((await get("resume/demo?key=api")).text).toContain("复测");
    expect((await state()).lock).toBeNull();
    expect((await send("acquire",(await state()).revision,"B")).status).toBe(200);
    expect((await send("release",current)).status).toBe(409);
    expect((await state()).lock.sessionId).toBe("B");
  } finally { await server.close(); db.close(); }
});
