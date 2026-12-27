import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, service: TeamService, admin: string, a: string, b: string, reader: string;
const project = "shop";
const spec = { project, key: "步骤", content: "提交前核对契约", expectedRevision: 0 };
const policy = { action: "policy", repositories: ["app"], requireScope: true, requireReview: true,
  standard: "先写测试", overrides: [{ repo: "app", standard: "运行组件测试" }], expectedRevision: 0 };
const item = { repo: "app", kind: "api", title: "GET /Orders", source: "src/order.ts:24", summary: "初版", expectedRevision: 0 };
const err = (code: string) => expect.objectContaining({ code });
const manage = (data: object) => service.adminLibrary(admin, { project, ...data });
const archives = () => readdirSync(join(dir, "records")).map(f => JSON.parse(readFileSync(join(dir, "records", f), "utf8")));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-library-"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  service.addProject(project, project);
  service.addProject("other", "other");
  a = service.addMember("alice");
  b = service.addMember("bob");
  reader = service.addMember("reader");
  for (const member of ["alice", "bob", "reader"]) service.grant(project, member, member === "reader" ? "reader" : "editor");
});
afterEach(() => {
  vi.restoreAllMocks();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

it("批量导入按版本核对，重复、过期或发布失败时不留下部分记录或变更", () => {
  const put = (...items: object[]) => manage({ action: "import", confirmed: true, items });
  put(item);
  const before = service.start(reader, { project });
  const second = { ...item, title: "第二条" };
  expect(() => put(second, item)).toThrow(err("conflict"));
  expect(() => put(second, second)).toThrow(err("invalid"));
  expect(() => put({ ...second, source: "../data" })).toThrow(err("invalid"));
  expect(() => put({ ...second, summary: "api_key=abcd" })).toThrow(err("invalid"));
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("interrupted");
  });
  expect(() => put(second)).toThrow(err("internal"));
  expect(service.changes(a, { project, after: before.changeCursor }).items).toEqual([]);
  expect(archives()).toHaveLength(1);
  expect(service.knowledge(a, { project })).toEqual(before.knowledge);
  expect(service.adminOverview(admin, {}).members.map(m => m.member)).toEqual(["alice", "bob", "reader"]);
});

it("先筛当前版本再检索，停用和重启不复活旧条目，项目及正文隔离", () => {
  const items = Array.from({ length: 11 }, (_, i) => ({ ...item, title: item.title + i }));
  manage({ action: "import", confirmed: true, items });
  const { items: first, nextOffset } = service.knowledge(reader, { project, repo: "app", kind: "api", query: "orders" });
  expect(first).toHaveLength(10);
  expect(service.knowledge(reader, { project, offset: nextOffset }).items).toHaveLength(1);
  expect(service.knowledge(reader, { project, repo: "different" }).items).toEqual([]);
  expect(() => service.knowledge(reader, { project: "other" })).toThrow(err("forbidden"));
  expect(() => service.adminLibrary(a, { project, action: "list" })).toThrow(err("unauthorized"));
  const key = first[0].key;
  manage({ action: "import", confirmed: true, items: [{ ...items[10], summary: "修订", expectedRevision: 1 }] });
  expect(service.knowledge(reader, { project, key, query: "初版" }).items).toEqual([]);
  manage({ action: "retire", key, expectedRevision: 2 });
  service.close();
  service = new TeamService(dir);
  expect(service.knowledge(reader, { project, key }).items).toEqual([]);
  expect(service.context(reader, { project }).items).toEqual([]);
  expect(archives()).toHaveLength(13);
});

it("草稿和管理员核验记录不经通用上下文泄露，撤权和管理员看到的旧版本都不能批准", () => {
  manage(policy);
  const submit = () => service.propose(a, spec);
  expect(() => service.propose(reader, spec)).toThrow(err("forbidden"));
  const draft = submit(), parallel = submit();
  expect(JSON.stringify([service.start(b, { project }), service.context(b, { project }), service.changes(b, { project })]))
    .not.toContain(spec.content);
  expect(() => service.publish(a, { ...spec, kind: "spec" })).toThrow(err("review_required"));
  const review = { action: "review", key: draft.key, expectedRevision: 1, policyRevision: 1, approve: true };
  manage({ ...policy, expectedRevision: 1 });
  expect(() => manage(review)).toThrow(err("conflict"));
  manage({ ...review, policyRevision: 2 });
  expect(() => manage({ ...review, key: parallel.key, policyRevision: 2 })).toThrow(err("conflict"));
  const extra = service.propose(a, { ...spec, expectedRevision: 1 });
  service.ungrant(project, "alice");
  expect(() => manage({ ...review, key: extra.key, policyRevision: 2 })).toThrow(err("forbidden"));
  expect(service.history(b, { project, kind: "spec", key: spec.key }).items).toHaveLength(1);
  expect(archives().filter(r => r.kind === "spec")).toHaveLength(1);
});

it("领取人需提交本人进度，范围失配、换人和旧审批均不能完成", () => {
  manage(policy);
  const task = { project, key: "cart" };
  const scope = ["app/cart"];
  const claim = { ...task, action: "claim", session: "private-name", scope, expectedRevision: 1 } as const;
  service.taskWrite(a, { ...task, title: "购物车", action: "create", expectedRevision: 0 });
  const first = service.taskWrite(a, claim);
  service.taskWrite(a, { ...task, action: "handoff", expectedRevision: 2, to: "bob", progress: "前任记录", lease: first.lease });
  const { lease } = service.taskWrite(b, { ...claim, expectedRevision: 3 });
  const gate = { action: "gate", key: task.key, taskRevision: 4, policyRevision: 1,
    evidence: "仅管理端可见的核验依据", expectedRevision: 0, approve: true };
  expect(() => manage(gate)).toThrow(err("invalid"));
  service.taskWrite(b, { ...task, action: "progress", expectedRevision: 4, progress: "本次通过", lease });
  manage({ ...gate, taskRevision: 5 });
  expect(service.taskCheck(b, task)).toMatchObject({ scopeAllowed: true, review: "approved" });
  expect(JSON.stringify(manage({ action: "list" }))).not.toContain(claim.session);
  expect(JSON.stringify(service.start(b, { project }))).not.toContain(gate.evidence);
  const complete = { ...task, action: "complete", expectedRevision: 5, lease } as const;
  expect(() => service.taskWrite(b, { ...complete, progress: "改写" })).toThrow(err("review_required"));
  service.taskWrite(b, { ...complete, action: "renew" });
  expect(service.taskCheck(b, task)).toMatchObject({ review: "stale" });
  expect(() => service.taskWrite(b, { ...complete, expectedRevision: 6 })).toThrow(err("review_required"));
  manage({ ...policy, repositories: ["api"], overrides: [], expectedRevision: 1 });
  expect(() => manage({ ...gate, expectedRevision: 1, taskRevision: 6, policyRevision: 2 })).toThrow(err("scope_required"));
  expect(service.taskWrite(b, { ...complete, action: "release", expectedRevision: 6 }).state).toBe("todo");
  expect(archives().filter(r => r.kind === "gate")).toHaveLength(1);
});

it("管理入口核对来源与管理员身份，比对不写入，提交须显式确认", async () => {
  const server = await startTeamServer(service, { port: 0 });
  const origin = "http://127.0.0.1:" + server.port;
  const { expectedRevision, ...raw } = item;
  const post = (data: object, credential = admin, from = origin) => fetch(origin + "/admin/library", {
    method: "POST", headers: { Origin: from, "Content-Type": "application/json", Authorization: "Bearer " + credential },
    body: JSON.stringify({ project, ...data }),
  });
  try {
    expect((await post({ action: "list" }, a)).status).toBe(401);
    expect((await post({ action: "list" }, admin, "https://elsewhere.example")).status).toBe(403);
    expect(await (await post({ action: "compare", items: [raw] })).json()).toMatchObject([{ expectedRevision }]);
    expect((await post({ action: "import", items: [item] })).status).toBe(400);
    expect(service.start(a, { project }).changeCursor).toBeNull();
    expect((await post({ action: "import", confirmed: true, items: [item] })).status).toBe(200);
    expect(archives()).toHaveLength(1);
  } finally { await server.close(); }
});

it("严格范围不能覆盖未声明范围的活动租约，释放后可启用", () => {
  const task = { project, key: "legacy" };
  service.taskWrite(a, { ...task, title: "旧任务", action: "create", expectedRevision: 0 });
  const { lease } = service.taskWrite(a, { ...task, action: "claim", session: "old", expectedRevision: 1 });
  expect(() => manage(policy)).toThrow(err("scope_required"));
  expect(service.knowledge(a, { project }).policy.revision).toBe(0);
  expect(readdirSync(dir)).not.toContain("records");
  service.taskWrite(a, { ...task, action: "release", lease, expectedRevision: 2 });
  manage(policy);
  expect(service.knowledge(a, { project }).policy.revision).toBe(1);
  expect(archives().map(r => r.kind)).toEqual(["policy"]);
});

it("规范发布使先前的验收和已打开的验收页面同时过期，重审后才可完成", () => {
  manage(policy);
  const task = { project, key: "orders" };
  service.taskWrite(a, { ...task, title: "订单", action: "create", expectedRevision: 0 });
  const { lease } = service.taskWrite(a, { ...task, action: "claim", session: "dev", scope: ["app/orders"], expectedRevision: 1 });
  service.taskWrite(a, { ...task, action: "progress", expectedRevision: 2, progress: "已测", lease });
  const gate = { action: "gate", key: task.key, taskRevision: 3, policyRevision: 1,
    approve: true, evidence: "通过", expectedRevision: 0 };
  manage(gate);
  const draft = service.propose(b, spec);
  expect(service.taskCheck(a, task).review).toBe("approved");
  manage({ action: "review", key: draft.key, expectedRevision: 1, policyRevision: 1, approve: true });
  expect(service.taskCheck(a, task).review).toBe("stale");
  const complete = { ...task, action: "complete", expectedRevision: 3, lease } as const;
  expect(() => service.taskWrite(a, complete)).toThrow(err("review_required"));
  expect(() => manage({ ...gate, expectedRevision: 1 })).toThrow(err("conflict"));
  const { specStamp } = manage({ action: "list" }) as { specStamp: string };
  expect(specStamp).toHaveLength(64);
  manage({ ...gate, expectedRevision: 1, specStamp });
  expect(archives().filter(r => r.kind === "gate").map(r => JSON.parse(r.content).specStamp)).toContain(specStamp);
  expect(service.taskWrite(a, complete).state).toBe("done");
});

it("只组合任务范围内的仓库覆盖规则，策略及其修订号不被关键词挤掉", () => {
  manage({ ...policy, repositories: ["app", "other"], overrides: [...policy.overrides, {repo: "other", standard: "其他规则"}] });
  const key = "checkout";
  service.taskWrite(a, { project, key, action: "create", expectedRevision: 0, title: "结账" });
  service.taskWrite(a, { project, key, action: "claim", expectedRevision: 1, session: "s", scope: ["app/src"] });
  const value = service.brief(reader, { project, task: key, query: "其他规则" });
  expect(value.incompleteRules).toBe(false);
  expect(value.items.filter(i => i.kind === "policy")).toMatchObject([
    { required: true, revision: 1, text: expect.stringContaining(policy.standard) },
    { required: true, revision: 1, text: "运行组件测试" },
  ]);
  expect(JSON.stringify(value)).not.toContain("其他规则");
});

it("收回共享记录权限后禁止新提案并复核存量提案作者", () => {
  manage(policy);
  const proposal = service.propose(a, spec);
  service.hostPermissions({ project, member: "alice", action: "update", expectedRevision: 0, denied: ["records"] });
  expect(() => service.propose(a, spec)).toThrow(err("forbidden"));
  expect(() => manage({ action: "review", key: proposal.key, expectedRevision: 1, policyRevision: 1, approve: true }))
    .toThrow(err("forbidden"));
  expect(JSON.stringify(service.context(b, { project }))).not.toContain(spec.content);
});
