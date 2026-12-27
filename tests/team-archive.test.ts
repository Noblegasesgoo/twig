import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamService } from "../src/services/teamService.js";
import { followSubscription } from "../src/services/teamSubscriptionFeed.js";
import { TeamRepositories } from "../src/storage/repositories.js";

const project = "shop", key = "feature/退款", title = "退款试算";
const feature = { project, key };
const create = { ...feature, title, expectedRevision: 0 };
const index = "team_archive_index", read = "team_archive_read", write = "team_archive_write";
let home: string, dir: string, service: TeamService, db: TeamRepositories;
let server: Awaited<ReturnType<typeof startTeamServer>>;
let alice: Client, bob: Client, reader: Client, readerToken: string;
const clients: Client[] = [];

async function connect(token: string) {
  const client = new Client({ name: "twig-archive-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + server.port + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  }));
  return client;
}

async function stop() {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await server?.close();
  db?.close();
  service?.close();
}

async function start() {
  service = new TeamService(dir);
  db = new TeamRepositories(join(dir, "team.db"));
  server = await startTeamServer(service, { port: 0 });
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "twig-team-archive-"));
  dir = join(home, "team");
  vi.stubEnv("HOME", home);
  vi.stubEnv("TWIG_HOME", join(home, ".twig"));
  vi.stubEnv("TWIG_TEAM_HOME", dir);
  await start();
  const a = service.addMember("alice"), b = service.addMember("bob");
  readerToken = service.addMember("reader");
  service.addProject(project, "商城");
  service.addProject("other", "其他");
  service.grant("other", "alice", "editor");
  for (const member of ["alice", "bob", "reader"]) service.grant(project, member, member === "reader" ? "reader" : "editor");
  [alice, bob, reader] = await Promise.all([connect(a), connect(b), connect(readerToken)]);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  try {
    await stop();
    // 远程团队档案只能落在服务端目录，不初始化用户的本地 twig 库或档案。
    expect(readdirSync(home)).toEqual(["team"]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

async function request(client: Client, name: string, args: Record<string, unknown>) {
  const reply = await client.callTool({ name, arguments: args });
  expect(reply.content).toEqual([{ type: "text", text: expect.any(String) }]);
  return { error: !!reply.isError, data: JSON.parse((reply.content as { text: string }[])[0].text) };
}

async function call(client: Client, name: string, args: Record<string, unknown>, code?: string) {
  const { error, data } = await request(client, name, args);
  expect(error, name + ": " + (data.code ?? "ok")).toBe(!!code);
  if (code) expect(data).toMatchObject({ code });
  return data;
}

function files(folder: "records" | "audit") {
  return readdirSync(join(dir, folder)).map(name => JSON.parse(readFileSync(join(dir, folder, name), "utf8")));
}

it("两名编辑跨会话接续六件套，读者重连后仍可按修订号回看，文件与库及审计一致", async () => {
  expect(await call(reader, index, { project })).toEqual({ project, spec: null, items: [], nextOffset: null });
  await call(reader, read, feature, "not_found");
  const first = await call(alice, write, create);
  expect(first).toEqual({ ...feature, title, revision: 1, status: "待澄清", author: "alice", createdAt: expect.any(String),
    documents: {
      requirements: expect.stringContaining(title + " 需求与方案"), contract: expect.stringContaining(key),
      progress: expect.stringContaining("- 当前状态：待澄清"), decisions: expect.stringContaining("# 决策记录"),
      sessions: expect.stringContaining("# 会话记录"), checklist: expect.stringContaining(title + " 验收清单"),
    } });
  expect(JSON.stringify(first)).not.toContain("{{feature_");
  const before = await call(bob, "team_start", { project });
  expect(before.archives).toEqual({ items: [{ key, title, status: "待澄清", author: "alice", revision: 1,
    createdAt: first.createdAt }], nextOffset: null });
  const previous = await call(bob, read, { project, key: before.archives.items[0].key });
  expect(previous).toEqual(first);
  const sessions = previous.documents.sessions + "\n## 联调\n\n下次核对金额。\n";
  const second = await call(bob, write, { ...feature, expectedRevision: previous.revision,
    status: "开发中", documents: { sessions } });
  expect(second).toEqual({ ...first, revision: 2, author: "bob", status: "开发中", createdAt: expect.any(String),
    documents: { ...first.documents, sessions, progress: first.documents.progress.replace("待澄清", "开发中") } });
  await stop();
  await start();
  reader = await connect(readerToken);
  const audit = db.audit({}, 100);
  expect(await call(reader, read, feature)).toEqual(second);
  expect(await call(reader, read, { ...feature, revision: 1 })).toEqual(first);
  await call(reader, read, { ...feature, revision: 3 }, "not_found");
  const changes = await call(reader, "team_changes", { project, after: before.changeCursor });
  expect(changes.items).toEqual([{ type: "record", kind: "archive", key, revision: 2, author: "bob",
    createdAt: second.createdAt, cursor: expect.any(String) }]);
  expect((await call(reader, "team_start", { project })).changeCursor).toBe(changes.nextCursor);
  expect(await call(reader, "team_context", { project })).toEqual({ items: [], nextOffset: null });
  const records = files("records").sort((a, b) => a.revision - b.revision);
  expect(records).toHaveLength(2);
  for (const [i, { content, kind, ...metadata }] of records.entries()) {
    expect(kind).toBe("archive");
    expect(db.archiveRecord(project, key, i + 1)).toEqual(records[i]);
    expect({ ...metadata, ...JSON.parse(content) }).toEqual([first, second][i]);
  }
  expect(audit.filter(item => item.action === "record.publish")).toMatchObject([
    { project, target: key, actor: "bob", revision: 2 }, { project, target: key, actor: "alice", revision: 1 },
  ]);
  expect(db.audit({}, 100)).toEqual(audit);
  expect(files("audit").sort((a, b) => b.id - a.id)).toEqual(audit);
});

it("同步页首状态时保留历史和代码示例，拒绝同步前的凭证", async () => {
  const example = "~~~md\r\n- 当前状态：开发中\r\n~~~\r\n## 历史\r\n- 当前状态：已完成";
  const first = await call(alice, write, { ...create, documents: { progress: example } });
  expect(first.documents.progress).toBe(example);
  const update = { ...feature, expectedRevision: 1, status: "验证中" };
  await call(bob, write, { ...update, documents: { progress: "- 当前状态：token=fake" } }, "invalid");
  const progress = "# 进度\r\n\r\n* 当前状态: 待确认\r\n" + example;
  const second = await call(bob, write, { ...update, documents: { progress } });
  expect(second.documents.progress).toBe(progress.replace("待确认", "验证中"));
  expect((await call(reader, read, feature)).documents.progress).toBe(second.documents.progress);
});

it("可直接提交完整六件套，局部更新只替换指定文档，保留其他原文与状态", async () => {
  const documents = {
    requirements: "# 需求\n\n支持退款 🌱\n", contract: "# 契约\n\n仅改结算页。\n",
    progress: "# 当前进度\n\n- 当前状态：开发中\n\n下一步验证舍入。\n",
    decisions: "# 决策\n\n按分计算。\n", checklist: "- [ ] 核对金额\n", sessions: "## 首轮\n\n已确认范围。\n",
  };
  const first = await call(alice, write, { ...create, status: "开发中", documents });
  expect(first.documents).toEqual(documents);
  await call(bob, write, { ...feature, expectedRevision: 1 }, "invalid");
  const contract = "# 契约\n\n只读金额。\n";
  await call(bob, write, { ...feature, expectedRevision: 1, documents: { contract } });
  expect(await call(reader, read, feature)).toEqual({ ...first, revision: 2, author: "bob",
    createdAt: expect.any(String), documents: { ...documents, contract } });
});

it("索引按功能最新版本分页，隔离不同项目的同名功能，已连接客户端实时遵守权限变更", async () => {
  await call(alice, write, { ...create, project: "other", title: "不可见" });
  await call(alice, write, create);
  const subscription = { project, name: "refund" };
  await call(reader, "team_subscription_write", { ...subscription, action: "set", expectedRevision: 0,
    types: ["record"], feature: key });
  await call(bob, write, { ...create, key: "order" });
  const current = await call(alice, write, { ...feature, expectedRevision: 1, title: "仅改标题" });
  expect(current.documents.progress).toContain("# 仅改标题 当前进度");
  const events = await call(reader, "team_subscription_events", subscription);
  expect(events.items).toEqual([{ type: "record", kind: "archive", key, revision: 2, author: "alice",
    cursor: expect.any(String), createdAt: current.createdAt }]);
  const controller = new AbortController();
  const emit = vi.fn();
  await followSubscription(async (name, args) => {
    const result = await call(reader, name, { project, ...args });
    if (name === "team_subscription_write") controller.abort();
    return result;
  }, subscription.name, 10, emit, controller.signal);
  expect(emit).toHaveBeenCalledWith(events);
  expect(await call(reader, "team_subscription_events", subscription)).toMatchObject({ after: events.nextCursor, items: [] });
  const page = await call(reader, index, { project, limit: 1 });
  const snapshot = await call(reader, "team_start", { project, feature: key });
  expect(snapshot.archives).toEqual({ items: page.items, nextOffset: null });
  expect(page).toEqual({ project, spec: null, items: [{ key, title: current.title, author: "alice", revision: 2,
    status: "待澄清", createdAt: current.createdAt }], nextOffset: 1 });
  expect(await call(reader, index, { project, offset: page.nextOffset, limit: 1 })).toMatchObject({
    items: [{ key: "order", revision: 1 }], nextOffset: null,
  });
  await call(reader, write, create, "forbidden");
  await call(bob, index, { project: "other" }, "forbidden");
  await call(bob, read, { ...feature, project: "other", revision: 1 }, "forbidden");
  await call(bob, write, { ...create, project: "other" }, "forbidden");
  service.hostPermissions({ action: "update", project, member: "bob", expectedRevision: 0, denied: ["records"] });
  await call(bob, write, { ...create, expectedRevision: 2 }, "forbidden");
  expect(await call(bob, read, feature)).toEqual(current);
  service.ungrant(project, "bob");
  await call(bob, index, { project }, "forbidden");
  await call(bob, read, feature, "forbidden");
});

it("两位编辑并发修改同一版本仅一人成功，冲突与发布中断均不追加文件、记录或审计", async () => {
  await call(alice, write, create);
  const update = { ...feature, expectedRevision: 1 };
  const results = await Promise.all([alice, bob].map((client, i) =>
    request(client, write, { ...update, documents: { decisions: "# 方案 " + i } })));
  const winner = results[0].error ? 1 : 0;
  expect(results[winner]).toMatchObject({ error: false, data: { revision: 2, author: ["alice", "bob"][winner],
    documents: { decisions: "# 方案 " + winner } } });
  expect(results[1 - winner]).toMatchObject({ error: true, data: { code: "conflict" } });
  await call(alice, write, create, "conflict");
  const audit = db.audit({}, 100);
  expect(audit.filter(item => item.action === "record.publish")).toHaveLength(2);
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("interrupted");
  });
  await call(bob, write, { ...create, expectedRevision: 2, title: "中断" }, "internal");
  expect(await call(reader, read, feature)).toEqual(results[winner].data);
  expect(files("records")).toHaveLength(2);
  expect(db.revision(project, "archive", key)).toBe(2);
  expect(db.audit({}, 100)).toEqual(audit);
  expect(files("audit").sort((a, b) => b.id - a.id)).toEqual(audit);
  expect((await call(reader, "team_changes", { project })).items).toHaveLength(2);
});

it("同名任务须由当前领取人凭有效租约写入，交接需重新领取，租约不进入档案", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await call(alice, "team_task_write", { ...create, action: "create" });
  await call(alice, write, create, "conflict");
  const held = await call(alice, "team_task_write", { ...feature, action: "claim", session: "first", expectedRevision: 1 });
  const authorized = { ...create, lease: held.lease };
  await call(alice, write, create, "conflict");
  await call(bob, write, authorized, "conflict");
  await call(alice, write, { ...authorized, documents: { sessions: "私密 " + held.lease } }, "invalid");
  const first = await call(alice, write, authorized);
  await call(alice, "team_task_write", { ...feature, action: "handoff", expectedRevision: held.revision,
    lease: held.lease, to: "bob", progress: "请核对金额" });
  const update = { ...feature, expectedRevision: first.revision, documents: { checklist: "- [x] 核对金额" } };
  await call(alice, write, { ...update, lease: held.lease }, "conflict");
  const next = await call(bob, "team_task_write", { ...feature, action: "claim", session: "second", expectedRevision: 3 });
  await call(bob, write, { ...update, lease: held.lease }, "conflict");
  const second = await call(bob, write, { ...update, lease: next.lease });
  expect(second).toMatchObject({ author: "bob", revision: 2, documents: { ...first.documents, ...update.documents } });
  vi.setSystemTime(Date.parse(next.expiresAt));
  await call(bob, write, { ...update, expectedRevision: 2, lease: next.lease }, "conflict");
  service.hostPermissions({ action: "update", project, member: "bob", expectedRevision: 0, denied: ["tasks"] });
  await call(bob, write, { ...update, expectedRevision: 2, lease: next.lease }, "forbidden");
  expect(await call(reader, read, feature)).toEqual(second);
  const shared = JSON.stringify([first, second, files("records"), files("audit"), await call(reader, index, { project })]);
  for (const lease of [held.lease, next.lease]) expect(shared).not.toContain(lease);
});

it("索引只引用已生效的 workflow 规范，档案不能绕过规范审核或通用发布校验", async () => {
  const workflow = { project, key: "workflow", expectedRevision: 0, content: "核对契约" };
  const spec = await call(alice, "team_publish", { ...workflow, kind: "spec" });
  await call(alice, "team_publish", { ...workflow, key: "other", kind: "spec", content: "其他规范" });
  const admin = service.adminRotate();
  service.adminLibrary(admin, { project, action: "policy", repositories: ["app"], requireScope: false,
    requireReview: true, standard: "先验证", overrides: [], expectedRevision: 0 });
  const draft = { ...workflow, expectedRevision: 1, content: "新增审核规则" };
  await call(alice, "team_publish", { ...draft, kind: "spec" }, "review_required");
  await call(alice, "team_publish", { ...workflow, kind: "archive" }, "invalid");
  await call(alice, write, { ...create, spec: draft.content }, "invalid");
  const proposal = await call(alice, "team_propose", draft);
  await call(alice, write, { ...create, key: workflow.key });
  const pending = await call(reader, index, { project });
  expect(pending.spec).toEqual(spec);
  expect(JSON.stringify(pending)).not.toContain(draft.content);
  service.adminLibrary(admin, { project, action: "review", key: proposal.key, policyRevision: 1,
    expectedRevision: 1, approve: true });
  expect((await call(reader, index, { project })).spec).toMatchObject({
    project, key: "workflow", kind: "spec", content: draft.content, author: "alice", revision: 2,
  });
});

it("拒绝无效分页和版本、未知字段、空文档、凭证和本机路径参数，不留写入痕迹", async () => {
  const audit = db.audit({}, 100);
  for (const extra of [{ offset: -1 }, { limit: 0 }, { limit: 21 }, { root: home }]) {
    await call(reader, index, { project, ...extra }, "invalid");
  }
  for (const extra of [{ key: " " }, { revision: 0 }, { revision: 1.5 }, { path: dir }]) {
    await call(reader, read, { ...feature, ...extra }, "invalid");
  }
  for (const extra of [
    { expectedRevision: undefined }, { expectedRevision: -1 }, { title: undefined }, { title: " " },
    { status: "未知" }, { author: "bob" }, { root: home }, { documents: {} }, { documents: { spec: "绕过" } },
    { documents: { decisions: " " } }, { documents: { sessions: "记录\0" } }, { documents: { contract: 1 } },
    { title: "跨行\n标题" }, { lease: "unrelated" }, { documents: { requirements: "token=fake" } },
    { documents: { requirements: "a".repeat(32769) } },
  ]) await call(alice, write, { ...create, ...extra }, "invalid");
  expect(db.revision(project, "archive", key)).toBe(0);
  expect(db.audit({}, 100)).toEqual(audit);
  expect((await call(reader, "team_changes", { project })).items).toEqual([]);
});

it("进度同步保留缩进代码、正文中的同名列表项和历史小节", async () => {
  const examples = [
    "# 进度\n\n    - 当前状态：开发中\n",
    "# 进度\n\n  ## 历史\n- 当前状态：已完成\n",
    "# 进度\n\n当时记录如下：\n- 当前状态：排队中\n",
  ];
  for (const [i, progress] of examples.entries()) {
    const target = { project, key: "example-" + i };
    const first = await call(alice, write, { ...create, ...target, documents: { progress } });
    expect(first.documents.progress).toBe(progress);
    await call(bob, write, { ...target, expectedRevision: 1, status: "验证中" });
    expect((await call(reader, read, target)).documents.progress).toBe(progress);
    expect(JSON.parse(db.archiveRecord(project, target.key)!.content).documents.progress).toBe(progress);
    expect(files("records").filter(r => r.key === target.key).map(r => JSON.parse(r.content).documents.progress))
      .toEqual([progress, progress]);
  }
});

it("更名不改没有功能名占位符的会话和决策文档自定义标题", async () => {
  const documents = { sessions: "# " + title + " 会话记录\n议程", decisions: "# " + title + " 决策记录\n旧决策" };
  await call(alice, write, { ...create, documents });
  const current = await call(bob, write, { ...feature, expectedRevision: 1, title: "新标题" });
  expect(current.documents).toMatchObject({ ...documents, progress: expect.stringContaining("# 新标题 当前进度") });
  expect(JSON.parse(db.archiveRecord(project, key)!.content).documents).toEqual(current.documents);
  expect(JSON.parse(files("records").find(r => r.revision === 2).content).documents).toEqual(current.documents);
});
