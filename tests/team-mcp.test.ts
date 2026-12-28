import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import type { TeamTaskEvent } from "../src/domain/types.js";
import { TeamService } from "../src/services/teamService.js";
import { startTeamServer } from "../src/mcp/teamServer.js";

let dir: string;
let service: TeamService;
let server: Awaited<ReturnType<typeof startTeamServer>>;
let base: string;
let alice: string;
let bob: string;
const clients: Client[] = [];
const record = { project: "demo", kind: "progress", key: "注册流程" };
const update = { ...record, content: "已完成表单", expectedRevision: 0 };
const changeCursor = expect.stringMatching(/^[0-9a-f]{32}$/);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-team-mcp-"));
  service = new TeamService(dir);
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  service.addProject("demo", "示例");
  service.addProject("private", "私有");
  service.grant("demo", "alice", "editor");
  service.grant("private", "alice", "editor");
  service.grant("demo", "bob", "reader");
  server = await startTeamServer(service, { port: 0, publicUrl: "https://twig.example.com" });
  base = "http://127.0.0.1:" + server.port;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map(client => client.close()));
  await server?.close();
  service?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(token: string) {
  const client = new Client({ name: "twig-team-test", version: "1" });
  clients.push(client);
  const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  });
  await client.connect(transport);
  expect(transport.sessionId).toBeUndefined();
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}, error = false) {
  const response = await client.callTool({ name, arguments: args });
  expect(!!response.isError).toBe(error);
  expect(response.content).toEqual([{ type: "text", text: expect.any(String) }]);
  return JSON.parse((response.content as { text: string }[])[0].text);
}

describe("团队 MCP 双客户端", () => {
  it("团队简报只含当前项目和指定任务的有效公开资料，关键词可找回较早项目记忆", async () => {
    const reader = await connect(bob);
    const project = "demo", task = "退款", args = { project, task };
    service.taskWrite(alice, { project, key: task, action: "create", title: "退款试算", expectedRevision: 0 });
    expect(service.brief(bob, args).incompleteRules).toBe(true);
    const save = { project, key: task, expectedRevision: 0 };
    service.publish(alice, { ...save, kind: "spec", content: "全程留痕" });
    service.publish(alice, { ...save, kind: "handoff", content: "核对金额" });
    service.publish(alice, { ...save, kind: "progress", key: "other", content: "不可见进度" });
    const memory = { project, source: "guide", expectedRevision: 0, key: "money", content: "不可见" };
    service.memoryWrite(alice, { ...memory, scope: "personal" });
    service.memoryWrite(alice, { ...memory, scope: "feature", feature: "other" });
    service.memoryWrite(alice, { ...memory, scope: "feature", feature: task, expiresAt: "2000-01-01T00:00:00Z" });
    service.memoryWrite(alice, { ...memory, scope: "project" });
    service.memoryWrite(alice, { project, key: memory.key, scope: "project", expectedRevision: 1, invalidate: true, reason: "作废" });
    service.memoryWrite(alice, { ...memory, scope: "feature", feature: task, key: "round", content: "保留小数" });
    service.memoryWrite(alice, { ...memory, scope: "project", key: "old", content: "拆单校验" });
    for (let i=0; i<21; i++) service.memoryWrite(alice, { ...memory, scope: "project", key: "n"+i, content: "一般提示" });
    const before = service.start(bob, { project });
    const brief = await call(reader, "team_brief", { ...args, query: "拆单", budget: 2048 });
    expect(brief).toMatchObject({ truncated: true, incompleteRules: false });
    expect(brief.used).toBe(Buffer.byteLength(JSON.stringify(brief)));
    expect(brief.items.map((i: any) => i.text)).toEqual(expect.arrayContaining(["全程留痕", "核对金额", "保留小数", "拆单校验"]));
    expect(JSON.stringify(brief)).not.toContain("不可见");
    expect(service.start(bob, { project }).changeCursor).toBe(before.changeCursor);
    for (const invalid of [{ query: "A\u0085B" }, { query: "\u2028B" }, { query: "A\u2029" },
      { repos: ["web=."] }, { task: "unknown" }, { budget: 1023 }, { budget: 32769 }, { query: " " }]) {
      expect(await call(reader, "team_brief", { ...args, ...invalid }, true)).toMatchObject({ code: "invalid" });
    }
    expect(await call(reader, "team_brief", { ...args, project: "private" }, true)).toMatchObject({ code: "forbidden" });
    service.ungrant(project, "bob");
    expect(await call(reader, "team_brief", args, true)).toMatchObject({ code: "forbidden" });
  });

  it("同一计划在两个客户端预览、应用、领取和接手，定向任务排在新工作前", async () => {
    const a = await connect(alice), b = await connect(bob);
    const project = "demo", root = { project, key: "release" };
    const args = { ...root, scope: ["app/src", "api/src"], title: "发布" };
    const { planHash } = await call(b, "team_plan", args);
    const apply = { ...args, planHash, optIn: true };
    expect(await call(b, "team_apply_plan", apply, true)).toMatchObject({ code: "forbidden" });
    expect(await call(a, "team_apply_plan", apply)).toMatchObject({ planHash });
    service.grant(project, "bob", "editor");
    const { candidates } = await call(a, "team_schedule", root);
    const session = "s1";
    const { lease, key } = await call(a, "team_auto_claim", { project, candidates: [candidates[1]], session, optIn: true });
    await call(b, "team_handoff_request", { project, key, action: "request", expectedRevision: 2, reason: "私有" });
    const result = await call(a, "team_auto_handoff", { project, key, session, lease, expectedRevision: 2,
      recipients: ["bob"], progress: "已自测", optIn: true });
    expect(result).toMatchObject({ status: "accepted", requester: "bob" });
    expect(result).not.toHaveProperty("reason");
    expect((await call(b, "team_schedule", root)).parallel).toEqual(["release-api", "release-app"]);
    expect((await call(a, "team_schedule", root)).parallel).toEqual(["release-app"]);
  });

  it("围绕同一任务从编辑检查、自动领取、私下申请到批准后重新领取", async () => {
    const owner = await connect(alice), peer = await connect(bob);
    const task = { project: "demo", key: "refund" };
    const scope = ["api/src"];
    const claim = { project: task.project, session: "first", optIn: true,
      candidates: [{ key: task.key, expectedRevision: 1, scope }] };
    await call(owner, "team_task_write", { ...task, action: "create", title: "退款", expectedRevision: 0 });
    expect(await call(peer, "team_auto_claim", claim, true)).toMatchObject({ code: "forbidden" });
    expect(await call(owner, "team_auto_claim", { ...claim, optIn: false }, true)).toMatchObject({ code: "invalid" });
    const held = await call(owner, "team_auto_claim", claim);
    service.grant(task.project, "bob", "editor");
    const check = { ...task, session: "first", lease: held.lease, scope: ["api/src/refund.ts"] };
    expect(await call(owner, "team_edit_check", check)).toMatchObject({ canEdit: true });
    expect(await call(peer, "team_edit_check", check)).toMatchObject({ canEdit: false });
    const req = await call(peer, "team_handoff_request", {
      ...task, action: "request", expectedRevision: held.revision, reason: "接手联调",
    });
    expect(await call(owner, "team_handoff_requests", { project: task.project })).toMatchObject({ items: [req] });
    expect(await call(owner, "team_edit_check", check)).toMatchObject({ canEdit: true });
    const accepted = await call(owner, "team_handoff_request", {
      project: task.project, action: "accept", id: req.id, lease: held.lease, progress: "接口就绪",
    });
    expect(accepted).toMatchObject({ status: "accepted", handoffRevision: 3 });
    expect(await call(owner, "team_edit_check", check)).toMatchObject({ canEdit: false, canClaim: false });
    const next = await call(peer, "team_auto_claim", { ...claim, session: "second",
      candidates: [{ key: task.key, expectedRevision: accepted.handoffRevision, scope }] });
    expect(next.lease).not.toBe(held.lease);
    const result = await call(peer, "team_edit_check", { ...check, session: "second", lease: next.lease });
    expect(result).toMatchObject({ canEdit: true, owner: "bob", revision: 4 });
    expect(JSON.stringify([result, accepted, req])).not.toContain(held.lease);
  });

  it("成员页只挂载静态资源，沿用原 MCP 的令牌、项目和来源校验", async () => {
    const page = await fetch(base + "/messages");
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).not.toContain(alice);
    expect(html).not.toContain(bob);
    for (const ext of ["css", "js"]) {
      const path = "/team-assets/messages." + ext;
      expect(html).toContain(path);
      expect((await fetch(base + path)).status).toBe(200);
    }
    expect((await fetch(base + "/messages", { headers: { Origin: "https://other.example" } })).status).toBe(403);
    expect((await fetch(base + "/messages?token=invalid")).status).toBe(404);
    expect((await fetch(base + "/messages", { method: "POST" })).status).toBe(404);
  });

  it("私信和订阅与共享游标分离，未读数只给本人，确认空页后仍能收到新事件", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    const project = { project: "demo" };
    const sub = { ...project, name: "api" };
    const sent = { ...project, requestId: "retry", to: "bob", agent: "qa", content: "待复核接口" };
    expect((await call(b, "team_start", project)).messageCenter).toBeUndefined();
    await call(b, "team_subscription_write", { ...sub, action: "set", expectedRevision: 0,
      types: ["record"], feature: record.key });
    const msg = await call(a, "team_message_send", sent);
    expect(await call(a, "team_message_send", sent)).toEqual(msg);
    expect(await call(b, "team_message_send", { ...sent, to: "alice" }, true)).toMatchObject({ code: "forbidden" });
    expect(await call(b, "team_messages", { ...project, agent: "qa", unread: true })).toEqual({
      items: [msg], nextBefore: null,
    });
    const start = await call(b, "team_start", project);
    expect(start).toMatchObject({ changeCursor: null, messageCenter: { unread: 1, subscriptions: 1 } });
    expect(JSON.stringify(start)).not.toContain(sent.content);
    expect((await call(a, "team_start", project)).messageCenter).toBeUndefined();
    expect(await call(a, "team_subscriptions", project)).toEqual({ items: [] });
    await call(b, "team_message_ack", { ...project, id: msg.id });
    expect((await call(b, "team_start", project)).messageCenter.unread).toBe(0);
    expect((await call(a, "team_messages", { ...project, box: "sent" })).items[0].readAt).toBeTruthy();
    expect((await call(a, "team_changes", project)).items).toHaveLength(0);
    await call(a, "team_publish", { ...update, key: "其他" });
    await call(a, "team_publish", update);
    const skipped = await call(b, "team_subscription_events", { ...sub, limit: 1 });
    expect(skipped).toMatchObject({ after: null, items: [], nextCursor: changeCursor, hasMore: true });
    const ack = { ...sub, action: "ack", expectedRevision: skipped.revision, after: null, cursor: skipped.nextCursor };
    await call(b, "team_subscription_write", ack);
    expect(await call(b, "team_subscription_write", ack, true)).toMatchObject({ code: "conflict" });
    const next = await call(b, "team_subscription_events", sub);
    expect(next.items).toMatchObject([{ key: record.key, type: "record" }]);
    expect((await call(b, "team_changes", project)).items).toHaveLength(2);
    service.ungrant("demo", "bob");
    for (const name of ["team_messages", "team_subscriptions"]) {
      expect(await call(b, name, project, true)).toMatchObject({ code: "forbidden" });
    }
  });
  it("项目启用后由持有人 Agent 提炼，另一会话仅能读到审核有效的经验", async () => {
    const [writer, reader] = await Promise.all([connect(alice), connect(bob)]);
    const admin = service.adminRotate();
    const project = { project: "demo" };
    const task = { ...project, key: "orders" };
    const manage = (input: object) => service.adminGovernance(admin, { ...project, ...input });
    expect(await call(writer, "team_start", project)).not.toHaveProperty("experiences");
    manage({ action: "policy", enabled: true, ttlDays: 30, expectedRevision: 0 });
    expect((await call(writer, "team_start", project)).experiences.guidance).toContain("team_memory_capture");
    await call(writer, "team_task_write", { ...task, action: "create", title: "订单预览", expectedRevision: 0 });
    const { lease, revision } = await call(writer, "team_task_write", { ...task, action: "claim", session: "one", expectedRevision: 1 });
    const complete = { ...task, action: "complete", lease, expectedRevision: revision };
    expect(await call(writer, "team_task_write", complete, true)).toMatchObject({ code: "capture_required" });
    const before = await call(reader, "team_start", project);
    const draft = { category: "practice", title: "验收订单", source: "spec/orders.md", content: "先核对返回字段" };
    const input = { ...project, task: task.key, lease, expectedRevision: revision, draft };
    expect(await call(reader, "team_memory_capture", input, true)).toMatchObject({ code: "forbidden" });
    expect(await call(writer, "team_memory_capture", input)).toEqual({ recorded: true, skipped: false });
    expect(await call(reader, "team_experiences", project)).toEqual({ items: [], nextOffset: null });
    expect((await call(reader, "team_start", project)).changeCursor).toBe(before.changeCursor);
    expect(await call(writer, "team_task_write", complete)).toMatchObject({ state: "done" });
    const { items: [row] } = manage({ action: "list" }) as any;
    manage({ action: "review", key: row.key, expectedRevision: row.revision, decision: "publish", reason: "内部审核注释" });
    const list = await call(reader, "team_experiences", { ...project, query: "订单", task: task.key });
    expect(list.items).toMatchObject([{ ...draft, score: 60, task: task.key }]);
    expect(JSON.stringify(list)).not.toContain("内部审核注释");
    expect((await call(reader, "team_start", project)).experiences.items).toEqual(list.items);
    expect(await call(reader, "team_experiences", { project: "private" }, true)).toMatchObject({ code: "forbidden" });
    expect((await call(reader, "team_memory_search", project)).items).toEqual([]);
    manage({ action: "policy", enabled: false, ttlDays: 30, expectedRevision: 1 });
    expect((await call(reader, "team_experiences", project)).items).toEqual([]);
    expect(await call(writer, "team_start", project)).not.toHaveProperty("experiences");
    expect(manage({ action: "list" })).toMatchObject({ items: [{ status: "published" }] });
  });

  it("仅公开团队工具，进度与交接由授权成员显式发布，读者可接续查看历史", async () => {
    const [writer, reader] = await Promise.all([connect(alice), connect(bob)]);
    const { tools } = await reader.listTools();
    expect(tools.every(t => t.name.startsWith("team_") && t.inputSchema.additionalProperties === false)).toBe(true);
    expect(Object.fromEntries(tools.map(t => [t.name, t.annotations?.readOnlyHint]))).toEqual({
      team_delivery: true, team_permissions: true, team_projects: true, team_context: true, team_history: true, team_publish: false,
      team_archive_index: true, team_archive_read: true, team_archive_write: false,
      team_feature_context: true, team_archive_history: true, team_archive_patch: false,
      team_runs: true, team_run_report: false,
      team_knowledge: true, team_propose: false, team_task_check: true, team_sources: true, team_source_preview: true,
      team_memory_write: false, team_memory_search: true, team_memory_history: true,
      team_memory_capture: false, team_experiences: true,
      team_inbox_status: true, team_message_send: false, team_messages: true, team_message_ack: false,
      team_subscriptions: true, team_subscription_write: false, team_subscription_events: true,
      team_plan: true, team_apply_plan: false, team_schedule: true, team_auto_handoff: false,
      team_edit_check: true, team_auto_claim: false, team_handoff_requests: true, team_handoff_request: false,
      team_task_write: false, team_task_list: true, team_task_events: true, team_brief: true, team_start: true, team_changes: true,
    });
    await expect(reader.callTool({ name: "get_spec", arguments: { root: dir } })).rejects.toThrow();
    expect(await call(reader, "team_projects")).toEqual([{ project: "demo", name: "示例", role: "reader" }]);
    expect(await call(reader, "team_context", { project: "private" }, true)).toMatchObject({ code: "forbidden" });
    expect(await call(reader, "team_publish", update, true)).toMatchObject({ code: "forbidden" });
    expect(await call(reader, "team_context", record)).toEqual({ items: [], nextOffset: null });

    const first = await call(writer, "team_publish", update);
    expect(first).toMatchObject({ ...record, content: update.content, revision: 1, author: "alice" });
    const files = readdirSync(join(dir, "records"));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "records", files[0]), "utf8"))).toEqual(first);
    expect(await call(reader, "team_context", record)).toMatchObject({ items: [first] });
    const handoff = await call(writer, "team_publish", { ...update, kind: "handoff", content: "下一步联调" });
    expect(await call(reader, "team_context", { project: "demo", kind: "handoff" })).toMatchObject({ items: [handoff] });

    service.grant("demo", "bob", "editor");
    const second = await call(reader, "team_publish", { ...update, content: "联调通过", expectedRevision: first.revision });
    expect(second).toMatchObject({ revision: 2, author: "bob" });
    expect(await call(writer, "team_publish", update, true)).toMatchObject({ code: "conflict" });
    expect(await call(writer, "team_context", record)).toEqual({ items: [second], nextOffset: null });
    expect(await call(writer, "team_history", { ...record, limit: 1 })).toEqual({ items: [second], nextOffset: 1 });
    expect(await call(writer, "team_history", { ...record, offset: 1 })).toEqual({ items: [first], nextOffset: null });
  });

  it("并行请求隔离身份和权限，已连接客户端立即受撤权、轮换和吊销约束", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    service.grant("demo", "bob", "editor");
    const writes = await Promise.all([a, b].map((client, i) => call(client, "team_publish", { ...update, key: String(i) })));
    expect(writes.map(w => w.author)).toEqual(["alice", "bob"]);
    const results = await Promise.all([a, b].map(client => client.callTool({ name: "team_publish", arguments: update })));
    expect(results.filter(r => r.isError)).toHaveLength(1);
    expect((await call(a, "team_history", record)).items).toHaveLength(1);

    // 与管理 CLI 一样，独立连接修改权限，服务端无需重启。
    const admin = new TeamService(dir);
    try {
      admin.ungrant("demo", "bob");
    } finally {
      admin.close();
    }
    expect(await call(b, "team_projects")).toEqual([]);
    expect(await call(b, "team_history", record, true)).toMatchObject({ code: "forbidden" });
    const replacement = service.rotate("bob");
    await expect(b.listTools()).rejects.toThrow(/401|unauthorized/i);
    const rotated = await connect(replacement);
    service.revoke("bob");
    await expect(rotated.listTools()).rejects.toThrow(/401|unauthorized/i);
    expect(await call(a, "team_projects")).toHaveLength(2);
  });

  it("拒绝伪造身份、本地路径和越界参数，不回显内部异常", async () => {
    const client = await connect(alice);
    for (const invalid of [
      { author: "bob" }, { token: bob }, { root: dir }, { project: "../demo" }, { kind: "unknown" },
      { key: "多\n行" }, { content: " " }, { content: "x".repeat(16385) }, { expectedRevision: -1 },
    ]) {
      expect(await call(client, "team_publish", { ...update, ...invalid }, true)).toMatchObject({ code: "invalid" });
    }
    expect(await call(client, "team_projects", { member: "alice" }, true)).toMatchObject({ code: "invalid" });
    expect(await call(client, "team_context", { project: "demo", limit: 21 }, true)).toMatchObject({ code: "invalid" });
    expect((await call(client, "team_context", { project: "demo" })).items).toEqual([]);
    vi.spyOn(service, "projects").mockImplementationOnce(() => { throw new Error(dir + alice); });
    const error = await call(client, "team_projects", {}, true);
    expect(error).toMatchObject({ code: "internal" });
    expect(JSON.stringify(error)).not.toContain(alice);
    expect(JSON.stringify(error)).not.toContain(dir);
  });
});

describe("团队项目增量 MCP 双客户端", () => {
  const project = { project: "demo" };

  it("拒绝跨项目、未知或畸形游标，不允许用游标探测未授权项目", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    await call(a, "team_publish", update);
    await call(a, "team_publish", { ...update, project: "private" });
    const { changeCursor: foreign } = await call(a, "team_start", { project: "private" });
    expect(foreign).toEqual(changeCursor);
    const unknown = "f".repeat(32);
    for (const after of [foreign, unknown]) {
      expect(await call(b, "team_changes", { project: "private", after }, true)).toMatchObject({ code: "forbidden" });
      expect(await call(a, "team_changes", { ...project, after }, true)).toMatchObject({ code: "invalid" });
    }
    for (const invalid of [
      { after: 0 }, { after: "" }, { after: "g".repeat(32) }, { limit: 0 }, { limit: 21 }, { limit: 1.5 },
      { offset: 1 }, { member: "alice" }, { token: alice }, { root: dir }, { project: "../demo" },
    ]) {
      expect(await call(b, "team_changes", { ...project, ...invalid }, true)).toMatchObject({ code: "invalid" });
    }
    expect(await call(b, "team_task_events", { ...project, after: foreign }, true)).toMatchObject({ code: "invalid" });
    for (const invalid of [
      { mine: "true" }, { mine: true, owner: "alice" }, { mine: true, offset: 1 }, { before: 3 },
      { mine: false, before: 3 }, { mine: true, before: 0 }, { mine: true, before: 2.5 },
    ]) {
      expect(await call(b, "team_task_list", { ...project, ...invalid }, true)).toMatchObject({ code: "invalid" });
    }
  });

  it("个人记忆不推进游标，记录和共享记忆只返回定位与版本信息", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    const draft = { ...project, key: "草稿", content: "仅内部", source: "访谈", expectedRevision: 0 };
    await call(a, "team_memory_write", { ...draft, scope: "personal" });
    await call(a, "team_memory_write", {
      ...project, key: draft.key, scope: "personal", expectedRevision: 1, invalidate: true, reason: "撤回",
    });
    expect(await call(a, "team_changes", project)).toEqual({ items: [], nextCursor: null, hasMore: false });
    const start = await call(b, "team_start", project);
    expect(start).toMatchObject({ changeCursor: null, cursor: 0 });
    const progress = await call(a, "team_publish", update);
    const memory = { ...project, scope: "feature", feature: record.key, key: "发布策略" };
    const written = await call(a, "team_memory_write", {
      ...draft, ...memory, expiresAt: "2040-01-01T08:00:00+08:00",
    });
    const invalidated = await call(a, "team_memory_write", {
      ...memory, expectedRevision: 1, invalidate: true, reason: "已替换",
    });
    const page = await call(b, "team_changes", { ...project, after: start.changeCursor });
    const common = { cursor: changeCursor, author: "alice", revision: 1 };
    const feature = { ...common, type: "memory", scope: memory.scope, feature: memory.feature,
      key: memory.key, expiresAt: written.expiresAt };
    expect(page.items).toEqual([
      { ...common, type: "record", kind: record.kind, key: record.key, createdAt: progress.createdAt },
      { ...feature, action: "write", createdAt: written.createdAt },
      { ...feature, revision: 2, action: "invalidate", createdAt: invalidated.createdAt },
    ]);
    expect(page.nextCursor).toBe(page.items.at(-1).cursor);
    expect(await call(a, "team_changes", project)).toEqual(page);
    expect(await call(b, "team_start", project)).toMatchObject({ changeCursor: page.nextCursor, cursor: 0 });
  });

  it("从快照分页时两人并发追加，按提交顺序读到每一版且不重复", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    service.grant("demo", "bob", "editor");
    await call(a, "team_publish", update);
    const { changeCursor: after } = await call(b, "team_start", project);
    expect(after).toEqual(changeCursor);
    await call(a, "team_publish", { ...update, expectedRevision: 1 });
    await call(a, "team_publish", { ...update, expectedRevision: 2 });
    const first = await call(b, "team_changes", { ...project, after, limit: 1 });
    expect(first).toMatchObject({ items: [{ key: record.key, revision: 2 }], hasMore: true });
    expect(first.nextCursor).toBe(first.items[0].cursor);
    await Promise.all([
      call(a, "team_publish", { ...update, key: "规范", kind: "spec" }),
      call(b, "team_memory_write", {
        ...project, scope: "project", key: "约定", content: "先测", source: "评审", expectedRevision: 0,
      }),
    ]);
    const rest = await call(b, "team_changes", { ...project, after: first.nextCursor, limit: 20 });
    expect(rest.items).toHaveLength(3);
    expect(rest.items[0]).toMatchObject({ key: record.key, revision: 3 });
    expect(rest.items.slice(1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "record", kind: "spec", key: "规范", author: "alice" }),
      expect.objectContaining({ type: "memory", scope: "project", key: "约定", author: "bob" }),
    ]));
    expect(rest.hasMore).toBe(false);
    expect(rest.nextCursor).toBe(rest.items.at(-1).cursor);
    expect(await call(a, "team_changes", { ...project, after })).toEqual({
      ...rest, items: [...first.items, ...rest.items],
    });
    expect(await call(b, "team_changes", { ...project, after: rest.nextCursor })).toEqual({
      items: [], nextCursor: rest.nextCursor, hasMore: false,
    });
  });
});

describe("团队记忆 MCP 双客户端", () => {
  const project = { project: "demo" };
  const entry = { ...project, scope: "project", key: "发布策略" };
  const draft = { content: "灰度上线", source: "ADR-42", expectedRevision: 0 };

  it("读者可按正文、出处和键检索，更新检查版本，历史保留原作者", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    const write = { ...entry, ...draft };
    expect(await call(b, "team_memory_write", write, true)).toMatchObject({ code: "forbidden" });
    for (const [name, args] of [
      ["team_memory_search", {}], ["team_memory_history", entry], ["team_memory_write", write],
    ] as const) {
      expect(await call(b, name, { ...args, project: "private" }, true)).toMatchObject({ code: "forbidden" });
    }
    const first = await call(a, "team_memory_write", write);
    expect(first).toMatchObject({
      ...entry, content: draft.content, source: draft.source, author: "alice", revision: 1, status: "active",
    });
    for (const query of ["灰度", "adr-42", "策略"]) {
      expect(await call(b, "team_memory_search", { ...project, query })).toEqual({ items: [first], nextOffset: null });
    }
    service.grant("demo", "bob", "editor");
    const second = await call(b, "team_memory_write", { ...write, content: "全量上线", expectedRevision: first.revision });
    expect(second).toMatchObject({ author: "bob", revision: 2 });
    expect(await call(a, "team_memory_write", { ...write, expectedRevision: 1 }, true)).toMatchObject({ code: "conflict" });
    expect(await call(a, "team_memory_search", project)).toEqual({ items: [second], nextOffset: null });
    expect(await call(a, "team_memory_search", { ...project, query: "灰度" })).toMatchObject({ items: [] });
    expect(await call(a, "team_memory_history", { ...entry, limit: 1 })).toEqual({ items: [second], nextOffset: 1 });
    expect(await call(b, "team_memory_history", { ...entry, offset: 1 })).toEqual({ items: [first], nextOffset: null });
  });

  it("个人记忆按成员隔离，同名键分别维护版本，轮换令牌后仍能读取", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    const personal = { ...entry, scope: "personal" };
    const write = { ...personal, ...draft };
    await call(a, "team_memory_write", write);
    expect(await call(b, "team_memory_write", write, true)).toMatchObject({ code: "forbidden" });
    service.grant("demo", "bob", "editor");
    expect(await call(b, "team_memory_search", { ...project, includeInactive: true })).toEqual({ items: [], nextOffset: null });
    expect(await call(b, "team_memory_history", personal)).toEqual({ items: [], nextOffset: null });
    expect(await call(b, "team_memory_write", { ...write, author: "alice" }, true)).toMatchObject({ code: "invalid" });
    const own = await call(b, "team_memory_write", { ...write, content: "单独复核" });
    expect(own).toMatchObject({ author: "bob", revision: 1 });
    expect(await call(b, "team_memory_history", personal)).toEqual({ items: [own], nextOffset: null });
    const rotated = await connect(service.rotate("alice"));
    expect(await call(rotated, "team_memory_search", { ...project, scope: "personal" })).toMatchObject({
      items: [{ author: "alice", content: draft.content }],
    });
  });

  it("任务、进度和交接的键可原样用于功能记忆和接入快照", async () => {
    const [writer, reader] = await Promise.all([connect(alice), connect(bob)]);
    for (const key of ["api.v2", "feature/cart", "报表 导出"]) {
      const progress = await call(writer, "team_publish", { ...update, key });
      const handoff = await call(writer, "team_publish", { ...update, key, kind: "handoff" });
      const task = await call(writer, "team_task_write", {
        ...project, key, action: "create", title: "联调", expectedRevision: 0,
      });
      const filter = { ...project, feature: key };
      const identity = { ...entry, ...filter, scope: "feature" };
      const memory = await call(writer, "team_memory_write", { ...identity, ...draft });
      expect(memory).toMatchObject({ ...identity, revision: 1 });
      expect((await call(reader, "team_memory_search", filter)).items).toEqual([memory]);
      expect((await call(reader, "team_memory_history", identity)).items).toEqual([memory]);
      expect(await call(reader, "team_start", filter)).toMatchObject({
        progress: { items: [progress] }, handoffs: { items: [handoff] },
        tasks: { items: [task] }, featureMemories: { items: [memory] },
      });
    }
  });

  it("功能记忆按 feature 区分，过期或作废后不会重新显示旧版", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    const feature = { ...entry, scope: "feature", feature: "signup" };
    const write = { ...feature, ...draft };
    for (const invalid of [{ feature: undefined }, { scope: "project" }, { source: undefined }, { invalidate: true }]) {
      expect(await call(a, "team_memory_write", { ...write, ...invalid }, true)).toMatchObject({ code: "invalid" });
    }
    const first = await call(a, "team_memory_write", write);
    await call(a, "team_memory_write", { ...write, feature: "login" });
    expect(await call(b, "team_memory_search", { ...project, feature: "signup" })).toMatchObject({ items: [first] });
    const invalidated = await call(a, "team_memory_write", {
      ...feature, expectedRevision: 1, invalidate: true, reason: "策略调整",
    });
    expect(invalidated).toMatchObject({ content: draft.content, source: draft.source, revision: 2, status: "invalidated" });
    const expired = await call(a, "team_memory_write", {
      ...write, feature: "login", expectedRevision: 1, expiresAt: "2020-01-01T00:00:00.000Z",
    });
    expect(expired).toMatchObject({ revision: 2, status: "expired" });
    expect(await call(b, "team_memory_search", project)).toEqual({ items: [], nextOffset: null });
    const all = await call(b, "team_memory_search", { ...project, includeInactive: true });
    expect(all.items).toHaveLength(2);
    expect(all.items).toEqual(expect.arrayContaining([invalidated, expired]));
    expect(await call(b, "team_memory_history", feature)).toEqual({ items: [invalidated, first], nextOffset: null });
  });
});

describe("团队任务 MCP 双客户端", () => {
  const project = { project: "demo" };
  const task = { ...project, key: "api" };
  const create = { ...task, action: "create", expectedRevision: 0, title: "发布接口" };
  const claim = { ...task, action: "claim", expectedRevision: 1, session: "desktop" };

  function expectPrivateLease(lease: string, ...responses: unknown[]) {
    const text = JSON.stringify(responses);
    expect(text).not.toMatch(/"lease[^"]*":/i);
    expect(text).not.toContain(lease);
    expect(text).not.toContain(createHash("sha256").update(lease).digest("hex"));
  }

  it("我的任务跨功能独立分页，先过滤他人和已过期租约，再截取五条", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    service.grant("demo", "bob", "editor");
    const mine = { ...project, mine: true };
    const expected = [];
    for (const key of ["a", "b", "c", "d", "e", "f"]) {
      await call(a, "team_task_write", { ...create, key });
      const { lease, ...active } = await call(b, "team_task_write", { ...claim, key });
      expected.unshift(active);
    }
    await call(a, "team_task_write", create);
    const short = await call(b, "team_task_write", { ...claim, ttlSeconds: 30 });
    for (const key of ["g", "h", "i", "j", "k"]) {
      await call(a, "team_task_write", { ...create, key });
    }
    await call(a, "team_task_write", { ...claim, key: "k" });
    const before = await call(b, "team_start", project);
    const page = await call(b, "team_changes", project);
    expect(page.items).toHaveLength(10);
    expect(page.hasMore).toBe(true);
    expect(before.tasks.items.map((t: { key: string }) => t.key)).toEqual(["k", "j", "i", "h", "g"]);
    expect(before.myTasks.items[0]).toMatchObject({ key: task.key, owner: "bob" });
    vi.setSystemTime(Date.parse(short.expiresAt));
    const snapshot = await call(b, "team_start", { ...project, feature: "k" });
    expect(snapshot.tasks.items).toMatchObject([{ key: "k", owner: "alice" }]);
    // 首屏中有一项刚过期。按上次最后一项继续，剩余两项都必须出现。
    expect(before.myTasks.nextBefore).toEqual(expect.any(Number));
    expect(await call(b, "team_task_list", { ...mine, before: before.myTasks.nextBefore })).toEqual({
      items: expected.slice(4), nextBefore: null,
    });
    expect(snapshot.myTasks).toEqual({ items: expected.slice(0, 5), nextBefore: expect.any(Number) });
    expect(await call(b, "team_task_list", { ...mine, before: snapshot.myTasks.nextBefore })).toEqual({
      items: expected.slice(5), nextBefore: null,
    });
    expect(await call(b, "team_task_list", { ...mine, key: "k" })).toEqual({ items: [], nextBefore: null });
    expect(await call(a, "team_task_list", mine)).toEqual({ items: snapshot.tasks.items, nextBefore: null });
    expect(await call(b, "team_task_list", { ...project, mine: false, limit: 5 })).toEqual(before.tasks);
    expect(snapshot.changeCursor).toBe(before.changeCursor);
    expect(await call(b, "team_changes", { ...project, after: before.changeCursor })).toEqual({
      items: [], nextCursor: before.changeCursor, hasMore: false,
    });
    expectPrivateLease(short.lease, before, snapshot);
  });

  it("拒绝冒名、缺少动作参数、越权和越界请求，读者可以查看任务与事件", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    expect(await call(b, "team_task_write", create, true)).toMatchObject({ code: "forbidden" });
    for (const name of ["team_task_list", "team_task_events"]) {
      expect(await call(b, name, { project: "private" }, true)).toMatchObject({ code: "forbidden" });
      expect(await call(b, name, { ...project, limit: 21 }, true)).toMatchObject({ code: "invalid" });
    }
    expect(await call(a, "team_task_events", { ...project, after: -1 }, true)).toMatchObject({ code: "invalid" });
    for (const args of [
      { ...create, owner: "bob" }, { ...create, title: undefined }, { ...create, action: "delete" },
      { ...claim, session: undefined }, { ...claim, ttlSeconds: 29 }, { ...claim, ttlSeconds: 3601 },
      { ...task, action: "renew", expectedRevision: 1 },
    ]) {
      expect(await call(a, "team_task_write", args, true)).toMatchObject({ code: "invalid" });
    }
    const first = await call(a, "team_task_write", create);
    expect(first).toMatchObject({ ...task, state: "todo", revision: 1, author: "alice" });
    expect(await call(b, "team_task_list", project)).toEqual({ items: [first], nextOffset: null });
    expect(await call(b, "team_task_events", project)).toMatchObject({
      items: [{ action: "create", cursor: 1, key: task.key }], nextCursor: 1, hasMore: false,
    });
  });

  it("两位编辑同时领取仅一人成功，交接后接收人须重新领取，私密租约只返回给领取者", async () => {
    const peers = await Promise.all([connect(alice), connect(bob)]);
    const names = ["alice", "bob"];
    service.grant("demo", "bob", "editor");
    await call(peers[0], "team_task_write", create);
    const replies = await Promise.all(peers.map((client, i) => client.callTool({
      name: "team_task_write", arguments: { ...claim, session: names[i] },
    })));
    expect(replies.filter(r => r.isError)).toHaveLength(1);
    const [winner, other] = replies[0].isError ? [1, 0] : [0, 1];
    const parseReply = (i: number) => JSON.parse((replies[i].content as { text: string }[])[0].text);
    const { lease, ...active } = parseReply(winner);
    expect(lease).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(active).toMatchObject({ state: "active", owner: names[winner], session: names[winner], revision: 2 });
    const rejected = parseReply(other);
    expect(rejected).toMatchObject({ code: "conflict" });
    const owner = peers[winner], recipient = peers[other];
    const listed = await call(recipient, "team_task_list", task);
    expect(listed.items).toEqual([active]);
    const renew = { ...task, action: "renew", expectedRevision: 2, lease, ttlSeconds: 3600 };
    const stolen = await call(recipient, "team_task_write", renew, true);
    expect(stolen).toMatchObject({ code: "conflict" });
    const renewed = await call(owner, "team_task_write", renew);
    const progress = await call(owner, "team_task_write", {
      ...task, action: "progress", expectedRevision: 3, lease, progress: "接口已发布",
    });
    const handoff = await call(owner, "team_task_write", {
      ...task, action: "handoff", expectedRevision: 4, lease, progress: "请联调", to: names[other],
    });
    expect(handoff).toMatchObject({ state: "handoff", to: names[other], revision: 5 });
    const pending = await call(recipient, "team_start", { ...project, feature: "other" });
    expect(pending.myTasks).toEqual({ items: [handoff], nextBefore: null });
    expect(await call(owner, "team_task_list", { ...project, mine: true })).toEqual({ items: [], nextBefore: null });
    const reclaim = { ...claim, expectedRevision: 5 };
    expect(await call(owner, "team_task_write", reclaim, true)).toMatchObject({ code: "conflict" });
    const { lease: newLease, ...next } = await call(recipient, "team_task_write", reclaim);
    expect(next).toMatchObject({ owner: names[other], state: "active", revision: 6 });
    expect(newLease).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newLease).not.toBe(lease);
    const release = { ...task, action: "release", expectedRevision: 6 };
    const stale = await call(recipient, "team_task_write", { ...release, lease }, true);
    expect(stale).toMatchObject({ code: "conflict" });
    const released = await call(recipient, "team_task_write", { ...release, lease: newLease });
    expect(released).toMatchObject({ state: "todo", revision: 7 });
    const events = await call(owner, "team_task_events", project);
    expect(events.items.map((item: { action: string }) => item.action)).toEqual([
      "create", "claim", "renew", "progress", "handoff", "claim", "release",
    ]);
    const changes = await call(recipient, "team_changes", project);
    expect(changes.items).toEqual(events.items.map((event: TeamTaskEvent) => {
      const { key, author, revision, createdAt, action, cursor, to, unblocked } = event;
      return { type: "task", key, author, revision, createdAt, action, taskCursor: cursor,
        cursor: changeCursor, ...(to && { to }), unblocked };
    }));
    expect(changes.items[4].cursor).toBe(pending.changeCursor);
    expect((await call(recipient, "team_start", project)).myTasks).toEqual({ items: [], nextBefore: null });
    expectPrivateLease(lease, active, rejected, listed, stolen, renewed, progress, handoff, next, stale, released, events);
    expectPrivateLease(newLease, next, stale, released, events);
  });

  it("完成依赖后解除阻塞，按项目游标续读事件，无重复或跨项目记录", async () => {
    const [a, b] = await Promise.all([connect(alice), connect(bob)]);
    service.grant("demo", "bob", "editor");
    await call(a, "team_task_write", create);
    await call(a, "team_task_write", { ...create, project: "private" });
    const child = { ...project, key: "ui" };
    const blocked = await call(b, "team_task_write", {
      ...create, ...child, title: "联调", dependsOn: [task.key],
    });
    expect(blocked).toMatchObject({ state: "blocked", blockedBy: [task.key] });
    expect(await call(b, "team_task_write", { ...claim, ...child }, true)).toMatchObject({ code: "conflict" });
    const { lease } = await call(a, "team_task_write", claim);
    const done = await call(a, "team_task_write", { ...task, action: "complete", expectedRevision: 2, lease });
    expect(done).toMatchObject({ state: "done", revision: 3 });
    const page = await call(b, "team_task_events", { ...project, limit: 3 });
    expect(page).toMatchObject({ nextCursor: 3, hasMore: true });
    const tail = await call(b, "team_task_events", { ...project, after: page.nextCursor });
    expect(tail).toMatchObject({
      items: [{ action: "complete", key: task.key, cursor: 4, unblocked: [child.key], author: "alice", revision: 3 }],
      nextCursor: 4, hasMore: false,
    });
    expectPrivateLease(lease, done, page, tail);
    expect(await call(b, "team_task_events", { ...project, after: tail.nextCursor })).toEqual({
      items: [], nextCursor: 4, hasMore: false,
    });
    const { items } = await call(b, "team_task_list", child);
    expect(items).toMatchObject([{ state: "todo", blockedBy: [], dependsOn: [task.key] }]);
    const mine = await call(b, "team_task_write", { ...claim, ...child, expectedRevision: items[0].revision });
    expect(mine).toMatchObject({ state: "active", owner: "bob" });
  });
});

const ping = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" });

function post(headers: OutgoingHttpHeaders = {}, body = ping) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(base + "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream", "Content-Type": "application/json",
        Authorization: "Bearer " + alice, ...headers,
      },
    }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

describe("团队 Streamable HTTP", () => {
  it("仅匿名开放健康探测，MCP 每次都验证 Bearer，不开启 SSE 或会话", async () => {
    expect(server.host).toBe("127.0.0.1");
    expect(await (await fetch(base + "/healthz")).json()).toEqual({ ok: true });
    const missing = await fetch(base + "/mcp", { method: "POST" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect(await post({ Authorization: "Bearer wrong" })).toBe(401);
    expect(await post({ Authorization: ["Bearer " + alice, "Bearer " + bob] })).toBe(401);
    const auth = { Authorization: "Bearer " + bob };
    expect((await fetch(base + "/mcp", { headers: auth })).status).toBe(405);
    expect((await fetch(base + "/mcp", { method: "DELETE", headers: auth })).status).toBe(405);
    expect(await post({ "MCP-Protocol-Version": LATEST_PROTOCOL_VERSION })).toBe(200);
    expect(await post({ "MCP-Protocol-Version": "unknown" })).toBe(400);
    expect(await post({}, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBe(202);
  });

  it("默认只允许回环，重复关闭监听不会关闭调用者管理的存储", async () => {
    await server.close();
    server = await startTeamServer(service, { port: 0 });
    base = "http://127.0.0.1:" + server.port;
    expect(await post({ Host: "twig.example.com" })).toBe(403);
    expect(await post()).toBe(200);
    await Promise.all([server.close(), server.close()]);
    expect(service.authenticate(alice)).toBe("alice");
  });

  it("严格配对 Host 和 Origin，仅接受环回与显式配置的反向代理源", async () => {
    const Host = "twig.example.com";
    const Origin = "https://" + Host;
    expect(await post({ Origin: base })).toBe(200);
    expect(await post({ Origin, Host })).toBe(200);
    expect(await post({ Host: "evil.example", "X-Forwarded-Host": Host })).toBe(403);
    expect(await post({ Host: Host + ":8080" })).toBe(403);
    expect(await post({ Host, Origin: base })).toBe(403);
    expect(await post({ Origin })).toBe(403);
    expect(await post({ Host, Origin: "http://" + Host })).toBe(403);
    expect(await post({ Origin: "null" })).toBe(403);
    expect((await fetch(base + "/healthz", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    for (const publicUrl of ["http://twig.example.com", Origin + "/mcp", "https://user@twig.example.com"]) {
      await expect(startTeamServer(service, { port: 0, publicUrl })).rejects.toThrow(/public-url/);
    }
  });

  it("限制媒体类型、单条消息及分块请求总大小，异常请求不影响后续访问", async () => {
    expect(await post({ Accept: "application/json" })).toBe(406);
    expect(await post({ "Content-Type": "text/plain" })).toBe(415);
    expect(await post({ "Content-Type": "application/json; charset=utf-8" })).toBe(200);
    expect(await post({}, "{")).toBe(400);
    expect(await post({}, "[" + ping + "]")).toBe(400);
    expect(await post({}, "x".repeat(128 * 1024 + 1))).toBe(413);
    expect(await post()).toBe(200);
  });
});

it("MCP 交付查询只接受项目与任务键，拒绝管理员写入字段", async () => {
  const client = await connect(alice);
  const project = "demo", key = "orders";
  service.taskWrite(alice, { project, key, title: key, action: "create", expectedRevision: 0 });
  expect(await call(client, "team_delivery", { project, key })).toMatchObject({ project, key, status: "in_progress" });
  await call(client, "team_delivery", { project, key, action: "confirm" }, true);
});

it("MCP 只能查本人权限，已有连接也立即遵守最新限制", async () => {
  const client = await connect(alice);
  const project = "demo";
  expect(await call(client, "team_permissions", { project })).toMatchObject({ member: "alice", revision: 0 });
  await call(client, "team_permissions", { project, member: "bob" }, true);
  service.hostPermissions({ project, member: "alice", action: "update", expectedRevision: 0, denied: ["records"] });
  expect(await call(client, "team_permissions", { project })).toMatchObject({ revision: 1, denied: ["records"] });
  expect(await call(client, "team_publish", update, true)).toMatchObject({ code: "forbidden" });
});
