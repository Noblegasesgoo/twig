import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";
import { watchTeam } from "../src/services/teamWatch.js";

let dir: string, url: string, token: string, service: TeamService;
let server: Awaited<ReturnType<typeof startTeamServer>>;
const project = "demo", agent = "desktop";
const publish = (key: string, revision = 0) => service.publish(token, {
  project, key, kind: "decision", expectedRevision: revision, content: "note-" + key + "-" + revision,
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-watch-"));
  service = new TeamService(join(dir, "server"));
  server = await startTeamServer(service, { port: 0 });
  url = "http://127.0.0.1:" + server.port + "/mcp";
  token = service.addMember("user");
  service.addProject(project, "team");
  service.grant(project, "user", "editor");
  vi.stubEnv("TWIG_HOME", join(dir, "client"));
  vi.stubEnv("TWIG_TEAM_TOKEN", token);
});
afterEach(async () => {
  await server.close();
  service.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function poll(options = {}) {
  const output: any[] = [];
  await watchTeam({ url, project, agent, once: true, ...options }, async msg => {
    output.push(msg);
  }, new AbortController().signal);
  return output;
}

it("保留 null 快照位置，分页补读 20+ 条，消费者中断后精确接续，隔离身份、Agent 与个人记忆", async () => {
  const [initial] = await poll();
  expect(initial.data.changeCursor).toBeNull();
  const keys = Array.from({ length: 25 }, (_, i) => "k" + i);
  for (const key of keys) publish(key);
  service.memoryWrite(token, { project, key: "private", scope: "personal", content: "private-text",
    source: "note", expectedRevision: 0 });
  const output: string[] = [];
  await expect(watchTeam({ url, project, agent, once: true }, async (msg: any) => {
    if (msg.type !== "change") return;
    if (output.length === 2) throw new Error("输出中断");
    output.push(msg.event.key);
  }, new AbortController().signal)).rejects.toThrow("输出中断");
  const [context, ...changes] = await poll();
  expect(context).toMatchObject({ type: "context", resume: "--full", more: ["decisions"] });
  expect([...output, ...changes.map(msg => msg.event.key)]).toEqual(keys);
  expect(changes[0].current.content).toBe("note-k2-0");
  expect(await poll()).toHaveLength(1);
  publish("last");
  const other = await poll({ agent: "second", full: true });
  expect(other.map(msg => msg.type)).toEqual(["context", "context-page", "context-page"]);
  expect(other.slice(1).map(msg => msg.items.length)).toEqual([20, 1]);
  expect(JSON.stringify(other)).not.toContain("private-text");
  const reader = service.addMember("reader");
  service.grant(project, "reader", "reader");
  vi.stubEnv("TWIG_TEAM_TOKEN", reader);
  expect(await poll()).toHaveLength(1);
  vi.stubEnv("TWIG_TEAM_TOKEN", token);
  expect((await poll())[1].event.key).toBe("last");
  const path = join(dir, "client", "team-watch");
  expect(readdirSync(path)).toHaveLength(3);
  for (const file of readdirSync(path)) {
    expect(JSON.parse(readFileSync(join(path, file), "utf8"))).toEqual({ cursor: expect.stringMatching(/^[a-f0-9]{32}$/) });
  }
}, 15000);

it("断网重连保留旧游标，收到撤权后不再重试", async () => {
  const port = server.port;
  const seen: string[] = [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    await expect(watchTeam({ url, project, agent, interval: "2" }, async (msg: any) => {
      seen.push(msg.type);
      if (msg.type === "context") {
        await server.close();
        publish("offline");
      } else if (msg.type === "offline") {
        server = await startTeamServer(service, { port });
      } else if (msg.type === "change") {
        expect(msg.current.content).toBe("note-offline-0");
        service.ungrant(project, "user");
      }
    }, controller.signal)).rejects.toThrow(/授权/);
    expect(seen).toEqual(["context", "offline", "change"]);
  } finally { clearTimeout(timeout); }
}, 12000);

it("知识与仍生效的记忆按键回查，失效记忆不输出旧正文", async () => {
  await poll();
  const admin = service.adminRotate();
  service.adminLibrary(admin, { project, action: "import", confirmed: true, items: [{
    kind: "api", repo: "app", source: "api.md", title: "API", summary: "Shared API", expectedRevision: 0,
  }] });
  const memory = { project, key: "fact", scope: "project" } as const;
  service.memoryWrite(token, { ...memory, content: "old-value", source: "note", expectedRevision: 0 });
  service.memoryWrite(token, { ...memory, invalidate: true, reason: "obsolete", expectedRevision: 1 });
  const [, knowledge, write, invalidate] = await poll();
  expect(knowledge.current.summary).toBe("Shared API");
  for (const message of [write, invalidate]) expect(message.current).toEqual({ status: "invalidated" });
});

it("CLI 真实进程只读接入，输出 JSONL，不打印凭据", async () => {
  const placeholder = "q".repeat(43);
  vi.stubEnv("TWIG_TEAM_LEASE", placeholder);
  service.publish(token, { project, key: "redact", kind: "progress", content: placeholder, expectedRevision: 0 });
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "team", "watch",
    "--project", project, "--agent", agent, "--url", url, "--once"], {
    env: process.env, stdio: ["ignore", "pipe", "pipe"], timeout: 10000,
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; });
  child.stderr.on("data", data => { stderr += data; });
  const status = await new Promise(resolve => child.once("close", resolve));
  expect(status, stderr).toBe(0);
  expect(stdout + stderr).not.toContain(token);
  expect(JSON.parse(stdout).data.progress.items[0].content).toBe("[redacted]");
}, 12000);

it("首次 --full 翻页断开，重连沿用已输出的快照起点，补读期间所有变更", async () => {
  for (let i = 0; i < 6; i++) publish("k" + i);
  const controller = new AbortController();
  const seen: string[] = [];
  const timeout = setTimeout(() => controller.abort(), 4000);
  const port = server.port;
  try {
    await watchTeam({ url, project, agent, full: true, interval: "2" }, async (msg: any) => {
      seen.push(msg.type);
      if (seen.length === 1) {
        await server.close();
        publish("k0", 1);
        publish("k0", 2);
      } else if (msg.type === "offline") {
        server = await startTeamServer(service, { port });
      } else if (msg.type === "change" && msg.event.revision === 3) controller.abort();
    }, controller.signal);
    expect(seen).toEqual(["context", "offline", "context-page", "change", "change"]);
  } finally { clearTimeout(timeout); }
}, 7000);

it("旧游标失效时不得先续租", async () => {
  const key = "job";
  service.taskWrite(token, { project, key, action: "create", title: "test", expectedRevision: 0 });
  const { lease } = service.taskWrite(token, { project, key, action: "claim", session: "s",
    expectedRevision: 1, ttlSeconds: 30 });
  vi.stubEnv("TWIG_TEAM_LEASE", lease);
  await poll({ feature: key });
  const path = join(dir, "client", "team-watch");
  writeFileSync(join(path, readdirSync(path)[0]), JSON.stringify({ cursor: "0".repeat(32) }));
  await expect(poll({ feature: key, renew: true })).rejects.toThrow(/游标/);
  expect(service.taskList(token, { project, key }).items[0].revision).toBe(2);
  expect(readdirSync(join(dir, "server", "tasks"))).toHaveLength(2);
});

it("取消 watch 时中止正在等待响应的 HTTP 请求", async () => {
  const controller = new AbortController();
  let timedOut = false;
  vi.spyOn(globalThis, "fetch").mockImplementationOnce((_input, init) => new Promise((_resolve, reject) => {
    const timeout = setTimeout(() => {
      timedOut = true;
      reject(new Error("客户端未取消"));
    }, 1000);
    init!.signal!.addEventListener("abort", () => {
      clearTimeout(timeout);
      reject(new Error("已取消"));
    });
    controller.abort();
  }));
  await watchTeam({ url, project, agent }, async () => {}, controller.signal);
  expect(timedOut).toBe(false);
});

it("拒绝页内重复游标，保留整页供恢复后补读", async () => {
  await poll();
  publish("k1");
  publish("k2");
  const page = service.changes(token, { project });
  vi.spyOn(service, "changes").mockReturnValueOnce({ ...page, items: [page.items[0], ...page.items] });
  await expect(poll()).rejects.toThrow(/游标/);
  expect((await poll()).slice(1).map(msg => msg.event.key)).toEqual(["k1", "k2"]);
});

it("续租按服务端时间计入读取任务的等待时长", async () => {
  const key = "job";
  service.taskWrite(token, { project, key, action: "create", title: "test", expectedRevision: 0 });
  const { lease } = service.taskWrite(token, { project, key, action: "claim", session: "s",
    expectedRevision: 1, ttlSeconds: 310 });
  vi.stubEnv("TWIG_TEAM_LEASE", lease);
  const list = service.taskList.bind(service);
  vi.spyOn(service, "taskList").mockImplementationOnce((...args) => {
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 12000);
    return list(...args);
  });
  const seen = await poll({ feature: key, renew: true });
  expect(seen).toContainEqual(expect.objectContaining({ type: "renewed", revision: 3 }));
  expect(list(token, { project, key }).items[0].revision).toBe(3);
  expect(readdirSync(join(dir, "server", "tasks"))).toHaveLength(3);
});
