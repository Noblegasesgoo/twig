import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { digest } from "../src/services/teamAdmin.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

let dir: string, service: TeamService, alice: string, bob: string, eve: string;
const project = "demo";
const send = { project, to: "bob", content: "请核对变更 🌱", requestId: "request_123-A", agent: "qa", feature: "支付" };
const err = (code: string) => expect.objectContaining({ code });
const files = (folder = "records") => readdirSync(join(dir, folder)).sort().map(name =>
  JSON.parse(readFileSync(join(dir, folder, name), "utf8")));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-messages-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  service.addProject(project, project);
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  eve = service.addMember("eve");
  service.grant(project, "alice", "editor");
  service.grant(project, "bob", "reader");
  service.grant(project, "eve", "editor");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  service.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("发送与确认各只追加一次，重启后文件和库一致，公共流、管理概览和审计不变", () => {
  const admin = service.adminRotate();
  // 重开只有旧版公开记录的项目。即使原键与未读计数的键相同，也不误读正文。
  service.publish(alice, { project, kind: "spec", key: "bob", expectedRevision: 0, content: "纯文本" });
  service.close();
  service = new TeamService(dir);
  expect(service.start(bob, { project }).messageCenter).toBeUndefined();
  const audit = files("audit");
  const overview = service.adminOverview(admin, { project });
  const start = service.start(eve, { project });
  const message = service.sendMessage(alice, send);
  const { id, createdAt } = message;
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  expect(message).toEqual({ id, from: "alice", to: "bob", content: send.content, createdAt,
    readAt: null, feature: send.feature, agent: send.agent });
  expect(service.messages(bob, { project, unread: true }).items).toEqual([message]);
  expect(service.start(bob, { project }).messageCenter).toEqual({ unread: 1, subscriptions: 0 });
  expect(service.start(alice, { project }).messageCenter).toBeUndefined();
  const ack = service.acknowledgeMessage(bob, { project, id });
  expect(ack).toEqual({ ...message, readAt: expect.any(String) });
  service.close();
  service = new TeamService(dir);
  expect(service.acknowledgeMessage(bob, { project, id })).toEqual(ack);
  expect(service.sendMessage(alice, send)).toEqual(ack);
  expect(service.messages(alice, { project, box: "sent" }).items).toEqual([ack]);
  expect(service.messages(bob, { project, unread: true }).items).toEqual([]);
  expect(service.start(bob, { project }).messageCenter).toBeUndefined();
  expect(service.changes(eve, { project, after: start.changeCursor }).items).toEqual([]);
  expect(service.start(eve, { project })).toEqual({ ...start, asOf: expect.any(String) });
  expect(service.adminOverview(admin, { project })).toEqual({ ...overview, asOf: expect.any(String) });
  expect(files("audit")).toEqual(audit);
  expect(service.context(eve, { project }).items).toEqual(start.specs.items);
  const rows = files().filter(row => row.kind !== "spec");
  expect(rows).toHaveLength(4);
  const counts = rows.filter(row => row.kind === "unread").sort((a, b) => a.revision - b.revision);
  expect(counts).toMatchObject([
    { key: "bob", revision: 1, content: '{"count":1}', author: "alice" },
    { key: "bob", revision: 2, content: '{"count":0}', author: "bob" },
  ]);
  expect(JSON.stringify(rows)).not.toContain(send.requestId);
  const repo = new TeamRepositories(join(dir, "team.db"));
  try {
    const [saved] = repo.library(project, "message", { key: id });
    const [receipt] = repo.library(project, "receipt", { key: id });
    expect(rows).toEqual(expect.arrayContaining([saved, receipt]));
    expect(repo.library(project, "unread", { key: "bob" })).toEqual([counts[1]]);
    expect(repo.library(project, "unread", { key: "bob", contains: ['"count":1'] })).toEqual([]);
    expect(repo.library(project, "unread", { key: "bob", offset: 1 })).toEqual([]);
    expect(repo.library(project, "unread", { key: "bob", limit: 0 })).toEqual([]);
    expect(saved).toMatchObject({ author: "alice", revision: 1, createdAt });
    expect(receipt).toMatchObject({ author: "bob", revision: 1, createdAt: ack.readAt, content: "{}" });
  } finally { repo.close(); }
});

it("正文不能伪造成员、路由或功能，第三方和发送人均不能代收件人确认", () => {
  const content = '{"to":"eve","agent":"test","feature":"other"}';
  const { id } = service.sendMessage(alice, { ...send, content });
  for (const input of [{ agent: "test" }, { feature: "other" }, { feature: "支付 " }]) {
    expect(service.messages(bob, { project, ...input }).items).toEqual([]);
  }
  expect(service.messages(eve, { project, agent: send.agent }).items).toEqual([]);
  expect(service.messages(eve, { project, box: "sent" }).items).toEqual([]);
  for (const token of [eve, alice]) {
    expect(() => service.acknowledgeMessage(token, { project, id })).toThrow(err("forbidden"));
    expect(() => service.messages(token, { project, before: id })).toThrow(err("invalid"));
  }
  expect(() => service.acknowledgeMessage(eve, { project, id: "0".repeat(64) })).toThrow(err("forbidden"));
  expect(() => service.sendMessage(bob, { ...send, to: "alice" })).toThrow(err("forbidden"));
  for (const to of ["alice", "missing"]) {
    expect(() => service.sendMessage(alice, { ...send, to })).toThrow(err("invalid"));
  }
  expect(files()).toHaveLength(2);
});

it("回复限同项目原双方和同功能，请求号按项目和发送者隔离，修改信封或正文冲突", () => {
  service.grant(project, "bob", "editor");
  const parent = service.sendMessage(alice, send);
  const reply = { project, to: "alice", replyTo: parent.id, requestId: send.requestId, content: "已核对" };
  const response = service.sendMessage(bob, reply);
  expect(response).toMatchObject({ from: "bob", to: "alice", feature: send.feature, replyTo: parent.id });
  expect(response.id).not.toBe(parent.id);
  expect(service.sendMessage(bob, { ...reply, feature: send.feature })).toEqual(response);
  for (const change of [{ content: "不同" }, { agent: "review" }, { feature: "不同" }, { to: "eve" }, { replyTo: response.id }]) {
    expect(() => service.sendMessage(alice, { ...send, ...change })).toThrow(err("conflict"));
  }
  expect(() => service.sendMessage(eve, reply)).toThrow(err("invalid"));
  expect(() => service.sendMessage(bob, { ...reply, to: "eve" })).toThrow(err("invalid"));
  expect(() => service.sendMessage(bob, { ...reply, feature: "不同" })).toThrow(err("invalid"));
  service.addProject("other", "项目二");
  for (const member of ["alice", "bob"]) service.grant("other", member, "editor");
  expect(() => service.sendMessage(bob, { ...reply, project: "other" })).toThrow(err("invalid"));
  expect(service.messages(bob, { project: "other" }).items).toEqual([]);
  expect(service.start(bob, { project: "other" }).messageCenter).toBeUndefined();
  expect(service.sendMessage(alice, { ...send, project: "other" }).id).not.toBe(parent.id);
  expect(() => service.messages(bob, { project: "other", before: parent.id })).toThrow(err("invalid"));
  expect(service.start(bob, { project }).messageCenter?.unread).toBe(1);
  expect(service.start(bob, { project: "other" }).messageCenter?.unread).toBe(1);
  expect(files()).toHaveLength(6);
});

it("同毫秒按写入倒序过滤后分页，确认锚点和插入新消息都不影响续页", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const page = { project, agent: send.agent, feature: send.feature, unread: true, limit: 2 };
  const msgs = Array.from({ length: 5 }, (_, i) => service.sendMessage(alice, { ...send, requestId: String(i) }));
  service.sendMessage(alice, { ...send, agent: "other", requestId: "agent" });
  service.sendMessage(alice, { ...send, feature: "other", requestId: "feature" });
  const first = service.messages(bob, page);
  expect(first).toEqual({ items: [msgs[4], msgs[3]], nextBefore: msgs[3].id });
  service.acknowledgeMessage(bob, { project, id: msgs[3].id });
  service.sendMessage(alice, send);
  const next = service.messages(bob, { ...page, before: first.nextBefore });
  expect(next).toEqual({ items: [msgs[2], msgs[1]], nextBefore: msgs[1].id });
  expect(service.messages(alice, { ...page, box: "sent", before: next.nextBefore }))
    .toEqual({ items: [msgs[0]], nextBefore: null });
  expect(() => service.messages(bob, { ...page, before: first.nextBefore, agent: "other" })).toThrow(err("invalid"));
  expect(service.messages(bob, { project, unread: false }).items).toHaveLength(8);
});

it("跨连接撤销、降权和令牌轮换即时作用于新请求及重试", () => {
  const { id } = service.sendMessage(alice, send);
  const peer = new TeamService(dir);
  try {
    peer.ungrant(project, "bob");
    expect(() => service.messages(bob, { project })).toThrow(err("forbidden"));
    expect(() => service.acknowledgeMessage(bob, { project, id })).toThrow(err("forbidden"));
    expect(() => service.sendMessage(alice, send)).toThrow(err("invalid"));
    peer.grant(project, "bob", "reader");
    peer.revoke("bob");
    expect(() => service.messages(bob, { project })).toThrow(err("unauthorized"));
    expect(() => service.sendMessage(alice, { ...send, requestId: "new" })).toThrow(err("invalid"));
    const next = peer.rotate("bob");
    expect(service.messages(next, { project }).items[0].id).toBe(id);
    peer.grant(project, "alice", "reader");
    expect(() => service.sendMessage(alice, send)).toThrow(err("forbidden"));
    peer.ungrant(project, "alice");
    expect(() => service.messages(alice, { project, box: "sent" })).toThrow(err("forbidden"));
  } finally { peer.close(); }
  expect(files()).toHaveLength(2);
});

it("严格校验长度、伪造字段和常见凭据，拒绝时不留归档", () => {
  for (const change of [{ from: "eve" }, { requestId: "" }, { requestId: "a".repeat(65) }, { requestId: "x/y" },
    { content: " " }, { content: "a".repeat(2049) }, { content: "token=secret" }, { content: "Bearer abc" },
    { content: "🌱".repeat(1024) + "!" }, { content: '{"access_token":"abc"}' },
    { content: '{"password": "abc"}' }, { content: "'apiKey': 'abc'" },
    { content: "使用 sk-123456789012" }, { content: "ghp_123456789012" },
    { content: bob }, { content: "a" + alice }, { content: digest(alice) }, { feature: alice }, { requestId: alice }]) {
    expect(() => service.sendMessage(alice, { ...send, ...change })).toThrow(err("invalid"));
  }
  for (const input of [{ limit: 0 }, { limit: 21 }, { box: "all" }, { before: "1" }, { member: "eve" }]) {
    expect(() => service.messages(bob, { project, ...input })).toThrow(err("invalid"));
  }
  expect(existsSync(join(dir, "records"))).toBe(false);
  expect(service.sendMessage(alice, { ...send, requestId: "a".repeat(64), content: "🌱".repeat(1024) }).content).toHaveLength(2048);
});

it("各字段独立检查凭证，任务标识的后缀和相邻字段不拼成凭证", () => {
  const input = { ...send, content: "认证方案切换到 Bearer", feature: "task-123456789012" };
  const message = service.sendMessage(alice, input);
  expect(service.messages(bob, { project, feature: input.feature }).items).toEqual([message]);
  const archived = files().find(row => row.kind === "message");
  expect(JSON.parse(archived.content)).toMatchObject({ content: input.content, feature: input.feature });
});

it("文件发布后出错时消息与确认分别完整回滚，均可原样重试", () => {
  const publish = StagedFiles.prototype.publish;
  const fail = () => vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("模拟提交前失败");
  });
  fail();
  expect(() => service.sendMessage(alice, send)).toThrow(err("internal"));
  expect(service.messages(bob, { project }).items).toEqual([]);
  expect(service.start(bob, { project }).messageCenter).toBeUndefined();
  expect(existsSync(join(dir, "records"))).toBe(false);
  const message = service.sendMessage(alice, send);
  const input = { project, id: message.id };
  fail();
  expect(() => service.acknowledgeMessage(bob, input)).toThrow(err("internal"));
  expect(service.messages(bob, { project, unread: true }).items).toEqual([message]);
  expect(files()).toHaveLength(2);
  expect(service.start(bob, { project }).messageCenter?.unread).toBe(1);
  expect(service.acknowledgeMessage(bob, input).readAt).toBeTruthy();
  expect(files()).toHaveLength(4);
});

it("两个独立进程同时重试同一消息和确认，消息、回执和未读增减各写一次", async () => {
  const peers = Array.from({ length: 2 }, () => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { TeamService } from "./src/services/teamService.ts";
      const service = new TeamService(process.env.TEST_DIR);
      const { alice, bob, send } = JSON.parse(process.env.TEST_DATA);
      try {
        process.stdout.write("ready");
        for await (const chunk of process.stdin) break;
        const { id } = service.sendMessage(alice, send);
        const ack = service.acknowledgeMessage(bob, { project: send.project, id });
        process.stdout.write(JSON.stringify(ack));
      } finally { service.close(); }
    `], { env: { ...process.env, TEST_DIR: dir, TEST_DATA: JSON.stringify({ alice, bob, send }) },
      stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(child, "close");
    const ready = Promise.race([once(child.stdout, "data"), exit]).then(([data]) => String(data));
    return { child, ready, exit };
  });
  try {
    expect(await Promise.all(peers.map(peer => peer.ready))).toEqual(["ready", "ready"]);
    const results = await Promise.all(peers.map(async ({ child, exit }) => {
      let output = "";
      child.stdout.on("data", data => { output += data; });
      child.stdin.end("go");
      expect((await exit)[0]).toBe(0);
      return JSON.parse(output);
    }));
    expect(results[0]).toEqual(results[1]);
    expect(results[0].readAt).toBeTruthy();
    expect(service.messages(bob, { project }).items).toEqual([results[0]]);
    expect(service.start(bob, { project }).messageCenter).toBeUndefined();
    expect(files().map(row => row.kind).sort()).toEqual(["message", "receipt", "unread", "unread"]);
  } finally {
    for (const { child } of peers) if (child.exitCode === null) child.kill();
  }
}, 30000);
