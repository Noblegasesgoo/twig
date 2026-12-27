import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";

let dir: string, service: TeamService, admin: string, alice: string;
const project = "atlas", task = { project, key: "orders" };
const view = (options = {}) => service.adminWorkbench(admin, { project, ...options });
const create = { project, action: "create", title: "API 工单", expectedRevision: 0 } as const;
const claim = { ...task, action: "claim", session: "my-private-session", expectedRevision: 1 } as const;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-workbench-"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  alice = service.addMember("alice");
  service.addMember("bob");
  for (const id of [project, "other"]) {
    service.addProject(id, id);
    service.grant(id, "alice", "editor");
    service.grant(id, "bob", "editor");
  }
});
afterEach(() => {
  vi.useRealTimers();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

it("工作台仅限管理员，过滤不改变项目统计，跨批次分页不遗漏早期任务", () => {
  expect(() => service.adminWorkbench(alice, { project })).toThrow(expect.objectContaining({ code: "unauthorized" }));
  for (const query of [{ project: "missing" }, { q: " " }, { q: "a".repeat(129) }, { offset: -1 }, { stage: "done" }, { all: true }]) {
    expect(() => view(query)).toThrow(expect.objectContaining({ code: "invalid" }));
  }
  service.taskWrite(alice, { ...create, project: "other", key: "foreign" });
  for (let n = 0; n < 131; n++) service.taskWrite(alice, { ...create, key: "Row-" + n });
  expect(view({ q: " api " })).toMatchObject({ counts: { todo: 131 }, total: 131, nextOffset: 20 });
  expect(view({ q: "row-0" })).toMatchObject({ total: 1, counts: { todo: 131 }, items: [{ key: "Row-0" }] });
  expect(view({ stage: "active" })).toMatchObject({ total: 0, counts: { todo: 131 }, items: [] });
  expect(view({ offset: 120 }).items.map(row => row.key)).toEqual(Array.from({ length: 11 }, (_, n) => "Row-" + (10 - n)));
  expect(view({ offset: 131 })).toMatchObject({ items: [], nextOffset: null });
  service.adminRevoke();
  expect(() => view()).toThrow(expect.objectContaining({ code: "unauthorized" }));
}, 15000);

it("分清计划与子任务，过期租约、待接手和阻塞与任务详情一致", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const draft = { project, key: "root", title: "订单计划", scope: ["web/cart", "api/orders"] };
  service.applyPlan(alice, { ...draft, planHash: service.plan(alice, draft).planHash, optIn: true });
  expect(view({ q: "root" }).items.find(row => row.key === "root")).toMatchObject({ kind: "plan", stage: "blocked" });
  expect(view().items.filter(row => row.key !== "root").every(row => row.kind === "task")).toBe(true);
  service.taskWrite(alice, { ...create, ...task });
  service.taskWrite(alice, { ...claim, ttlSeconds: 30 });
  const current = () => view().items.find(item => item.key === task.key);
  expect(current()).toMatchObject({ state: "active", stage: "active" });
  expect(JSON.stringify(view())).not.toContain(claim.session);
  vi.setSystemTime(Date.now() + 31000);
  expect(current()).toMatchObject({ state: "todo", stage: "todo" });
  const { lease } = service.taskWrite(alice, { ...claim, expectedRevision: 2 });
  service.taskWrite(alice, { ...task, action: "handoff", expectedRevision: 3, to: "bob", progress: "待复核", lease });
  expect(current()).toMatchObject({ stage: "handoff", to: "bob" });
});

it("规范通过后原验收失效，重审完成、确认和撤销均以最新版本为准", () => {
  const manage = (data: object) => service.adminLibrary(admin, { project, ...data });
  manage({ action: "policy", requireScope: false, requireReview: true, repositories: [], standard: "先测试", overrides: [], expectedRevision: 0 });
  service.taskWrite(alice, { ...create, ...task });
  const { lease } = service.taskWrite(alice, claim);
  service.taskWrite(alice, { ...task, action: "progress", progress: "已测试", lease, expectedRevision: 2 });
  const gate = { ...task, action: "gate", taskRevision: 3, policyRevision: 1, approve: true, evidence: "验收通过" };
  manage({ ...gate, expectedRevision: 0 });
  const { key } = service.propose(alice, { project, key: "verify", content: "复核", expectedRevision: 0 });
  expect(view()).toMatchObject({ pending: { proposals: 1 }, counts: { active: 1 } });
  manage({ action: "review", key, expectedRevision: 1, approve: true, policyRevision: 1 });
  expect(view()).toMatchObject({ pending: { proposals: 0 }, items: [{ stage: "review", gate: { stale: true } }] });
  manage({ ...gate, expectedRevision: 1, specStamp: view().specStamp });
  service.taskWrite(alice, { ...task, action: "complete", expectedRevision: 3, lease });
  expect(view().counts.ready).toBe(1);
  for (const action of ["confirm", "revoke", "confirm"]) {
    const { snapshot, revision } = service.adminDelivery(admin, task);
    service.adminDelivery(admin, { ...task, action, expectedRevision: revision, snapshot, note: "内部说明" });
    expect(view().items[0].stage).toBe(action === "confirm" ? "confirmed" : "revoked");
    expect(JSON.stringify(view())).not.toContain("内部说明");
  }
});
