import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { Collaboration } from "../src/services/collaboration.js";
import { openDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import type { Project } from "../src/domain/types.js";

let dir: string, root: string, home: string;
let db: ReturnType<typeof openDb>, repos: Repositories, project: Project, client: Client;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-lock-revision-")));
  home = join(dir, "home");
  root = join(dir, "repo");
  vi.stubEnv("TWIG_HOME", home);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/spec.md"), "项目规范");
  db = openDb();
  repos = new Repositories(db);
  project = repos.upsertProject("demo", root, "docs", "docs/spec.md");
  repos.upsertFeature(project.id, "api", { status: "开发中", branch: "main-api", mainSession: "old" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await createMcpServer(repos).connect(remote);
  client = new Client({ name: "lock-test", version: "1" });
  await client.connect(local);
});

afterEach(async () => {
  await client.close();
  db.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function cli(code: number, ...args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: dir, TWIG_HOME: home, GIT_CEILING_DIRECTORIES: dir },
  });
  expect(r.status, r.stderr + r.stdout).toBe(code);
  return code ? r.stderr : r.stdout;
}

function acquireCli(code: number, revision: string) {
  return cli(code, "lock", "acquire", "--root", root, "--key", "api", "--session", "A", "--revision", revision);
}

async function acquireMcp(revision?: unknown, session = "A", path = root) {
  const result = await client.callTool({ name: "acquire_lock",
    arguments: { root: path, feature_key: "api", session_id: session, revision } });
  return { error: !!result.isError, text: (result.content as { text: string }[])[0].text };
}

function revision() {
  return new Collaboration(repos, project).overview().features.find(f => f.key === "api")!.revision;
}

it("CLI 与 MCP 复核协作快照，持锁者重入保留范围，同名重新取锁使旧快照失效", async () => {
  const tool = (await client.listTools()).tools.find(t => t.name === "acquire_lock")!;
  expect(tool.inputSchema.properties?.revision).toMatchObject({ type: "string" });
  expect(tool.inputSchema.required).not.toContain("revision");
  const view = JSON.parse(cli(0, "collaboration", "--root", root, "--json"));
  const free = view.features[0].revision;
  expect(JSON.parse(acquireCli(0, free))).toEqual({ acquired: true, holder: "A" });
  repos.setScope(project.id, "api", "A", ["src/api"]);
  const held = revision();
  const original = repos.scopedLocks(project.id);
  expect(await acquireMcp(free)).toMatchObject({ error: true, text: expect.stringContaining("变化") });
  expect(await acquireMcp(held)).toMatchObject({ error: false });
  expect(await acquireMcp(held, "B")).toMatchObject({ error: true, text: expect.stringContaining("A") });
  expect(JSON.parse((await acquireMcp(undefined, "B")).text)).toEqual({ acquired: false, holder: "A" });
  expect(repos.scopedLocks(project.id)).toEqual(original);
  repos.releaseLock(project.id, "api", "A");
  expect((await acquireMcp(revision())).error).toBe(false);
  repos.setScope(project.id, "api", "A", ["src/api"]);
  const current = repos.scopedLocks(project.id);
  expect(acquireCli(1, held)).toContain("变化");
  expect(JSON.parse(acquireCli(0, revision()))).toEqual({ acquired: true, holder: "A" });
  expect(repos.scopedLocks(project.id)).toEqual(current);
  expect(readFileSync(join(root, "docs/spec.md"), "utf8")).toBe("项目规范");
});

it("依赖变化使旧快照失效，最新快照仍需通过排队检查，status 区分登记会话和实际锁", async () => {
  repos.upsertFeature(project.id, "api", { dependsOn: ["model"] });
  repos.upsertFeature(project.id, "model", { status: "已完成" });
  const old = revision();
  repos.upsertFeature(project.id, "model", { status: "开发中" });
  expect(acquireCli(1, old)).toContain("变化");
  expect(await acquireMcp(revision())).toMatchObject({ error: true, text: expect.stringContaining("重新开工") });
  expect(repos.scopedLocks(project.id)).toEqual([]);
  expect(cli(0, "status")).toContain("api [排队中] 登记分支=main-api 持锁者=无 登记主Session=old 依赖=model 等待=model");
  repos.upsertFeature(project.id, "model", { status: "已完成" });
  expect((await acquireMcp(revision())).error).toBe(false);
  expect(cli(0, "status")).toContain("持锁者=A 登记主Session=old 依赖=model 等待=无");
});

it("空串、无效类型和其他项目的快照不能降级为普通取锁", async () => {
  const other = join(dir, "other");
  mkdirSync(other);
  const p = repos.upsertProject("other", other, "docs", "docs/spec.md");
  repos.upsertFeature(p.id, "api", { status: "开发中", branch: "main-api", mainSession: "old" });
  expect(acquireCli(1, "")).toContain("revision");
  for (const token of ["", " ", null, 0, false]) expect((await acquireMcp(token)).error).toBe(true);
  expect(await acquireMcp(revision(), "A", other)).toMatchObject({ error: true, text: expect.stringContaining("变化") });
  expect(repos.scopedLocks(project.id)).toEqual([]);
  expect(repos.scopedLocks(p.id)).toEqual([]);
});

it("带 revision 的取锁拒绝配置漂移与待对齐托管目录，保留原始登记和两侧文件", async () => {
  const token = revision();
  const config = join(root, ".twig.json");
  const managed = join(home, "archives");
  writeFileSync(config, JSON.stringify({ archiveLocation: "twig" }));
  expect(acquireCli(1, token)).toContain("配置与登记不一致");
  for (const change of [{ archiveLocation: "twig" }, { name: "new" }, { archiveRoot: "notes" }, { specFile: "guide.md" }]) {
    writeFileSync(config, JSON.stringify(change));
    expect(await acquireMcp(token)).toMatchObject({ error: true, text: expect.stringContaining("配置与登记不一致") });
  }
  expect(repos.getProjectByRoot(root)).toEqual(project);
  expect(existsSync(managed)).toBe(false);
  expect(readFileSync(join(root, "docs/spec.md"), "utf8")).toBe("项目规范");
  writeFileSync(config, JSON.stringify({ archiveLocation: "twig" }));
  project = repos.upsertProject("demo", root, "docs", "docs/spec.md", "twig");
  const legacy = join(managed, `${project.id}-old`, "docs");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "spec.md"), "旧目录规范");
  expect(acquireCli(1, revision())).toContain("托管目录待对齐");
  expect(readFileSync(join(legacy, "spec.md"), "utf8")).toBe("旧目录规范");
  expect(existsSync(join(managed, `${project.id}-demo`))).toBe(false);
  expect(repos.scopedLocks(project.id)).toEqual([]);
});
