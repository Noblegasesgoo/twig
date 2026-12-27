import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TeamDeliveryDetail } from "../src/domain/types.js";
import { backupTeam, restoreTeam } from "../src/services/teamBackup.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamService } from "../src/services/teamService.js";

let dir: string, service: TeamService, admin: string, editor: string, reader: string;
const project = "store", key = "orders", query = { project, key };
const create = { ...query, action: "create", expectedRevision: 0, title: "订单查询" } as const;
const session = "never-copy-session";
const fail = (code: string) => expect.objectContaining({ code });
const detail = () => service.adminDelivery(admin, query);
const command = ({ revision, snapshot }: TeamDeliveryDetail, action = "confirm", note = "签收") =>
  ({ ...query, action, expectedRevision: revision, snapshot, note });
const archives = (folder: string) => readdirSync(join(dir, folder)).map(name =>
  JSON.parse(readFileSync(join(dir, folder, name), "utf8"))).sort((a, b) => (a.id ?? a.revision) - (b.id ?? b.revision));

function claim(task = key) {
  return service.taskWrite(editor, { project, key: task, action: "claim", session, scope: ["app/orders"], expectedRevision: 1 }).lease!;
}
function complete(task = key) {
  const lease = claim(task);
  service.taskWrite(editor, { project, key: task, action: "complete", progress: "检查已通过", lease, expectedRevision: 2 });
  return lease;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-team-delivery-"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  editor = service.addMember("alice");
  reader = service.addMember("reader");
  service.addProject(project, "商城");
  service.grant(project, "alice", "editor");
  service.grant(project, "reader", "reader");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

it("成员只读当前项目，不读取个人消息和记忆，不返回会话或租约，成员失权立即生效", () => {
  service.addProject("other", "隔离项目");
  service.grant("other", "alice", "editor");
  service.taskWrite(editor, { ...create, project: "other", title: "另一个项目" });
  service.taskWrite(editor, create);
  service.sendMessage(editor, { project, to: "reader", content: "私信", requestId: "delivery" });
  service.memoryWrite(editor, { ...query, scope: "personal", content: "个人记忆", source: "私有", expectedRevision: 0 });
  const lease = claim();
  const before = readdirSync(dir, { recursive: true }).sort();
  const view = service.delivery(reader, query);
  expect(view).toMatchObject({ status: "in_progress", title: create.title, kind: "task", canConfirm: false, canRevoke: false,
    tasks: [{ state: "active", owner: "alice", scope: ["app/orders"] }] });
  expect(view.tasks[0]).not.toHaveProperty("expiresAt");
  for (const text of ["私信", "个人记忆", "另一个项目", session, lease, reader, editor, admin])
    expect(JSON.stringify([view, detail()])).not.toContain(text);
  expect(() => service.delivery(reader, { ...query, project: "other" })).toThrow(fail("forbidden"));
  expect(() => service.delivery(reader, { project, key: "missing" })).toThrow(fail("invalid"));
  expect(() => service.delivery(editor, command(view))).toThrow(fail("invalid"));
  expect(() => service.adminDelivery(editor, command(view))).toThrow(fail("unauthorized"));
  expect(() => service.adminDelivery(admin, command(view))).toThrow(fail("conflict"));
  expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
  service.ungrant(project, "reader");
  expect(() => service.delivery(reader, query)).toThrow(fail("forbidden"));
  service.adminRevoke();
  expect(() => service.adminDelivery(admin, query)).toThrow(fail("unauthorized"));
});

it("按实际的外部依赖和拓扑任务逐步验收，计划交付不级联确认子任务", () => {
  const draft = { ...query, title: "订单计划", steps: [
    { key: "ui", title: "展示", scope: ["app/ui"], dependsOn: ["api"] },
    { key: "api", title: "接口", scope: ["app/api"], dependsOn: ["data"] },
  ] };
  service.taskWrite(editor, { ...create, key: "data" });
  service.applyPlan(editor, { ...draft, planHash: service.plan(editor, draft).planHash, optIn: true });
  const initial = detail();
  expect(initial).toMatchObject({ kind: "plan", title: draft.title, rulesChanged: false,
    dependencies: [{ key: "data", revision: 1, done: false }],
    tasks: [{ key: "api", blockedBy: ["data"] }, { key: "ui", blockedBy: ["api"] }, { key, blockedBy: ["ui"] }] });
  complete("data");
  expect(detail()).toMatchObject({ dependencies: [{ key: "data", done: true, revision: 3 }] });
  for (const step of ["api", "ui"]) {
    complete(step);
    expect(() => service.adminDelivery(admin, command(detail()))).toThrow(fail("conflict"));
  }
  complete();
  expect(detail().tasks.every(row => row.state === "done")).toBe(true);
  expect(() => service.adminDelivery(admin, command(initial))).toThrow(fail("conflict"));
  const ready = detail();
  service.publish(editor, { project, key: "ui", kind: "progress", content: "联调完成", expectedRevision: 0 });
  expect(() => service.adminDelivery(admin, command(ready))).toThrow(fail("conflict"));
  expect(detail().tasks[1].progressRecord).toMatchObject({ content: "联调完成", revision: 1, author: "alice" });
  const prior = detail();
  service.publish(editor, { project, key: "project", kind: "spec", content: "新规范", expectedRevision: 0 });
  expect(() => service.adminDelivery(admin, command(prior))).toThrow(fail("conflict"));
  expect(detail().rulesChanged).toBe(true);
  expect(service.adminDelivery(admin, command(detail())).status).toBe("confirmed");
  expect(service.delivery(reader, { project, key: "api" })).toMatchObject({ kind: "task", status: "ready", revision: 0 });
});

it("完成使用审核过的前一版本，管理员可追溯证据，成员不见证据或备注，策略变化使快照失效", () => {
  const policy = { action: "policy", project, repositories: ["app"], requireScope: true, requireReview: true,
    standard: "需测试", overrides: [], expectedRevision: 0 };
  service.adminLibrary(admin, policy);
  service.taskWrite(editor, create);
  const lease = claim();
  service.taskWrite(editor, { ...query, action: "progress", lease, progress: "通过", expectedRevision: 2 });
  const gate = { ...query, action: "gate", taskRevision: 3, policyRevision: 1, evidence: "内部核验单", expectedRevision: 0 };
  service.adminLibrary(admin, { ...gate, approve: false });
  expect(detail().tasks[0].review).toBe("rejected");
  service.adminLibrary(admin, { ...gate, approve: true, expectedRevision: 1 });
  service.taskWrite(editor, { ...query, action: "complete", lease, expectedRevision: 3 });
  const ready = detail();
  expect(ready).toMatchObject({ status: "ready", canConfirm: true, requireReview: true, tasks: [
    { state: "done", revision: 4, progress: "通过", scope: ["app/orders"], review: "approved", reviewRevision: 2, evidence: gate.evidence },
  ] });
  service.adminLibrary(admin, { ...policy, expectedRevision: 1, standard: "变更规范" });
  expect(() => service.adminDelivery(admin, command(ready))).toThrow(fail("conflict"));
  expect(detail().tasks[0].review).toBe("stale");
  const result = service.adminDelivery(admin, command(detail(), "confirm", "内部复核说明"));
  expect(result.history[0].note).toBe("内部复核说明");
  const visible = service.delivery(reader, query);
  expect(visible).toMatchObject({ status: "confirmed", canConfirm: false, canRevoke: false });
  expect(visible.history[0]).not.toHaveProperty("note");
  expect(visible.tasks[0]).not.toHaveProperty("evidence");
  expect(JSON.stringify(visible)).not.toMatch(/内部核验单|内部复核说明|变更规范/);
});

it("确认、撤销及再次确认逐条归档并审计，历史不进项目变更，拒绝重放与凭据", () => {
  service.taskWrite(editor, create);
  complete();
  const current = detail();
  const changeCursor = service.start(reader, { project }).changeCursor;
  for (const note of [" ", "x".repeat(1025), admin, editor, "password=private"]) {
    expect(() => service.adminDelivery(admin, command(current, "confirm", note))).toThrow(fail("invalid"));
  }
  for (const bad of [{ extra: "x" }, { snapshot: "bad" }, { expectedRevision: -1 }, { action: "publish" }])
    expect(() => service.adminDelivery(admin, { ...command(current), ...bad })).toThrow(fail("invalid"));
  expect(() => service.adminDelivery(admin, command(current, "revoke"))).toThrow(fail("conflict"));
  const peer = new TeamService(dir);
  try {
    const confirmed = peer.adminDelivery(admin, command(current));
    expect(confirmed).toMatchObject({ status: "confirmed", revision: 1, canConfirm: false, canRevoke: true });
    expect(() => service.adminDelivery(admin, command(current))).toThrow(fail("conflict"));
    expect(() => service.adminDelivery(admin, command(confirmed))).toThrow(fail("conflict"));
    const revoked = service.adminDelivery(admin, command(confirmed, "revoke", "回退核验"));
    expect(revoked).toMatchObject({ status: "revoked", revision: 2, canConfirm: true });
    expect(() => peer.adminDelivery(admin, command(confirmed, "revoke"))).toThrow(fail("conflict"));
    peer.adminDelivery(admin, command(revoked));
  } finally { peer.close(); }
  service.close();
  service = new TeamService(dir);
  const records = archives("records").filter(row => row.kind === "delivery");
  expect(records.map(row => row.revision)).toEqual([1, 2, 3]);
  expect(records.map(row => JSON.parse(row.content).action)).toEqual(["confirm", "revoke", "confirm"]);
  expect(JSON.parse(records[0].content)).toMatchObject({ snapshot: current.snapshot, basis: { project, key, tasks: [{ key, revision: 3 }] } });
  const audit = archives("audit").filter(row => row.action.startsWith("delivery."));
  expect(audit.map(row => row.action)).toEqual(["delivery.confirm", "delivery.revoke", "delivery.confirm"]);
  expect(audit.every(row => row.actor === "@admin" && row.project === project && row.target === key)).toBe(true);
  expect(JSON.stringify(audit)).not.toContain("回退核验");
  expect(service.hostReports({ project, action: "delivery.revoke" }).audit.items).toEqual([audit[1]]);
  expect(detail().history.map(event => event.revision)).toEqual([3, 2, 1]);
  expect(service.changes(reader, { project, after: changeCursor }).items).toEqual([]);
  expect(service.context(reader, query).items).toEqual([]);
  expect(service.start(reader, { project }).changeCursor).toBe(changeCursor);
});

it("档案发布失败回滚业务与审计，超过 20 次的历史保留原件", () => {
  service.taskWrite(editor, create);
  complete();
  const before = detail();
  const files = readdirSync(dir, { recursive: true }).sort();
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw Error("interrupted");
  });
  expect(() => service.adminDelivery(admin, command(before))).toThrow(fail("internal"));
  expect(detail()).toMatchObject({ revision: 0, history: [], snapshot: before.snapshot });
  expect(service.hostReports({ project, action: "delivery.confirm" }).audit.items).toEqual([]);
  expect(readdirSync(dir, { recursive: true }).sort()).toEqual(files);
  let next = before;
  for (let i = 0; i < 21; i++) next = service.adminDelivery(admin, command(next, i % 2 ? "revoke" : "confirm"));
  expect(next).toMatchObject({ hasMoreHistory: true, revision: 21 });
  expect(next.history).toHaveLength(20);
  expect(next.history.at(-1)?.revision).toBe(2);
  expect(archives("records")).toHaveLength(21);
});


it("已过期的领取不显示所有者，新进度不会继承旧审核", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  service.taskWrite(editor, create);
  const lease = claim();
  service.taskWrite(editor, { ...query, action: "progress", lease, progress: "完成初验", expectedRevision: 2 });
  service.adminLibrary(admin, { ...query, action: "gate", taskRevision: 3, policyRevision: 0,
    evidence: "审核依据", expectedRevision: 0, approve: true });
  const prior = detail();
  expect(prior.tasks[0].review).toBe("approved");
  vi.setSystemTime(Date.now() + 1_000_000);
  const view = detail();
  expect(view.tasks[0]).toMatchObject({ state: "todo", review: "stale" });
  expect(view.tasks[0]).not.toHaveProperty("owner");
  expect(view.snapshot).not.toBe(prior.snapshot);
  const next = service.taskWrite(editor, { ...query, action: "claim", session, expectedRevision: 3 });
  service.taskWrite(editor, { ...query, action: "complete", lease: next.lease, expectedRevision: 4, progress: "补充验证" });
  expect(detail().tasks[0]).toMatchObject({ state: "done", progress: "补充验证", review: "stale" });
});

it("交付只列实际声明的范围，不把计划建议当作领取或完成依据", () => {
  const draft = { ...query, title: "订单", steps: [{ key: "api", title: "接口", scope: ["app/api"] }] };
  service.applyPlan(editor, { ...draft, planHash: service.plan(editor, draft).planHash, optIn: true });
  const child = { project, key: "api" };
  expect(detail().tasks.map(task => task.scope)).toEqual([[], []]);
  const { lease } = service.taskWrite(editor, { ...child, action: "claim", session, expectedRevision: 1 });
  expect(detail().tasks[0].scope).toEqual([]);
  service.taskWrite(editor, { ...child, action: "complete", lease, expectedRevision: 2 });
  complete();
  expect(detail().tasks.map(task => task.scope)).toEqual([[], ["app/orders"]]);
  expect(service.delivery(reader, child).tasks[0].scope).toEqual([]);
});

// A point-in-time restore can fork history. Revision numbers can then agree even when evidence differs.
it.each(["task", "gate", "progress", "policy", "spec"])("同一备份分叉后拒绝旧的同版本 %s 材料", kind => {
  service.taskWrite(editor, create);
  const lease = claim();
  if (kind === "gate") {
    service.taskWrite(editor, { ...query, action: "progress", lease, progress: "联调", expectedRevision: 2 });
  } else if (kind !== "task") {
    service.taskWrite(editor, { ...query, action: "complete", lease, expectedRevision: 2 });
    service.adminDelivery(admin, command(detail()));
  }
  const original = detail();
  const sandbox = mkdtempSync(join(tmpdir(), "twig-delivery-restore-"));
  const backup = join(sandbox, "backup"), restored = join(sandbox, "restored");
  const update = (team: TeamService, text: string) => {
    switch (kind) {
      case "task": return team.taskWrite(editor, { ...query, action: "complete", lease, progress: text, expectedRevision: 2 });
      case "gate": return team.adminLibrary(admin, { ...query, action: "gate", taskRevision: 3,
        policyRevision: 0, evidence: text, expectedRevision: 0, approve: true });
      case "policy": return team.adminLibrary(admin, { project, action: "policy", requireScope: false, requireReview: false,
        repositories: [], standard: text, overrides: [], expectedRevision: 0 });
      default: return team.publish(editor, { ...query, kind: kind as "progress" | "spec", content: text, expectedRevision: 0 });
    }
  };
  try {
    service.close();
    const { sha256 } = backupTeam(dir, backup);
    restoreTeam(backup, restored, { sha256 });
    service = new TeamService(dir);
    const other = new TeamService(restored);
    try {
      expect(other.adminDelivery(admin, query).snapshot).toBe(original.snapshot);
      update(service, "原分支");
      update(other, "恢复分支");
      const prior = detail(), current = other.adminDelivery(admin, query);
      expect(prior.revision).toBe(current.revision);
      expect(prior.tasks[0].revision).toBe(current.tasks[0].revision);
      expect(current.snapshot).toBe(other.delivery(reader, query).snapshot);
      if (kind !== "gate") {
        const action = current.canRevoke ? "revoke" : "confirm";
        expect(() => other.adminDelivery(admin, command(prior, action))).toThrow(fail("conflict"));
        expect(other.adminDelivery(admin, command(current, action)).revision).toBe(current.revision + 1);
      }
      expect(current.snapshot).not.toBe(prior.snapshot);
    } finally { other.close(); }
  } finally { rmSync(sandbox, { recursive: true, force: true }); }
});
