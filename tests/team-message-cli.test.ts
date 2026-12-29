import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import type { CallTeam } from "../src/services/teamGitClient.js";
import { TeamService } from "../src/services/teamService.js";
import { followSubscription } from "../src/services/teamSubscriptionFeed.js";

const project = "test", name = "notes", feature = "支付 API";
const feed = { project, name };
const create = { ...feed, action: "set", expectedRevision: 0, types: ["task"] };

describe("消息与订阅 CLI 通过真实团队服务读写", () => {
  let dir: string, alice: string, bob: string, team: TeamService;
  let server: Awaited<ReturnType<typeof startTeamServer>>;
  const lease = "s".repeat(43);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "twig-message-cli-"));
    team = new TeamService(join(dir, "server"));
    team.addProject(project, "Test");
    alice = team.addMember("alice");
    bob = team.addMember("bob");
    team.grant(project, "alice", "editor");
    team.grant(project, "bob", "reader");
    server = await startTeamServer(team, { port: 0 });
  });
  afterEach(async () => {
    await server.close();
    team.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function run(token: string, args: string[], input = "", options: { stopWhen?: () => boolean; closePipe?: boolean } = {}) {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "team", ...args, "--project", project], {
      env: { ...process.env, TWIG_HOME: join(dir, "client"), TWIG_TEAM_TOKEN: token,
        TWIG_TEAM_LEASE: lease, TWIG_TEAM_URL: "http://127.0.0.1:" + server.port + "/mcp" },
      timeout: 15000, killSignal: "SIGKILL",
    });
    child.stdin.end(input);
    const { stopWhen, closePipe } = options;
    if (closePipe) child.stdout.destroy();
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", data => { out += data; });
    child.stderr.setEncoding("utf8").on("data", data => { err += data; });
    const timer = stopWhen && setInterval(() => {
      if (stopWhen()) {
        clearInterval(timer);
        child.kill("SIGTERM");
      }
    }, 25);
    const code = await new Promise(resolve => child.once("close", resolve));
    clearInterval(timer);
    for (const secret of [alice, bob, lease]) expect(out + err).not.toContain(secret);
    return { code, out, err };
  }

  async function json(token: string, args: string[], input?: string) {
    const { code, out, err } = await run(token, args, input);
    expect(code, err).toBe(0);
    return JSON.parse(out);
  }

  it("mail 正文走标准输入，发送重试幂等，收件人确认才移出未读", async () => {
    const args = ["mail", "send", "--to", "bob", "--request-id", "abc", "--feature", feature, "--agent", "desk"];
    const sent = await json(alice, args, "第一行\n第二行\r\n");
    expect(sent).toMatchObject({ from: "alice", to: "bob", agent: "desk", feature, content: "第一行\n第二行", readAt: null });
    expect(await json(alice, args, sent.content)).toEqual(sent);
    const list = ["mail", "list", "--unread", "--agent", "desk", "--feature", feature, "--limit", "1"];
    expect((await json(bob, list)).items).toEqual([sent]);
    expect((await json(alice, ["mail", "list", "--sent"])).items).toEqual([sent]);
    expect((await json(bob, ["mail", "ack", sent.id])).readAt).toEqual(expect.any(String));
    expect(team.messages(bob, { project, unread: true }).items).toEqual([]);
    expect(team.messages(alice, { project, box: "sent" }).items[0].readAt).toBeTruthy();
  }, 60000);

  it("拒绝发送环境凭证和空白正文，请求号冲突不覆盖原消息", async () => {
    const args = ["mail", "send", "--to", "bob", "--request-id", "retry"];
    for (const text of [lease, alice, "   "]) {
      const result = await run(alice, args, text);
      expect(result).toMatchObject({ code: 1, out: "" });
    }
    const metadata = await run(alice, [...args, "--feature", "prefix-" + lease], "其他正文");
    expect(metadata).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/凭证/) });
    const sent = team.sendMessage(alice, { project, to: "bob", requestId: "retry", content: "之前" });
    const conflict = await run(alice, args, "之后");
    expect(conflict).toMatchObject({ code: 1, out: "" });
    expect(conflict.err).toMatch(/请求号/);
    expect(conflict.err).not.toContain("之后");
    expect(team.messages(bob, { project }).items).toEqual([sent]);
  }, 60000);

  it("set/list/events/ack/remove 完整往返，单页读取不自动确认，过期版本不能删除", async () => {
    const sub = (...args: string[]) => json(bob, ["subscription", ...args]);
    const created = await sub("set", name, "--types", "record,task", "--feature", feature);
    expect(created).toMatchObject({ name, revision: 1, after: null });
    expect((await sub("list")).items).toEqual([{ name, types: ["record", "task"], feature, revision: 1, after: null }]);
    team.publish(alice, { project, kind: "progress", key: feature, content: "正文", expectedRevision: 0 });
    const page = await sub("events", name, "--limit", "1");
    expect(page.items).toMatchObject([{ key: feature, type: "record" }]);
    expect(team.subscriptionEvents(bob, feed)).toEqual(page);
    const ack = await sub("ack", name, "--after", "null", "--cursor", page.nextCursor, "--revision", String(page.revision));
    expect(ack.after).toBe(page.nextCursor);
    expect(team.subscriptionEvents(bob, feed).items).toEqual([]);
    const stale = await run(bob, ["subscription", "remove", name, "--revision", "1"]);
    expect(stale).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/订阅版本/) });
    expect((await sub("remove", name, "--revision", String(ack.revision))).removed).toBe(true);
    expect(team.subscriptions(bob, { project }).items).toEqual([]);
  }, 60000);

  it("持续读取和自动确认须同时显式开启，拒绝非法页大小", async () => {
    team.writeSubscription(bob, create);
    const args = ["subscription", "events", name];
    for (const flags of [["--follow"], ["--auto-ack"], ["--limit", "1.5"], ["--limit", "21"],
      ["--follow", "--auto-ack", "false"]]) {
      const result = await run(bob, [...args, ...flags]);
      expect(result).toMatchObject({ code: 1, out: "" });
      if (flags.length === 1) expect(result.err).toMatch(/--follow.*--auto-ack/);
    }
    expect(team.subscriptionEvents(bob, feed).revision).toBe(1);
  }, 60000);

  it("标准输出断管时干净退出，保留未确认的订阅页", async () => {
    team.writeSubscription(bob, create);
    team.taskWrite(alice, { project, action: "create", key: feature, title: "任务", expectedRevision: 0 });
    const before = team.subscriptionEvents(bob, feed);
    const result = await run(bob, ["subscription", "events", name, "--follow", "--auto-ack"], "", { closePipe: true });
    expect(result).toMatchObject({ code: 1, out: "" });
    expect(result.err).not.toMatch(/Unhandled|node:events/);
    expect(team.subscriptionEvents(bob, feed)).toEqual(before);
  }, 20000);

  it("持续输出 JSONL 并确认空页，追平后 SIGTERM 正常退出", async () => {
    team.writeSubscription(bob, create);
    team.publish(alice, { project, kind: "progress", key: feature, content: "正文", expectedRevision: 0 });
    team.taskWrite(alice, { project, action: "create", key: feature, title: "任务", expectedRevision: 0 });
    const cursor = team.start(bob, { project }).changeCursor;
    const result = await run(bob, ["subscription", "events", name, "--limit", "1", "--follow", "--auto-ack"], "",
      { stopWhen: () => team.subscriptions(bob, { project }).items[0].after === cursor });
    expect(result.code, result.err).toBe(0);
    const pages = result.out.trim().split("\n").map(line => JSON.parse(line));
    expect(pages).toMatchObject([{ items: [], hasMore: true }, { items: [{ key: feature }], hasMore: false, nextCursor: cursor }]);
    expect(pages[1].after).toBe(pages[0].nextCursor);
    expect(team.subscriptionEvents(bob, feed)).toMatchObject({ revision: 3, items: [], after: cursor });
  }, 20000);
});

describe("followSubscription", () => {
  const nextCursor = "a".repeat(32);
  const page = { name, after: null, nextCursor, revision: 1, items: [], hasMore: true };
  const acknowledged = { name, revision: 2, after: nextCursor, removed: false };
  const ack = { name, action: "ack", after: null, expectedRevision: 1, cursor: nextCursor };

  it("缺少功能定位和交接目标的页面不输出也不确认", async () => {
    for (const item of [{ type: "memory", action: "write", scope: "feature" },
      { type: "task", action: "handoff", taskCursor: 1, unblocked: [] }]) {
      const call = vi.fn().mockResolvedValueOnce({ ...page, items: [
        { ...item, key: "id", cursor: nextCursor, author: "alice", revision: 1, createdAt: new Date().toISOString() },
      ] });
      const emit = vi.fn();
      await expect(followSubscription(call, name, 1, emit, new AbortController().signal)).rejects.toThrow(/无效/);
      expect(emit).not.toHaveBeenCalled();
      expect(call).toHaveBeenCalledTimes(1);
    }
  });

  it("写入失败不确认，写入中止后不再发请求", async () => {
    const controller = new AbortController();
    const call = vi.fn().mockResolvedValue(page);
    await expect(followSubscription(call, name, 1, async () => { throw new Error("EPIPE"); }, controller.signal))
      .rejects.toThrow("EPIPE");
    expect(call).toHaveBeenCalledTimes(1);
    await followSubscription(call, name, 1, async () => controller.abort(), controller.signal);
    await followSubscription(call, name, 1, vi.fn(), controller.signal);
    expect(call.mock.calls).toEqual(Array(2).fill(["team_subscription_events", { name, limit: 1 }]));
  });

  it("确认冲突或响应不一致时停止，不越过失败的页面", async () => {
    for (const result of [new Error("conflict"), { ...acknowledged, revision: 1 }, { ...acknowledged, after: null },
      { ...acknowledged, name: "other" }, { ...acknowledged, removed: true }]) {
      const call = vi.fn().mockResolvedValueOnce(page);
      if (result instanceof Error) call.mockRejectedValueOnce(result);
      else call.mockResolvedValueOnce(result);
      const emit = vi.fn();
      await expect(followSubscription(call, name, 1, emit, new AbortController().signal)).rejects.toThrow(/conflict|确认/);
      expect(emit.mock.calls).toEqual([[page]]);
      expect(call).toHaveBeenCalledTimes(2);
      expect(call).toHaveBeenLastCalledWith("team_subscription_write", ack);
    }
  });

  it("相邻页面之间被另一会话重设或确认时拒绝继续输出", async () => {
    for (const changed of [{ revision: 3, after: nextCursor }, { revision: 2, after: null }]) {
      const call = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(acknowledged)
        .mockResolvedValueOnce({ ...page, ...changed, nextCursor: "b".repeat(32) });
      const emit = vi.fn();
      await expect(followSubscription(call, name, 1, emit, new AbortController().signal)).rejects.toThrow(/其他会话/);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledTimes(3);
    }
  });

  it("非法页、声明有下一页却不前进、游标倒退到 null 均不输出也不确认", async () => {
    for (const invalid of [{ name: "other" }, { revision: 0 }, { nextCursor: "bad" }, { nextCursor: null },
      { after: nextCursor, nextCursor: null, hasMore: false }, { after: nextCursor, items: [{}], hasMore: false }]) {
      const call = vi.fn().mockResolvedValueOnce({ ...page, ...invalid });
      const emit = vi.fn();
      await expect(followSubscription(call, name, 1, emit, new AbortController().signal)).rejects.toThrow(/无效/);
      expect(emit).not.toHaveBeenCalled();
      expect(call).toHaveBeenCalledTimes(1);
    }
  });

  it("自动确认前校验事件、可见字段与页内游标，允许末项被过滤", async () => {
    const record = { key: feature, cursor: "b".repeat(32), type: "record", kind: "progress",
      author: "alice", revision: 1, createdAt: new Date().toISOString() };
    for (const items of [[null], [{}], [record, record], [{ ...record, kind: "message" }],
      [{ ...record, content: "private" }], [{ ...record, cursor: nextCursor }, record],
      [record, { ...record, cursor: "c".repeat(32) }]]) {
      const call = vi.fn().mockResolvedValueOnce({ ...page, items });
      const emit = vi.fn();
      await expect(followSubscription(call, name, 2, emit, new AbortController().signal)).rejects.toThrow(/无效/);
      expect(call).toHaveBeenCalledTimes(1);
      expect(emit).not.toHaveBeenCalled();
    }
    const controller = new AbortController();
    const filtered = { ...page, items: [record] };
    const call = vi.fn().mockResolvedValueOnce(filtered).mockImplementationOnce(() => {
      controller.abort();
      return acknowledged;
    });
    const emit = vi.fn();
    await followSubscription(call, name, 2, emit, controller.signal);
    expect(emit).toHaveBeenCalledWith(filtered);
    expect(call).toHaveBeenLastCalledWith("team_subscription_write", ack);
  });

  it("没有新事件时等待，终止等待不发送确认", async () => {
    const controller = new AbortController();
    const call = vi.fn().mockResolvedValueOnce({ ...page, after: nextCursor, hasMore: false });
    const emit = vi.fn();
    const run = followSubscription(call, name, 1, emit, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await run;
    expect(emit).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("请求期间终止，即便响应到达也不输出", async () => {
    const controller = new AbortController();
    const call: CallTeam = async <T>() => {
      controller.abort();
      return page as T;
    };
    const emit = vi.fn();
    await followSubscription(call, name, 1, emit, controller.signal);
    expect(emit).not.toHaveBeenCalled();
  });
});
