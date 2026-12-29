import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TeamArchive } from "../src/domain/types.js";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

const project = "shop", key = "feature/退款", feature = { project, key };
const create = { ...feature, title: "退款试算", expectedRevision: 0 };
const context = "team_feature_context", history = "team_archive_history", patch = "team_archive_patch";
const write = "team_archive_write", task = "team_task_write";
const append = { op: "append", document: "sessions", text: "核对金额。" };
const update = { ...feature, expectedRevision: 1, operations: [append] };
let home: string, dir: string, service: TeamService, db: TeamRepositories;
let server: Awaited<ReturnType<typeof startTeamServer>>;
let alice: Client, bob: Client, reader: Client, readerToken: string;
const clients: Client[] = [];

async function connect(token: string) {
  const client = new Client({ name: "twig-feature-context-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + server.port + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  }));
  return client;
}

async function start() {
  service = new TeamService(dir);
  db = new TeamRepositories(join(dir, "team.db"));
  server = await startTeamServer(service, { port: 0 });
}

async function stop() {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await server?.close();
  db?.close();
  service?.close();
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "twig-team-feature-"));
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
  return readdirSync(join(dir, folder)).sort().map(name => JSON.parse(readFileSync(join(dir, folder, name), "utf8")));
}

function stored() {
  return { records: files("records"), audit: files("audit"), events: db.audit({}, 100),
    revision: db.revision(project, "archive", key), cursor: db.changeCursor(project) };
}

function summary({ project, documents, ...entry }: TeamArchive, changed: string[]) {
  return { ...entry, changed: [...changed].sort() };
}

it("appends for credential-shaped member IDs without relaxing body validation", async () => {
  await call(alice, write, create);
  let expectedRevision = 1;
  for (const id of ["a".repeat(43), "sk-" + "a".repeat(16), "bearer"]) {
    const token = service.addMember(id);
    service.grant(project, id, "editor");
    const member = await connect(token);
    for (const text of [token, "b".repeat(43), "sk-" + "x".repeat(16)]) {
      await call(member, patch, { ...update, expectedRevision, operations: [{ ...append, text }] }, "invalid");
    }
    const result = await call(member, patch, { ...update, expectedRevision });
    expect(result.author).toBe(id);
    expect(result.documents.sessions.replaceAll("·", "")).toContain("[" + id + "]");
    expectedRevision++;
  }
  await call(alice, patch, { ...update, expectedRevision });
});

it("keeps Unicode separators inside headings and fields from creating false status lines", async () => {
  const progress = "# 进度\u2028- 当前状态：示例\r\n- 说明：示例\u2029- 当前状态：保留\r\n- 当前状态：待澄清";
  await call(alice, write, { ...create, documents: { progress } });
  const changed = await call(alice, patch, { ...update, status: "开发中" });
  expect(changed.documents.progress).toBe(progress.replace("待澄清", "开发中"));
});

async function page(args: Record<string, unknown> = {}) {
  const result = await call(reader, history, { ...feature, ...args });
  for (const item of result.items) item.changed.sort();
  return result;
}

it("单次读取指定功能的生效规范、策略、最新进度和交接，记忆仅含两类有效首页", async () => {
  const empty = { items: [], nextOffset: null };
  expect(await call(reader, context, feature)).toEqual({
    ...feature, member: "reader", role: "reader", asOf: expect.any(String), changeCursor: null,
    permissions: await call(reader, "team_permissions", { project }),
    policy: (await call(reader, "team_knowledge", { project })).policy,
    spec: null, archive: null, run: null, task: null, progress: null, handoff: null, memories: empty, featureMemories: empty,
    write: { mode: "read_only", expectedRevision: 0 },
  });
  expect(await page()).toEqual({ items: [], nextBefore: null });
  expect((await call(alice, context, feature)).write).toEqual({ mode: "create", expectedRevision: 0 });
  const archive = await call(alice, write, create);
  const publish = async (kind: string, name: string) => {
    const input = { project, kind, key: name, expectedRevision: 0 };
    await call(alice, "team_publish", { ...input, content: "已替代" });
    const latest = await call(bob, "team_publish", { ...input, expectedRevision: 1, content: "最新 " + kind });
    await call(alice, "team_publish", { ...input, key: "unrelated", content: "不可见" });
    return latest;
  };
  const spec = await publish("spec", "workflow"), progress = await publish("progress", key), handoff = await publish("handoff", key);
  service.adminLibrary(service.adminRotate(), { project, action: "policy", repositories: ["app"], requireScope: true,
    requireReview: true, standard: "先验证", overrides: [], expectedRevision: 0 });
  await call(alice, "team_propose", { project, key: "workflow", content: "不可见草案", expectedRevision: 2 });
  const memory = { project, source: "guide", expectedRevision: 0, key: "money", content: "不可见" };
  const save = (args: Record<string, unknown>) => call(alice, "team_memory_write", { ...memory, ...args });
  for (let i = 0; i < 6; i++) {
    await save({ scope: "project", key: "project-" + i, content: "项目 " + i });
    await save({ scope: "feature", feature: key, key: "feature-" + i, content: "功能 " + i });
  }
  await save({ scope: "personal" });
  await save({ scope: "feature", feature: "unrelated" });
  await save({ scope: "feature", feature: key, expiresAt: "2000-01-01T00:00:00Z" });
  await save({ scope: "project" });
  await call(alice, "team_memory_write", { project, key: memory.key, scope: "project", expectedRevision: 1,
    invalidate: true, reason: "作废" });
  const before = stored();
  for (const client of [alice, reader]) {
    const start = await call(client, "team_start", { project, feature: key });
    const snapshot = await call(client, context, feature);
    expect(snapshot).toEqual({ ...feature, member: start.member, role: start.role, asOf: expect.any(String),
      permissions: await call(client, "team_permissions", { project }), policy: start.knowledge.policy,
      spec, archive, run: null, task: null, progress, handoff, memories: start.memories, featureMemories: start.featureMemories,
      changeCursor: start.changeCursor, write: { mode: client === alice ? "update" : "read_only", expectedRevision: 1 } });
    for (const group of [snapshot.memories, snapshot.featureMemories]) {
      expect(group.items).toHaveLength(5);
      expect(group.nextOffset).toBe(5);
    }
    expect(JSON.stringify(snapshot)).not.toContain("不可见");
  }
  expect(stored()).toEqual(before);
});

it("同名功能按项目隔离，已连接的成员降权、收紧发布能力或撤权后立即生效", async () => {
  const first = await call(alice, write, create);
  await call(alice, write, { ...create, project: "other", title: "不可见" });
  await call(alice, task, { ...create, project: "other", action: "create" });
  const denied = async (target: string) => {
    await call(bob, context, { project: target, key }, "forbidden");
    await call(bob, history, { project: target, key }, "forbidden");
    await call(bob, patch, { ...update, project: target }, "forbidden");
  };
  await denied("other");
  await call(reader, patch, update, "forbidden");
  expect(await call(bob, context, feature)).toMatchObject({ archive: first, task: null, write: { mode: "update" } });
  service.grant(project, "bob", "reader");
  expect(await call(bob, context, feature)).toMatchObject({ role: "reader", write: { mode: "read_only" } });
  await call(bob, patch, update, "forbidden");
  service.grant(project, "bob", "editor");
  service.hostPermissions({ action: "update", project, member: "bob", expectedRevision: 0, denied: ["records"] });
  expect(await call(bob, context, feature)).toMatchObject({ role: "editor", permissions: { denied: ["records"] },
    write: { mode: "read_only", expectedRevision: 1 } });
  await call(bob, patch, update, "forbidden");
  expect((await call(bob, history, feature)).items).toMatchObject([{ title: create.title, revision: 1 }]);
  service.ungrant(project, "bob");
  await denied(project);
  expect(db.revision(project, "archive", key)).toBe(1);
  expect(files("records").filter(row => row.kind === "archive")).toHaveLength(2);
});

it("写入提示跟随任务领取、交接、过期、依赖解除和完成，真实写入仍需当前持有人的租约", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const child = { project, key: "dependent" };
  await call(alice, task, { ...create, action: "create" });
  await call(alice, task, { ...create, ...child, action: "create", dependsOn: [key] });
  expect(await call(bob, context, child)).toMatchObject({ task: { blockedBy: [key] }, write: { mode: "blocked" } });
  expect((await call(alice, context, feature)).write).toEqual({ mode: "claim_required", expectedRevision: 0 });
  const claim = { ...feature, action: "claim", session: "first", expectedRevision: 1 };
  const { lease, ...held } = await call(alice, task, claim);
  const first = await call(alice, write, { ...create, lease });
  const mine = await call(alice, context, feature);
  expect(mine.task).toEqual(held);
  expect(mine.write).toEqual({ mode: "lease_required", expectedRevision: first.revision });
  expect((await call(bob, context, feature)).write).toEqual({ mode: "blocked", expectedRevision: 1 });
  expect((await call(reader, context, feature)).write.mode).toBe("read_only");
  await call(alice, patch, update, "conflict");
  await call(bob, patch, { ...update, lease }, "conflict");
  await call(alice, patch, { ...update, lease, operations: [{ ...append, text: "敏感 " + lease }] }, "invalid");
  await call(alice, task, { ...feature, action: "handoff", expectedRevision: held.revision, lease, to: "bob", progress: "待核对" });
  expect((await call(alice, context, feature)).write.mode).toBe("blocked");
  expect(await call(bob, context, feature)).toMatchObject({ task: { to: "bob" }, write: { mode: "claim_required" } });
  await call(alice, patch, { ...update, lease }, "conflict");
  const next = await call(bob, task, { ...claim, session: "second", expectedRevision: 3 });
  await call(bob, patch, { ...update, lease }, "conflict");
  const second = await call(bob, patch, { ...update, lease: next.lease });
  expect(second).toMatchObject({ revision: 2, author: "bob" });
  vi.setSystemTime(Date.parse(next.expiresAt));
  const expired = await call(bob, context, feature);
  expect(expired.task).toMatchObject({ state: "todo", revision: 4 });
  expect(expired.task).not.toHaveProperty("owner");
  expect(expired.write).toEqual({ mode: "claim_required", expectedRevision: 2 });
  const retry = { ...update, expectedRevision: 2, lease: next.lease };
  await call(bob, patch, retry, "conflict");
  service.hostPermissions({ action: "update", project, member: "bob", expectedRevision: 0, denied: ["tasks"] });
  expect((await call(bob, context, feature)).write.mode).toBe("read_only");
  await call(bob, patch, retry, "forbidden");
  const last = await call(alice, task, { ...claim, expectedRevision: 4 });
  await call(alice, task, { ...feature, action: "complete", lease: last.lease, expectedRevision: 5 });
  expect((await call(alice, context, child)).write.mode).toBe("claim_required");
  expect(await call(alice, context, feature)).toMatchObject({ task: { state: "done" }, write: { mode: "blocked" } });
  await call(alice, patch, { ...retry, lease: last.lease }, "conflict");
  const shared = JSON.stringify([mine, expired, await call(reader, context, feature), await page(), stored()]);
  for (const secret of [lease, next.lease, last.lease]) expect(shared).not.toContain(secret);
  expect(db.revision(project, "archive", key)).toBe(2);
  expect(files("records").filter(row => row.kind === "archive")).toHaveLength(2);
});

it("按顺序续写六件套只新增一次修订，历史翻页期间有新写入也不重不漏，重启后文件、库和变更游标一致", async () => {
  const checklist = [
    "~~~~md", "- [ ] 金额", "~~~", "- [ ] 金额", "~~~~", "```", "- [ ] 金额", "```",
    "    - [ ] 金额", "- [ ] 金额校验", "## 财务", "  * [ ] 金额  ", "+ [X] 税率", "",
  ].join("\r\n");
  const documents = { requirements: "先核对总额", contract: "按元", checklist, sessions: "旧记录\r\n", decisions: "旧决策",
    progress: "# 进度\n\n- 当前状态：待澄清\n\n开始试算" };
  const first = await call(alice, write, { ...create, documents });
  const before = await call(bob, context, feature);
  const second = await call(bob, patch, { ...feature, expectedRevision: before.write.expectedRevision, status: "开发中",
    operations: [
      { op: "replace", document: "requirements", before: "总额", after: "净额" },
      { op: "replace", document: "requirements", before: "净额", after: "$& 100" },
      { op: "replace", document: "contract", before: "元", after: "分" },
      { op: "replace", document: "progress", before: "开始", after: "完成" },
      { op: "replace", document: "checklist", before: "金额校验", after: "金额校验通过" },
      { op: "check", label: "金额", checked: true }, { op: "check", label: "税率", checked: false },
      append, { ...append, document: "decisions", text: "按分计价。" },
    ] });
  expect(second).toEqual({ ...first, author: "bob", revision: 2, status: "开发中", createdAt: expect.any(String),
    documents: {
      requirements: "先核对$& 100", contract: "按分", progress: documents.progress.replace("待澄清", "开发中").replace("开始", "完成"),
      checklist: checklist.replace("金额校验", "金额校验通过").replace("* [ ]", "* [x]").replace("[X]", "[ ]"),
      sessions: expect.stringContaining(documents.sessions), decisions: expect.stringContaining(documents.decisions),
    } });
  for (const [name, text] of [["sessions", append.text], ["decisions", "按分计价。"]]) {
    const body = second.documents[name];
    expect(body).toContain(second.createdAt);
    expect(body).toContain("bob");
    expect(body.trimEnd().endsWith(text)).toBe(true);
  }
  const changes = await call(reader, "team_changes", { project, after: before.changeCursor });
  expect(changes.items).toMatchObject([{ type: "record", kind: "archive", key, revision: 2, author: "bob" }]);
  expect((await call(reader, context, feature)).changeCursor).toBe(changes.nextCursor);
  const changed = ["status", ...Object.keys(documents)];
  const head = await page({ limit: 1 });
  expect(head).toEqual({ items: [summary(second, changed)], nextBefore: 2 });
  const third = await call(alice, write, { ...feature, expectedRevision: 2, title: "改名" });
  expect(await page({ limit: 1, before: head.nextBefore })).toEqual({
    items: [summary(first, ["title", ...changed])], nextBefore: null,
  });
  expect(await page({ before: 1 })).toEqual({ items: [], nextBefore: null });
  await stop();
  await start();
  reader = await connect(readerToken);
  const after = await call(reader, context, feature);
  expect(after.archive).toEqual(third);
  expect(await call(reader, "team_changes", { project, after: changes.nextCursor })).toMatchObject({
    items: [{ kind: "archive", key, revision: 3 }], nextCursor: after.changeCursor, hasMore: false,
  });
  expect(await page({ limit: 20 })).toEqual({ items: [
    summary(third, ["title"]), summary(second, changed), summary(first, ["title", ...changed]),
  ], nextBefore: null });
  const records = files("records").sort((a, b) => a.revision - b.revision);
  expect(records).toHaveLength(3);
  for (const [i, archive] of [first, second, third].entries()) {
    expect(await call(reader, "team_archive_read", { ...feature, revision: i + 1 })).toEqual(archive);
    expect(db.archiveRecord(project, key, i + 1)).toEqual(records[i]);
    const { content, kind, ...meta } = records[i];
    expect(kind).toBe("archive");
    expect({ ...meta, ...JSON.parse(content) }).toEqual(archive);
  }
  const audit = db.audit({}, 100);
  expect(audit.filter(row => row.action === "record.publish")).toMatchObject([
    { actor: "alice", revision: 3 }, { actor: "bob", revision: 2 }, { actor: "alice", revision: 1 },
  ]);
  expect(files("audit").sort((a, b) => b.id - a.id)).toEqual(audit);
});

it("缺失或重复原文、清单歧义、空改动、凭证和越界参数均整批回滚", async () => {
  const first = await call(alice, write, { ...create, documents: {
    requirements: "aaa", contract: "旧约定", checklist: "- [ ] 核对\n- [x] 核对\n- [ ] 金额校验\n~~~\n- [ ] 金额\n~~~",
  } });
  const before = stored();
  await call(bob, patch, { ...update, key: "missing" }, "conflict");
  for (const extra of [{ key: " " }, { root: home }, { revision: 1 }, { member: "alice" }]) {
    await call(reader, context, { ...feature, ...extra }, "invalid");
  }
  for (const extra of [{ before: 0 }, { before: 1.2 }, { limit: 0 }, { limit: 21 }, { offset: 1 }]) {
    await call(reader, history, { ...feature, ...extra }, "invalid");
  }
  const replace = { op: "replace", document: "contract", before: "旧约定", after: "新约定" };
  const check = { op: "check", label: "金额校验", checked: true };
  for (const conflict of [
    { ...replace, before: "未知" }, { ...replace, document: "requirements", before: "aa" },
    { ...check, label: "金额" }, { ...check, label: "核对" },
  ]) await call(bob, patch, { ...update, status: "开发中", operations: [append, conflict] }, "conflict");
  await call(bob, patch, { ...update, status: "验证中",
    operations: [append, { ...replace, document: "progress", before: "待澄清", after: "开发中" }] }, "invalid");
  for (const operations of [
    [], Array(21).fill(append), [{ ...append, text: " " }], [{ ...append, document: "progress" }],
    [{ ...replace, document: "decisions" }], [{ ...replace, document: "sessions" }],
    [{ ...append, author: "alice" }], [{ ...append, text: "token=fake" }], [{ ...append, text: "长".repeat(32768) }],
    [{ ...check, checked: "true" }], [{ ...check, checked: false }], [check, { ...check, checked: false }],
    [{ ...replace, before: "" }], [{ ...replace, after: "旧约定" }], [{ ...replace, after: "" }],
    [replace, { ...replace, before: "新约定", after: "旧约定" }],
    [{ ...replace, document: "progress", before: "待澄清", after: "开发中" }],
    [append, { ...replace, document: "progress", before: "待澄清", after: "开发中" }],
  ]) await call(bob, patch, { ...update, operations }, "invalid");
  for (const extra of [{ expectedRevision: 0 }, { expectedRevision: undefined }, { operations: undefined },
    { lease: "unrelated" }, { root: home }, { title: "改名" }, { status: "未知" }]) {
    await call(bob, patch, { ...update, ...extra }, "invalid");
  }
  expect((await call(reader, context, feature)).archive).toEqual(first);
  expect(stored()).toEqual(before);
});

it("并发续写只允许一方成功，过期重试或文件发布中断不留新版本、文件、审计或变更事件", async () => {
  await call(alice, write, create);
  const replies = await Promise.all([alice, bob].map(client => request(client, patch, update)));
  const winner = replies[0].error ? 1 : 0;
  expect(replies[winner]).toMatchObject({ error: false, data: { revision: 2, author: ["alice", "bob"][winner] } });
  expect(replies[1 - winner]).toMatchObject({ error: true, data: { code: "conflict" } });
  const before = stored();
  expect(before.records).toHaveLength(2);
  expect(before.events.filter(row => row.action === "record.publish")).toHaveLength(2);
  await call(bob, patch, update, "conflict");
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("interrupted");
  });
  await call(alice, patch, { ...update, expectedRevision: 2 }, "internal");
  expect((await call(reader, context, feature)).archive).toEqual(replies[winner].data);
  expect((await page()).items).toHaveLength(2);
  expect(stored()).toEqual(before);
});

it("过期版本须重新核对原文，合并后可一次提交 20 项并准确列出状态同步的文档", async () => {
  await call(alice, write, { ...create, documents: { requirements: "原方案" } });
  const edit = { op: "replace", document: "requirements", before: "原方案", after: "新方案" };
  const stale = { ...update, operations: [edit] };
  await call(alice, write, { ...feature, expectedRevision: 1, documents: { requirements: "新约束" } });
  await call(bob, patch, stale, "conflict");
  const current = await call(bob, context, feature);
  await call(bob, patch, { ...stale, expectedRevision: current.write.expectedRevision }, "conflict");
  const notes = Array.from({ length: 19 }, (_, i) => "第 " + i + " 项");
  const operations = [{ ...edit, before: current.archive.documents.requirements, after: "新约束与新方案" },
    ...notes.map(text => ({ ...append, text }))];
  const merged = await call(bob, patch, { ...feature, expectedRevision: current.write.expectedRevision,
    status: "验证中", operations });
  expect(merged.documents.requirements).toBe("新约束与新方案");
  expect(merged.documents.sessions.match(/第 \d+ 项/g)).toEqual(notes);
  expect(merged.documents.progress).toContain("- 当前状态：验证中");
  expect(await page({ limit: 1 })).toEqual({
    items: [summary(merged, ["requirements", "sessions", "status", "progress"])], nextBefore: 3,
  });
  const row = db.archiveRecord(project, key, 3)!;
  expect(JSON.parse(row.content).documents).toEqual(merged.documents);
  expect(files("records").filter(r => r.revision === 3)).toEqual([row]);
});

it("切换顶层清单时保留列表内代码、子项及内联示例，不将 Unicode 空白当作闭栏", async () => {
  const checklist = [
    "- ```md", "  - [ ] 反引号", "  ```", "1. ~~~", "   - [ ] 波浪线", "   ~~~",
    "- 父项", "  - [ ] 子项", "-      [ ] 缩进", "正文\u2028- [ ] 分隔符",
    "~~~", "~~~\u00a0", "- [ ] 示例", "~~~", "```inline```", "* [ ] 实际项目",
  ].join("\r\n");
  await call(alice, write, { ...create, documents: { checklist } });
  const check = { op: "check", label: "示例", checked: true };
  for (const label of ["反引号", "波浪线", "子项", "缩进", "分隔符", "示例"]) {
    await call(bob, patch, { ...update, operations: [{ ...check, label }] }, "conflict");
  }
  const second = await call(bob, patch, { ...update, operations: [{ ...check, label: "实际项目" }] });
  expect(second.documents.checklist).toBe(checklist.replace("* [ ]", "* [x]"));
  const row = db.archiveRecord(project, key, 2)!;
  expect(JSON.parse(row.content).documents.checklist).toBe(second.documents.checklist);
  expect(files("records").filter(r => r.revision === 2)).toEqual([row]);
});

it.each(["<!--\r\n- [ ] 隐藏\r\n- [ ] 同名\r\n-->", "\uFEFF~~~\r\n- [ ] 隐藏\r\n- [ ] 同名\r\n~~~",
  "<pre>\r\n- [ ] 隐藏\r\n- [ ] 同名\r\n</pre>"])("清单忽略隐藏示例并保留原文偏移 %s", async hidden => {
  const checklist = hidden + "\r\n* [ ] 同名";
  await call(alice, write, { ...create, documents: { checklist } });
  const check = { op: "check", label: "隐藏", checked: true };
  await call(bob, patch, { ...update, operations: [check] }, "conflict");
  const second = await call(bob, patch, { ...update, operations: [{ ...check, label: "同名" }] });
  expect(second.documents.checklist).toBe(hidden + "\r\n* [x] 同名");
  const row = db.archiveRecord(project, key, 2)!;
  expect(JSON.parse(row.content).documents.checklist).toBe(second.documents.checklist);
  expect(files("records")).toContainEqual(row);
});
