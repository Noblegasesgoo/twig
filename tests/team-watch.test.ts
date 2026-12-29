import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";
import { watchTeam } from "../src/services/teamWatch.js";
import { WatchMetrics, watchMetricsSchema } from "../src/services/teamWatchMetrics.js";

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

it("可选未读提醒只给本人计数，读取不确认，不改变项目游标", async () => {
  expect(await poll({ inbox: true })).toHaveLength(1);
  const sender = service.addMember("sender");
  service.grant(project, "sender", "editor");
  const send = (requestId: string) => service.sendMessage(sender, {
    project, to: "user", requestId, agent: "private-target", content: "private-text",
  });
  const msg = send("first");
  expect(await poll()).toHaveLength(1);
  const result = await poll({ inbox: true });
  expect(result[1]).toEqual({ type: "inbox", unread: 1, revision: 1 });
  expect(JSON.stringify(result)).not.toMatch(/private-target|private-text|sender/);
  expect(service.start(token, { project }).changeCursor).toBeNull();
  expect(service.inboxStatus(token, { project })).toEqual({ member: "user", role: "editor", unread: 1, revision: 1 });
  const controller = new AbortController();
  const reminders: object[] = [];
  await watchTeam({ url, project, agent, inbox: true, interval: "2" }, async (data: any) => {
    if (data.type !== "inbox") return;
    reminders.push(data);
    if (reminders.length === 1) {
      service.acknowledgeMessage(token, { project, id: msg.id });
      send("second");
    } else controller.abort();
  }, controller.signal);
  expect(reminders).toEqual([{ type: "inbox", unread: 1, revision: 1 }, { type: "inbox", unread: 1, revision: 3 }]);
  expect(service.inboxStatus(sender, { project }).unread).toBe(0);
}, 15000);

it("持续补读积压期间也轮询本人收件箱，提醒中止不跳过剩余变更", async () => {
  await poll();
  const sender = service.addMember("sender");
  service.grant(project, "sender", "editor");
  service.sendMessage(sender, { project, to: "user", requestId: "notice", content: "private-text" });
  for (let i = 0; i < 21; i++) publish("backlog-" + i);
  const controller = new AbortController();
  const seen: string[] = [];
  await watchTeam({ url, project, agent, inbox: true }, async (msg: any) => {
    seen.push(msg.type);
    if (msg.type === "inbox") controller.abort();
  }, controller.signal);
  expect(seen).toEqual(["context", ...Array(20).fill("change"), "inbox"]);
  expect((await poll()).slice(1).map(msg => msg.event.key)).toEqual(["backlog-20"]);
  expect(service.inboxStatus(token, { project }).unread).toBe(1);
}, 15000);

it("仅收件箱连接连续失败时也按指数退避", async () => {
  vi.spyOn(service, "inboxStatus").mockImplementation(() => { throw new Error("offline"); });
  const controller = new AbortController();
  const retries: number[] = [];
  await watchTeam({ url, project, agent, inbox: true }, async (msg: any) => {
    if (msg.type !== "offline") return;
    retries.push(msg.retrySeconds);
    if (retries.length === 2) controller.abort();
  }, controller.signal);
  expect(retries).toEqual([1, 2]);
}, 9000);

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

it("完整快照按页返回档案摘要，增量事件按键回查六件套，断点后不重复输出", async () => {
  const keys = Array.from({ length: 7 }, (_, i) => "archive-" + i);
  for (const key of keys) {
    service.archiveWrite(token, { project, key, title: key, expectedRevision: 0, documents: { contract: "仅在正文" } });
  }
  const reader = service.addMember("reader");
  service.grant(project, "reader", "reader");
  vi.stubEnv("TWIG_TEAM_TOKEN", reader);
  const snapshot = await poll({ full: true });
  expect(snapshot).toMatchObject([
    { type: "context", more: ["archives"] },
    { type: "context-page", section: "archives", next: null },
  ]);
  const entries = [...snapshot[0].data.archives.items, ...snapshot[1].items];
  expect(entries.map(item => item.key)).toEqual(keys);
  expect(JSON.stringify(snapshot)).not.toContain("仅在正文");
  const key = keys.at(-1)!;
  const current = service.archiveWrite(token, { project, key, expectedRevision: 1, documents: { sessions: "本轮已验证" } });
  const [, change] = await poll();
  expect(change.event).toMatchObject({ type: "record", kind: "archive", key, revision: 2 });
  expect(change.current).toEqual(current);
  expect(await poll()).toHaveLength(1);
});

it("完整快照翻页只带已发布经验，内部审核和关闭设置不产生共享事件", async () => {
  const admin = service.adminRotate();
  const manage = (input: object) => service.adminGovernance(admin, { project, ...input });
  manage({ action: "policy", ttlDays: 30, enabled: true, expectedRevision: 0 });
  const key = "onboarding";
  service.taskWrite(token, { project, key, action: "create", title: "接入", expectedRevision: 0 });
  const { lease, revision } = service.taskWrite(token, { project, key, action: "claim", session: "first", expectedRevision: 1 });
  const cursor = service.start(token, { project }).changeCursor;
  for (let n = 0; n < 7; n++) {
    const result = service.capture(token, { project, task: key, expectedRevision: revision, lease,
      draft: { title: n === 6 ? "pending-note" : "经验" + n, category: "practice", content: "先核对版本", source: "README.md" } });
    if (n !== 6) manage({ action: "review", key: result.key, expectedRevision: result.revision,
      decision: "publish", reason: "private-review" });
  }
  const reader = service.addMember("reader");
  service.grant(project, "reader", "reader");
  vi.stubEnv("TWIG_TEAM_TOKEN", reader);
  const result = await poll({ full: true });
  expect(result).toMatchObject([
    { type: "context", data: { changeCursor: cursor }, more: ["experiences"] },
    { type: "context-page", section: "experiences", items: [{ title: "经验0" }], next: null },
  ]);
  expect(result[0].data.experiences.items).toHaveLength(5);
  expect(JSON.stringify(result)).not.toMatch(/pending-note|private-review/);
  manage({ action: "policy", ttlDays: 30, enabled: false, expectedRevision: 1 });
  const after = await poll({ full: true });
  expect(after).toHaveLength(1);
  expect(after[0].data.changeCursor).toBe(cursor);
  expect(after[0].data).not.toHaveProperty("experiences");
});

it("断网重连保留旧游标，收到撤权后不再重试", async () => {
  const port = server.port;
  const seen: string[] = [];
  const metrics = new WatchMetrics();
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
    }, controller.signal, metrics)).rejects.toThrow(/授权/);
    expect(metrics.report("failed")).toMatchObject({ retries: 1, changesEmitted: 1, cursorSaves: 1 });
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

async function watchCli(flags: string[], stopOnOutput: boolean | "blocked" = false) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "team", "watch",
    "--project", project, "--agent", agent, "--url", url, ...flags], {
    env: process.env, stdio: ["ignore", "pipe", "pipe"], timeout: 10000, killSignal: "SIGKILL",
  });
  let stdout = "", stderr = "";
  if (stopOnOutput === "blocked") child.stdout.once("readable", () => child.kill("SIGTERM"));
  else child.stdout.on("data", data => {
    if (stopOnOutput && !stdout) child.kill("SIGTERM");
    stdout += data;
  });
  child.stderr.on("data", data => { stderr += data; });
  const status = await new Promise(resolve => child.once("close", resolve));
  expect(stdout + stderr).not.toContain(token);
  return { status, stdout, stderr };
}

it("CLI 真实进程只读接入，输出 JSONL，不打印凭据，默认无统计", async () => {
  const placeholder = "q".repeat(43);
  vi.stubEnv("TWIG_TEAM_LEASE", placeholder);
  service.publish(token, { project, key: "redact", kind: "progress", content: placeholder, expectedRevision: 0 });
  const { status, stdout, stderr } = await watchCli(["--once"]);
  expect(status, stderr).toBe(0);
  expect(stderr).not.toContain("watch-metrics");
  expect(JSON.parse(stdout).data.progress.items[0].content).toBe("[redacted]");
}, 12000);

it("非标准租约值仍从文本中脱敏，不破坏 JSONL、版本和游标", async () => {
  vi.stubEnv("TWIG_TEAM_LEASE", " 1 ");
  service.publish(token, { project, key: "key", kind: "decision", content: "文本1", expectedRevision: 0 });
  const start = service.start(token, { project });
  const { status, stdout, stderr } = await watchCli(["--once"]);
  expect(status, stderr).toBe(0);
  const data = JSON.parse(stdout).data;
  expect(data.changeCursor).toBe(start.changeCursor);
  expect(data.decisions.items[0].createdAt).toBe(start.decisions.items[0].createdAt);
  expect(data.decisions.items[0].revision).toBe(1);
  expect(data.decisions.items[0].content).toBe("文本[redacted]");
  vi.stubEnv("TWIG_TEAM_LEASE", "e");
  const line = JSON.parse((await watchCli(["--once"])).stdout);
  expect(line.type).toBe("context");
  expect(line.data.decisions.items[0].kind).toBe("decision");
}, 12000);

it("下游管道不再读取时 SIGTERM 仍可中断输出，不保存未完成的快照", async () => {
  const start = service.start(token, { project });
  vi.spyOn(service, "start").mockReturnValueOnce({ ...start, name: "x".repeat(4 * 1024 * 1024) });
  const { status, stderr } = await watchCli(["--metrics", "--inbox"], "blocked");
  expect(status, stderr).toBe(0);
  expect(JSON.parse(stderr)).toMatchObject({ status: "stopped", cursorSaves: 0 });
  expect(readdirSync(join(dir, "client", "team-watch"))).toEqual([]);
}, 15000);

it("--metrics 只在 stderr 输出固定字段，区分空转与跨页补读，不计初始化落盘", async () => {
  const first = await watchCli(["--once", "--metrics"]);
  expect(first.status).toBe(0);
  expect(JSON.parse(first.stdout).type).toBe("context");
  expect(JSON.parse(first.stderr)).toEqual({
    type: "watch-metrics", status: "completed", elapsedMs: expect.any(Number),
    toolCalls: 2, toolFailures: 0, toolMs: expect.any(Number), emptyPages: 1, changePages: 0,
    changesEmitted: 0, firstChangeMs: null, cursorSaves: 0, cursorSaveMs: 0, retries: 0,
  });
  for (let i = 0; i < 21; i++) publish("private-key-" + i);
  const result = await watchCli(["--once", "--metrics"]);
  expect(result.status).toBe(0);
  const lines = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(lines).toHaveLength(22);
  expect(lines.slice(1).every(line => line.type === "change")).toBe(true);
  const report = watchMetricsSchema.parse(JSON.parse(result.stderr));
  expect(report).toMatchObject({ status: "completed", toolCalls: 24, toolFailures: 0, retries: 0,
    emptyPages: 0, changePages: 2, changesEmitted: 21, cursorSaves: 21 });
  expect(report.firstChangeMs).toBeGreaterThan(0);
  expect(report.cursorSaveMs).toBeGreaterThan(0);
  expect(report.toolMs).toBeGreaterThan(0);
  expect(await poll()).toHaveLength(1);
}, 25000);

it("--metrics 正常中止时给出部分统计，撤权仍返回原错误和非零退出码", async () => {
  const stopped = await watchCli(["--metrics"], true);
  expect(stopped.status).toBe(0);
  expect(JSON.parse(stopped.stderr).status).toBe("stopped");
  service.ungrant(project, "user");
  const failed = await watchCli(["--metrics", "--once"]);
  expect(failed.status).toBe(1);
  expect(failed.stderr).toMatch(/授权/);
  const [line] = failed.stderr.split("\n");
  expect(watchMetricsSchema.parse(JSON.parse(line))).toMatchObject({
    status: "failed", retries: 0, toolFailures: 1, cursorSaves: 0, firstChangeMs: null,
  });
}, 25000);

it("计量期间页中撤权仍逐条复核，恢复授权后从上一条接续", async () => {
  await poll();
  publish("first");
  publish("second");
  const metrics = new WatchMetrics();
  await expect(watchTeam({ url, project, agent, once: true }, async (msg: any) => {
    if (msg.type === "change") service.ungrant(project, "user");
  }, new AbortController().signal, metrics)).rejects.toThrow(/授权/);
  expect(metrics.report("failed")).toMatchObject({ toolCalls: 4, toolFailures: 1, changePages: 1,
    changesEmitted: 1, cursorSaves: 1, retries: 0 });
  service.grant(project, "user", "editor");
  expect((await poll()).slice(1).map(msg => msg.event.key)).toEqual(["second"]);
});

it("已输出但落盘失败时不计成功保存，下次重放", async () => {
  await poll();
  publish("replay");
  const path = join(dir, "client", "team-watch");
  const lock = join(path, readdirSync(path)[0] + ".lock");
  writeFileSync(lock, "");
  const metrics = new WatchMetrics();
  await expect(watchTeam({ url, project, agent, once: true }, async () => {},
    new AbortController().signal, metrics)).rejects.toThrow(/独占写入/);
  expect(metrics.report("failed")).toMatchObject({ changesEmitted: 1, firstChangeMs: expect.any(Number),
    cursorSaves: 0, cursorSaveMs: 0 });
  rmSync(lock);
  expect((await poll())[1].event.key).toBe("replay");
});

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

it("完整记忆按上一页末条事件续读，作废、到期和新写入均不跳过旧键", async () => {
  const feature = "order";
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(now);
    const expired = new Date(now + 10_000).toISOString();
    for (let n = 1; n <= 27; n++) {
      service.memoryWrite(token, { project, key: "k" + n, scope: "project", expectedRevision: 0, content: "item", source: "note" });
      service.memoryWrite(token, { project, key: "f" + n, scope: "feature", feature,
        expectedRevision: 0, content: "item", source: "note", expiresAt: n === 27 || n === 3 ? expired : undefined });
    }
    const seen: string[] = [], events: string[] = [];
    await watchTeam({ url, project, agent, feature, full: true, once: true }, async (msg: any) => {
      if (msg.type === "context") {
        vi.setSystemTime(now + 20_000);
        service.memoryWrite(token, { project, key: "k23", scope: "project", expectedRevision: 1, invalidate: true, reason: "obsolete" });
        service.memoryWrite(token, { project, key: "new", scope: "project", expectedRevision: 0, content: "added", source: "note" });
      }
      if (msg.type === "context-page") seen.push(...msg.items.map((i: any) => i.key));
      if (msg.type === "change") events.push(msg.event.key);
    }, new AbortController().signal);
    const suffix = Array.from({ length: 22 }, (_, i) => 22 - i);
    expect(seen).toEqual([...suffix.map(i => "k" + i), ...suffix.filter(i => i !== 3).map(i => "f" + i)]);
    expect(events).toEqual(["k23", "new"]);
    expect(readdirSync(join(dir, "server", "memories"))).toHaveLength(56);
    expect((await poll({ feature }))).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it.each([-32601, -32602])("MCP 错误 %i 提示工具版本不兼容且不重连", async code => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const send = Client.prototype.callTool;
  vi.spyOn(Client.prototype, "callTool").mockImplementation(function (this: InstanceType<typeof Client>, ...args) {
    if (args[0].name === "team_inbox_status") throw Object.assign(new Error("private"), { code });
    return send.apply(this, args);
  });
  const controller = new AbortController();
  const seen: string[] = [];
  await expect(watchTeam({ url, project, agent, inbox: true }, async (msg: any) => {
    seen.push(msg.type);
    if (msg.type === "offline") controller.abort();
  }, controller.signal)).rejects.toThrow(/版本/);
  expect(seen).toEqual(["context"]);
});

it("拒绝错误项目的续租回执，避免继续使用该任务关联提交", async () => {
  const key = "job";
  service.taskWrite(token, { project, key, action: "create", title: "test", expectedRevision: 0 });
  const task = service.taskWrite(token, { project, key, action: "claim", session: "s", expectedRevision: 1, ttlSeconds: 30 });
  vi.stubEnv("TWIG_TEAM_LEASE", task.lease);
  vi.spyOn(service, "taskWrite").mockReturnValueOnce({ ...task, project: "other", revision: task.revision + 1 });
  await expect(poll({ feature: key, renew: true })).rejects.toThrow(/续租回执/);
  expect(service.taskList(token, { project, key }).items[0].revision).toBe(2);
  expect(readdirSync(join(dir, "server", "tasks"))).toHaveLength(2);
});

it("记忆续读仅接受固定共享范围，不能与偏移量混用", () => {
  const before = { key: "item", revision: 1 };
  const entry = { project, key: "item", scope: "project" } as const;
  service.memoryWrite(token, { ...entry, content: "active", source: "test", expectedRevision: 0 });
  expect(service.memorySearch(token, { project, scope: "project", before }).items).toEqual([]);
  for (const filter of [{}, { scope: "personal" }, { scope: "feature" }, { scope: "project", offset: 1 }] as const) {
    expect(() => service.memorySearch(token, { project, ...filter, before })).toThrow();
  }
  service.ungrant(project, "user");
  expect(() => service.memorySearch(token, { project, scope: "project", before })).toThrow();
});
