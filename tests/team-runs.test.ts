import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TeamRun } from "../src/domain/types.js";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { writeTask } from "../src/services/teamTasks.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

const project = "shop", key = "退款", session = "first", task = { project, key };
const conflict = expect.objectContaining({ code: "conflict" });
let dir: string, service: TeamService, db: TeamRepositories;
let owner: string, peer: string, viewer: string, admin: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-runs-"));
  service = new TeamService(dir);
  db = new TeamRepositories(join(dir, "team.db"));
  service.addProject(project, "商城");
  owner = service.addMember("alice");
  peer = service.addMember("bob");
  viewer = service.addMember("reader");
  admin = service.adminRotate();
  for (const member of ["alice", "bob", "reader"]) service.grant(project, member, member === "reader" ? "reader" : "editor");
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

function claim(name = key, ttlSeconds = 900) {
  const identity = { project, key: name };
  service.taskWrite(owner, { ...identity, title: name, action: "create", expectedRevision: 0 });
  const { lease } = service.taskWrite(owner, { ...identity, action: "claim", session, ttlSeconds, expectedRevision: 1 });
  return { ...identity, lease: lease! };
}

function files(folder: "records" | "audit") {
  const path = join(dir, folder);
  return existsSync(path) ? readdirSync(path).sort().map(file => JSON.parse(readFileSync(join(path, file), "utf8"))) : [];
}

function stored() {
  return { records: files("records"), audit: files("audit"), rows: db.library(project, "run", { limit: 20 }),
    revision: db.revision(project, "run", key), events: db.audit({ project }, 50), cursor: db.changeCursor(project) };
}

it("心跳按服务端时间去重，失联满 90 秒派生 stale，同租约重试必须使用新运行号", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const time = Date.parse("2026-01-01T00:00:00Z");
  const at = (ms: number) => vi.setSystemTime(time + ms);
  at(0);
  const held = claim();
  const start = { ...held, action: "start", expectedRevision: 0, step: "plan" } as const;
  const workbench = () => service.adminWorkbench(admin, task).items[0];
  expect(workbench().run).toBeNull();
  const first = service.runReport(owner, start);
  const beat = { ...held, action: "heartbeat", runId: first.runId } as const;
  expect(first).toEqual({ ...task, step: "plan", state: "running", runId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    revision: 1, member: "alice", session, startedAt: new Date(time).toISOString(), updatedAt: new Date(time).toISOString() });
  function checkAdmin({ runId, session, ...visible }: TeamRun) {
    const row = workbench().run;
    expect(row).toEqual(visible);
    expect(row).not.toHaveProperty("session");
    expect(row).not.toHaveProperty("runId");
    expect(service.adminRuns(admin, { project, keys: [key] }).items).toEqual([visible]);
  }
  checkAdmin(first);
  const initial = stored();
  at(19999);
  expect(service.runReport(owner, beat)).toEqual(first);
  expect(stored()).toEqual(initial);
  at(20000);
  const latest = service.runReport(owner, beat);
  expect(latest).toEqual({ ...first, revision: 2, updatedAt: new Date().toISOString() });
  const after = stored();
  expect(after.records).toHaveLength(2);
  expect(after.rows).toEqual(after.records.filter(row => row.revision === 2));
  expect(after.audit).toEqual(initial.audit);
  expect(after.events).toEqual(initial.events);
  expect(after.cursor).toEqual(initial.cursor);
  at(109999);
  const retry = { ...start, expectedRevision: 2, step: "code" } as const;
  expect(service.runs(viewer, task).items).toEqual([latest]);
  expect(() => service.runReport(owner, retry)).toThrow(conflict);
  at(110000);
  const stale = { ...latest, state: "stale" } as const;
  expect(service.runs(viewer, task).items).toEqual([stale]);
  expect(service.featureContext(viewer, task).run).toEqual(stale);
  checkAdmin(stale);
  expect(() => service.runReport(owner, beat)).toThrow(conflict);
  expect(() => service.runReport(owner, { ...beat, action: "fail" })).toThrow(conflict);
  expect(() => service.runReport(owner, start)).toThrow(conflict);
  expect(stored()).toEqual(after);
  const next = service.runReport(owner, retry);
  expect(next).toMatchObject({ state: "running", step: "code", revision: 3 });
  expect(next.runId).not.toBe(first.runId);
  expect(() => service.runReport(owner, beat)).toThrow(conflict);
  const fail = { ...held, action: "fail", runId: next.runId, exitCode: 255 } as const;
  const result = service.runReport(owner, fail);
  expect(result).toMatchObject({ state: "failed", revision: 4, exitCode: 255 });
  checkAdmin(result);
  const ended = stored();
  expect(ended.rows).toEqual(ended.records.filter(row => row.revision === 4));
  expect(ended.events.slice(0, 3)).toMatchObject([{ action: "run.fail" }, { action: "run.start" }, { action: "run.start" }]);
  expect(service.runReport(owner, fail)).toEqual(result);
  expect(() => service.runReport(owner, { ...fail, exitCode: 1 })).toThrow(conflict);
  at(910000);
  expect(service.runs(viewer, task).items).toEqual([result]);
  expect(() => service.runReport(owner, fail)).toThrow(conflict);
  expect(stored()).toEqual(ended);
});

it("续租和进度不会中断运行，同人同会话重新领取不能复活旧运行", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  const held = claim(key, 30);
  const start = { ...held, action: "start", step: "other", expectedRevision: 0 } as const;
  const first = service.runReport(owner, start);
  const beat = { ...held, runId: first.runId, action: "heartbeat" } as const;
  expect(() => service.runReport(peer, beat)).toThrow(conflict);
  service.taskWrite(owner, { ...held, action: "progress", progress: "继续运行", expectedRevision: 2 });
  service.taskWrite(owner, { ...held, action: "renew", ttlSeconds: 60, expectedRevision: 3 });
  vi.setSystemTime(now + 30000);
  const latest = service.runReport(owner, beat);
  expect(latest).toMatchObject({ state: "running", revision: 2 });
  vi.setSystemTime(now + 60000);
  const stale = { ...latest, state: "stale" } as const;
  expect(service.runs(viewer, task).items).toEqual([stale]);
  const { lease } = service.taskWrite(owner, { ...task, action: "claim", session, expectedRevision: 4 });
  expect(service.runs(viewer, task).items).toEqual([stale]);
  for (const report of [beat, { ...beat, lease: lease! }]) expect(() => service.runReport(owner, report)).toThrow(conflict);
  const next = service.runReport(owner, { ...start, lease: lease!, expectedRevision: 2 });
  service.taskWrite(owner, { ...task, lease, action: "release", expectedRevision: 5 });
  expect(service.featureContext(viewer, task).run).toEqual({ ...next, state: "stale" });
  expect(files("records")).toHaveLength(3);
  expect(db.revision(project, "run", key)).toBe(3);
});

it("按各任务首次上报倒序分页，心跳和重跑不移动任务，精确键和项目互相隔离", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  const rows = Array.from({ length: 11 }, (_, i) => {
    const held = claim(key + i);
    const start = { ...held, action: "start", step: "build", expectedRevision: 0 } as const;
    return { held, start, run: service.runReport(owner, start) };
  });
  const page = service.runs(viewer, { project });
  expect(page).toEqual({ project, asOf: new Date().toISOString(), nextOffset: 10, items: rows.slice(1).reverse().map(row => row.run) });
  const { held, start, run } = rows[0];
  vi.setSystemTime(now + 30000);
  const beat = service.runReport(owner, { ...held, action: "heartbeat", runId: run.runId });
  expect(service.runs(viewer, { project, offset: 10 }).items).toEqual([beat]);
  const cancel = { ...held, action: "cancel", runId: run.runId } as const;
  const cancelled = service.runReport(owner, cancel);
  expect(cancelled).toEqual({ ...beat, state: "cancelled", revision: 3 });
  expect(service.runReport(owner, cancel)).toEqual(cancelled);
  const retry = service.runReport(owner, { ...start, expectedRevision: 3 });
  expect(service.runs(viewer, { project, offset: 10, limit: 1 })).toMatchObject({ items: [retry], nextOffset: null });
  expect(service.runs(viewer, { project, key: held.key, offset: 1 }).items).toEqual([]);
  expect(service.runs(viewer, { project, key: held.key }).items).toEqual([retry]);
  expect(service.runs(viewer, { project, limit: 20 }).items).toHaveLength(11);
  service.addProject("other", "其他");
  service.grant("other", "alice", "editor");
  expect(service.runs(owner, { project: "other" }).items).toEqual([]);
  expect(() => service.runs(viewer, { project: "other" })).toThrow(expect.objectContaining({ code: "forbidden" }));
  expect(db.library(project, "run", { limit: 20 })).toHaveLength(11);
  expect(files("records")).toHaveLength(14);
});

it("不把旧任务会话里误填的成员凭据复制到运行记录和审计", () => {
  service.taskWrite(owner, { ...task, title: key, action: "create", expectedRevision: 0 });
  // 旧版本允许污染的会话。绕过新入口构造历史夹具。
  const legacy = db.write(() => writeTask(db, { ...task, action: "claim", session: "client-" + owner,
    expectedRevision: 1 }, "alice", randomUUID()));
  if (typeof legacy === "string") throw new Error(legacy);
  const { lease } = legacy;
  const before = stored();
  expect(() => service.runReport(owner, { ...task, lease, action: "start", step: "test", expectedRevision: 0 }))
    .toThrow(expect.objectContaining({ code: "invalid" }));
  expect(service.runs(viewer, task).items).toEqual([]);
  expect(stored()).toEqual(before);
});

it("HTTP MCP 严格校验上报动作和字段，拒绝代报与跨项目读取，错误、文件和库中不暴露凭据和输出", async () => {
  const held = claim();
  const marker = "private-" + randomUUID();
  const start = { ...held, action: "start", expectedRevision: 0, step: "test" };
  const server = await startTeamServer(service, { port: 0 });
  const clients: Client[] = [];
  const secrets = [marker, held.lease, owner, peer, viewer, admin];
  function check(value: unknown) {
    const text = JSON.stringify(value);
    for (const secret of secrets) expect(text.includes(secret)).toBe(false);
  }
  async function connect(token: string) {
    const client = new Client({ name: "twig-run-test", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + server.port + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + token } },
    }));
    return client;
  }
  async function call(client: Client, name: string, args: Record<string, unknown>, code?: string) {
    const reply = await client.callTool({ name, arguments: args });
    check(reply);
    expect(!!reply.isError).toBe(!!code);
    const data = JSON.parse((reply.content as { text: string }[])[0].text);
    if (code) expect(data).toMatchObject({ code });
    return data;
  }
  try {
    const [a, b, r] = await Promise.all([owner, peer, viewer].map(connect));
    const read = "team_runs", write = "team_run_report";
    const initial = stored();
    const long = "字".repeat(129);
    for (const args of [{ key: long }, { key: " " }, { limit: 21 }, { limit: 0 }, { offset: -1 }, { lease: held.lease }])
      await call(r, read, { project, ...args }, "invalid");
    for (const args of [{ key: long }, { expectedRevision: -1 }, { expectedRevision: undefined }, { step: marker },
      { step: undefined }, { lease: undefined }, { runId: randomUUID() }, { member: "bob" }, { session: "other" },
      { exitCode: 0 }, { command: marker }, { output: marker }, { args: [marker] }, { env: { token: owner } }])
      await call(a, write, { ...start, ...args }, "invalid");
    await call(r, write, start, "forbidden");
    await call(b, write, start, "conflict");
    await call(r, read, { project: "other" }, "forbidden");
    expect(stored()).toEqual(initial);
    const run = await call(a, write, start);
    expect(await call(r, read, task)).toMatchObject({ items: [run], nextOffset: null });
    expect((await call(r, "team_feature_context", task)).run).toEqual(run);
    const active = stored();
    const base = { ...held, runId: run.runId };
    for (const args of [{ action: "heartbeat", expectedRevision: 1 }, { action: "heartbeat", step: "test" },
      { action: "heartbeat", exitCode: 0 }, { action: "heartbeat", runId: marker }, { action: "cancel", exitCode: 1 },
      { action: "succeed" }, { action: "succeed", exitCode: 1 }, { action: "fail", exitCode: 0 },
      { action: "fail", exitCode: 256 }, { action: "fail", exitCode: 1.5 }, { action: "fail", stderr: marker }])
      await call(a, write, { ...base, ...args }, "invalid");
    await call(a, write, { ...base, action: "cancel", runId: randomUUID() }, "conflict");
    await call(a, write, { ...base, action: "cancel", lease: "x".repeat(43) }, "conflict");
    expect(stored()).toEqual(active);
    const end = await call(a, write, { ...base, action: "fail" });
    expect(end).toMatchObject({ state: "failed", revision: 2, runId: run.runId });
    expect(end).not.toHaveProperty("exitCode");
    const persisted = stored();
    expect(persisted.rows).toEqual(persisted.records.filter(row => row.revision === 2));
    expect(persisted.events.slice(0, 2)).toMatchObject([{ action: "run.fail" }, { action: "run.start" }]);
    check(persisted);
    service.ungrant(project, "reader");
    await call(r, read, task, "forbidden");
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await server.close();
  }
}, 15000);
