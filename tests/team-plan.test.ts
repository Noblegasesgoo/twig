import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamService } from "../src/services/teamService.js";

let dir: string, service: TeamService, alice: string, bob: string, reader: string;
const project = "shop";
const root = { project, key: "checkout" };
const draft = { ...root, title: "结账", scope: ["api/订单", "ui/form", "api/payment"] };
const err = (code: string) => expect.objectContaining({ code });
const confirm = (input: object) => ({ ...input, planHash: service.plan(alice, input).planHash, optIn: true });
const step = (key: string, ...dependsOn: string[]) => ({ key, title: key, scope: ["app/" + key], dependsOn });
const custom = (...steps: ReturnType<typeof step>[]) => ({ ...root, title: "验收", steps });
const claim = (token: string, session: string) => service.autoClaim(token, { project, session, optIn: true,
  candidates: service.schedule(token, { ...root, session }).candidates });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-plan-"));
  service = new TeamService(dir);
  service.addProject(project, project);
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  reader = service.addMember("reader");
  service.grant(project, "alice", "editor");
  service.grant(project, "bob", "editor");
  service.grant(project, "reader", "reader");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

it("只读预览按仓库分组，确认后仅发布任务事件，计划可跨进程恢复", () => {
  const query = confirm(draft);
  const preview = service.plan(reader, draft);
  expect(preview.steps).toMatchObject([
    { key: "checkout-api", scope: ["api/订单", "api/payment"] },
    { key: "checkout-ui", scope: ["ui/form"] },
    { key: "checkout", dependsOn: ["checkout-api", "checkout-ui"] },
  ]);
  expect(() => service.applyPlan(reader, query)).toThrow(err("forbidden"));
  expect(() => service.applyPlan(alice, { ...query, optIn: false })).toThrow(err("invalid"));
  expect(() => service.applyPlan(alice, { ...query, title: "变更" })).toThrow(err("conflict"));
  expect(service.changes(alice, { project }).items).toEqual([]);
  expect(service.applyPlan(alice, query)).toEqual(preview);
  expect(() => service.applyPlan(alice, query)).toThrow(err("conflict"));
  expect(service.changes(reader, { project }).items).toHaveLength(3);
  const files = (folder: string) => readdirSync(join(dir, folder)).map(file =>
    JSON.parse(readFileSync(join(dir, folder, file), "utf8")));
  expect(files("tasks").sort((a, b) => a.cursor - b.cursor)).toEqual(service.taskEvents(reader, { project }).items);
  expect(files("records")).toMatchObject([{ ...root, kind: "plan", revision: 1, content: JSON.stringify(preview) }]);
  service.close();
  service = new TeamService(dir);
  expect(service.schedule(reader, root)).toMatchObject({ candidates: [], parallel: [], planHash: query.planHash });
  service.ungrant(project, "reader");
  expect(() => service.schedule(reader, root)).toThrow(err("forbidden"));
  expect(() => service.plan(reader, draft)).toThrow(err("forbidden"));
});

it("确认绑定拆解方式和输入顺序，即便生成的工作项一致也须重新预览", () => {
  const { planHash, steps } = service.plan(alice, draft);
  const { scope, ...base } = draft;
  for (const changed of [
    { ...base, scope: [scope[0], scope[2], scope[1]] },
    { ...base, steps: steps.slice(0, -1) },
  ]) {
    expect(service.plan(alice, changed).steps).toEqual(steps);
    expect(() => service.applyPlan(alice, { ...changed, planHash, optIn: true })).toThrow(err("conflict"));
  }
  expect(service.taskEvents(reader, { project }).items).toEqual([]);
  const peer = new TeamService(dir);
  try {
    expect(peer.plan(bob, { scope, ...base }).planHash).toBe(planHash);
    const query = { scope, ...base, planHash, optIn: true };
    peer.applyPlan(bob, query);
    expect(() => service.applyPlan(alice, query)).toThrow(err("conflict"));
    expect(service.taskEvents(reader, { project }).items).toHaveLength(steps.length);
  } finally { peer.close(); }
});

it("先排最长依赖链，交叉范围互斥，结束后按最新依赖依次解锁", () => {
  const input = custom(step("check", "api"), step("ui"), step("api"), step("API/form"));
  const plan = service.applyPlan(alice, confirm(input));
  expect(plan.steps.at(-1)?.dependsOn).toEqual(["ui", "check", "API/form"]);
  const first = service.schedule(alice, root);
  expect(first.parallel).toEqual(["api", "ui"]);
  const held = claim(alice, "one");
  expect(held.key).toBe("api");
  expect(service.schedule(alice, { ...root, session: "one" }).candidates).toEqual([]);
  expect(() => service.autoClaim(alice, { project, session: "one", optIn: true,
    candidates: first.candidates })).toThrow(err("conflict"));
  const peer = service.schedule(bob, root);
  expect(JSON.stringify(peer)).not.toContain(held.lease);
  expect(peer.tasks.find(row => row.key === "API/form")).toMatchObject({
    advice: "wait_scope", conflicts: [{ owner: "alice", key: "api" }],
  });
  expect(peer.parallel).toEqual(["ui"]);
  service.taskWrite(alice, { project, key: held.key, lease: held.lease, expectedRevision: 2, action: "complete" });
  for (const key of ["ui", "check", "API/form", "checkout"]) {
    const next = claim(bob, "two");
    expect(next.key).toBe(key);
    service.taskWrite(bob, { project, key, lease: next.lease, expectedRevision: 2, action: "complete" });
  }
  expect(service.schedule(alice, root).tasks.every(t => t.advice === "done")).toBe(true);
});

it("定向交接优先于长链，接手人降权后取消指派且恢复原优先级", () => {
  service.applyPlan(alice, confirm(custom(step("api"), step("test", "api"), step("ui"))));
  const task = { project, key: "ui" };
  const { lease } = service.taskWrite(alice, { ...task, action: "claim", session: "one", expectedRevision: 1 });
  service.taskWrite(alice, { ...task, action: "handoff", expectedRevision: 2, lease, to: "bob", progress: "待验收" });
  expect(service.schedule(alice, root).tasks[2].advice).toBe("wait_recipient");
  expect(service.schedule(bob, root).parallel).toEqual(["ui", "api"]);
  service.grant(project, "bob", "reader");
  expect(service.schedule(bob, root).candidates).toEqual([]);
  expect(service.schedule(alice, root).parallel).toEqual(["api", "ui"]);
});

it("租约到期瞬间同时解除会话占用和实际范围冲突，重新领取时核对版本", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  service.applyPlan(alice, confirm(draft));
  const session = "one", key = "checkout-api";
  const { expiresAt } = service.taskWrite(alice, { project, key, action: "claim", session,
    expectedRevision: 1, scope: ["ui/FORM/src"], ttlSeconds: 30 });
  vi.setSystemTime(Date.parse(expiresAt!) - 1);
  expect(service.schedule(alice, { ...root, session })).toMatchObject({ candidates: [], tasks: [
    { advice: "verify_lease", activeScope: ["ui/FORM/src"] }, { advice: "wait_scope" }, { advice: "wait_dependency" },
  ] });
  vi.setSystemTime(Date.parse(expiresAt!));
  expect(service.schedule(alice, { ...root, session })).toMatchObject({
    parallel: [key, "checkout-ui"], candidates: [{ key, expectedRevision: 2 }, { key: "checkout-ui" }],
  });
  expect(claim(bob, "two")).toMatchObject({ key, revision: 3, scope: draft.scope.filter(p => p.startsWith("api/")) });
});

it("外部依赖换版和治理更新使旧预览失效，已建计划按当前仓库策略给建议", () => {
  const admin = service.adminRotate();
  const policy = { project, action: "policy", repositories: ["app"], requireScope: true,
    requireReview: false, standard: "先写测试", overrides: [], expectedRevision: 0 };
  const external = { project, key: "prior" };
  service.taskWrite(alice, { ...external, title: "准备", expectedRevision: 0, action: "create" });
  const input = custom(step("last", "prior"));
  const query = confirm(input);
  service.taskWrite(alice, { ...external, session: "test", scope: ["app/prior"], expectedRevision: 1, action: "claim" });
  expect(() => service.applyPlan(alice, query)).toThrow(err("conflict"));
  const fresh = confirm(input);
  service.adminLibrary(admin, policy);
  expect(() => service.applyPlan(alice, fresh)).toThrow(err("conflict"));
  expect(() => service.plan(alice, draft)).toThrow(err("scope_required"));
  service.applyPlan(alice, confirm(custom(step("ready"), step("last", "prior"))));
  service.adminLibrary(admin, { ...policy, expectedRevision: 1, repositories: ["api"] });
  expect(service.schedule(alice, root)).toMatchObject({ rulesChanged: true, candidates: [], tasks: [
    { advice: "check_policy" }, { blockedBy: ["prior"] }, { state: "blocked" },
  ] });
});

it("19 项和 32 个外部长键按含验收任务的 UTF-8 字节数判定边界", () => {
  const dependencies = Array.from({ length: 32 }, (_, i) => "依".repeat(126) + String(i).padStart(2, "0"));
  for (const key of dependencies)
    service.taskWrite(alice, { project, key, action: "create", expectedRevision: 0, title: "依赖" });
  const input = custom(...Array.from({ length: 19 }, (_, i) => ({
    key: "k".repeat(126) + String(i).padStart(2, "0"), title: "测".repeat(95),
    scope: ["app/" + i], dependsOn: i === 0 ? dependencies : [],
  })));
  const bytes = () => Buffer.byteLength(JSON.stringify(service.plan(alice, input).steps));
  input.title += "x".repeat(24000 - bytes());
  expect(bytes()).toBe(24000);
  expect(() => service.plan(alice, { ...input, title: input.title + "x" })).toThrow(err("invalid"));
  expect(service.applyPlan(alice, confirm(input)).dependencies).toHaveLength(32);
  const schedule = service.schedule(alice, root);
  expect(schedule.tasks[0].blockedBy).toEqual(dependencies);
  expect(schedule.parallel).toHaveLength(18);
});

it("档案发布后报错时回滚任务、计划、审计和游标，可用原确认重试", () => {
  const files = () => readdirSync(dir, { recursive: true }).sort();
  const before = files(), query = confirm(draft);
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function (this: StagedFiles) {
    publish.call(this);
    throw new Error("injected");
  });
  expect(() => service.applyPlan(alice, query)).toThrow(err("internal"));
  expect(files()).toEqual(before);
  expect(service.changes(alice, { project }).items).toEqual([]);
  expect(() => service.schedule(alice, root)).toThrow(err("invalid"));
  service.applyPlan(alice, query);
  expect(service.taskEvents(alice, { project }).items.map(row => row.cursor)).toEqual([1, 2, 3]);
});

it.each([
  custom(step("cycle", "cycle")), custom(step("a", "b"), step("b", "a")),
  custom(step("checkout")), custom(step("a", "checkout")), custom(step("a"), step("a")),
  custom(step("a", "missing")), custom(step("a"), step("b", "a", "a")),
  { ...draft, steps: [step("a")] }, { ...draft, scope: ["app/../escape"] },
  { ...draft, scope: Array.from({length: 20}, (_, i) => "app" + i + "/src") },
  { ...draft, scope: Array.from({length: 12}, (_, i) => "app/" + "文".repeat(490) + i) },
])("拒绝循环、越界、缺失或重复输入 %#", input => {
  expect(() => service.plan(alice, input)).toThrow(err("invalid"));
});

it("不允许将当前凭证写入共享字段", () => {
  expect(() => service.plan(alice, { ...draft, title: alice })).toThrow(err("invalid"));
  expect(() => service.plan(alice, custom(step("a", alice)))).toThrow(err("invalid"));
});

it("区分计划和实际占用，提示旧版无范围租约，不跨会话暗示可以编辑", () => {
  service.applyPlan(alice, confirm(draft));
  service.taskWrite(alice, { project, key: "checkout-api", action: "claim", session: "legacy", expectedRevision: 1 });
  const own = service.schedule(alice, { ...root, session: "legacy" });
  expect(own.hasUnscopedLeases).toBe(true);
  expect(own.tasks[0]).toMatchObject({ activeScope: [], advice: "verify_lease" });
  expect(service.schedule(alice, { ...root, session: "other" }).tasks[0].advice).toBe("coordinate");
});
