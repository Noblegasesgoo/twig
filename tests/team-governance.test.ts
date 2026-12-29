import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, service: TeamService, admin: string, a: string, b: string;
const project = "demo";
const draft = { category: "practice", title: "部署检查", content: "必须运行测试", source: "tests/run.ts" };
const err = (code: string) => expect.objectContaining({ code });
const manage = (data: object) => service.adminGovernance(admin, { project, ...data }) as any;
const policy = (enabled = true, expectedRevision = 0) =>
  manage({ action: "policy", enabled, expectedRevision, ttlDays: 1 });
const list = () => manage({ action: "list" }).items;
const published = () => service.experiences(b, { project }).items;
const review = (key: string, expectedRevision: number, decision = "publish", options = {}) =>
  manage({ action: "review", key, expectedRevision, decision, reason: "人工核对", ...options });
function claim(task = "test", token = a) {
  service.taskWrite(token, { project, key: task, expectedRevision: 0, action: "create", title: "检查" });
  const { revision, lease } = service.taskWrite(token, {
    project, key: task, action: "claim", expectedRevision: 1, session: "session",
  });
  return { project, task, expectedRevision: revision, lease: lease! };
}
const files = (folder: string) => readdirSync(join(dir, folder)).map(file =>
  JSON.parse(readFileSync(join(dir, folder, file), "utf8")));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-governance-"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  service.addProject(project, project);
  a = service.addMember("alice");
  b = service.addMember("bob");
  for (const member of ["alice", "bob"]) service.grant(project, member, "editor");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

it("默认不要求提炼，打开时允许无文本跳过，旧任务版本和旧策略的回执不可复用", () => {
  const input = claim();
  const { task: key, ...rest } = input;
  const done = { ...rest, key, action: "complete" as const };
  expect(() => service.capture(a, { ...input, draft })).toThrow(err("forbidden"));
  expect(service.taskWrite(a, done).state).toBe("done");
  policy();
  const task = claim("new");
  const handoff = { ...done, lease: task.lease, key: task.task, action: "handoff" as const, to: "bob", progress: "完成开发" };
  const skip = { ...task, skipReason: "sensitive" };
  expect(() => service.capture(a, { ...skip, draft })).toThrow(err("invalid"));
  expect(() => service.capture(a, { ...skip, skipReason: "这里包含对话" })).toThrow(err("invalid"));
  service.capture(a, skip);
  expect(policy(true, 1)).toMatchObject({ revision: 1 });
  policy(false, 1);
  policy(true, 2);
  expect(() => service.taskWrite(a, handoff)).toThrow(err("capture_required"));
  service.capture(a, skip);
  service.taskWrite(a, { ...done, key: task.task, lease: task.lease, action: "renew" });
  expect(() => service.taskWrite(a, { ...handoff, expectedRevision: 3 })).toThrow(err("capture_required"));
  service.capture(a, { ...skip, expectedRevision: 3 });
  expect(service.taskWrite(a, { ...handoff, expectedRevision: 3 }).state).toBe("handoff");
  expect(list()).toEqual([]);
  expect(files("records").filter(row => row.kind === "capture")).toHaveLength(3);
});

it("校验持有人、租约、来源和凭据，文件发布失败时回滚草稿及回执", () => {
  policy();
  const input = { ...claim(), draft };
  expect(() => service.capture(b, input)).toThrow(err("conflict"));
  expect(() => service.capture(a, { ...input, lease: b })).toThrow(err("conflict"));
  for (const change of [{ source: "../x" }, { source: "/Users/dev/file" }, { source: "https://example.org" },
    { title: "token=abcd" }, { content: a }, { content: "密钥 " + input.lease }, { content: "Bearer a.b.c" }]) {
    expect(() => service.capture(a, { ...input, draft: { ...draft, ...change } })).toThrow(err("invalid"));
  }
  const original = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    original.call(this);
    throw new Error("interrupted");
  });
  expect(() => service.capture(a, input)).toThrow(err("internal"));
  expect(list()).toEqual([]);
  expect(files("records")).toHaveLength(1);
  expect(() => service.taskWrite(a, { project, key: input.task, expectedRevision: 2, lease: input.lease,
    action: "complete" })).toThrow(err("capture_required"));
  const { key } = service.capture(a, input);
  service.revoke("alice");
  expect(list()[0].authorEligible).toBe(false);
  expect(() => review(key, 1)).toThrow(err("conflict"));
  expect(() => service.capture(a, input)).toThrow(err("unauthorized"));
  expect(published()).toEqual([]);
});

it("不重复提分或覆盖原文，审核与支持者变更须按最新版本确认", () => {
  policy();
  const input = { ...claim(), draft };
  const first = service.capture(a, input);
  expect(service.capture(a, input)).toEqual(first);
  const other = { ...claim("more", b), draft };
  const second = service.capture(b, other);
  expect(second).toEqual({ ...first, revision: 2 });
  expect(service.capture(b, other)).toEqual(second);
  expect(list()).toMatchObject([{ author: "alice", status: "pending", score: 30 }]);
  expect(() => review(first.key, 1)).toThrow(err("conflict"));
  review(first.key, 2);
  expect(published()).toMatchObject([{ score: 65, revision: 3 }]);
  expect(published()[0]).not.toHaveProperty("supporters");
  expect(files("records").filter(row => row.kind === "experience")).toHaveLength(3);
});

it("同文同源但绑定不同知识的两条待审经验只提示相似，各自保留独立档案", () => {
  policy();
  service.adminLibrary(admin, { project, action: "import", confirmed: true,
    items: ["app", "worker"].map(repo => ({ repo, kind: "api", source: "app.ts", title: "部署",
      summary: "步骤", expectedRevision: 0 })) });
  const [one, two] = service.knowledge(b, { project }).items;
  const capture = (source: typeof one, task: string, token: string) => service.capture(token, {
    ...claim(task, token), draft: { ...draft, knowledge: { key: source.key, revision: source.revision } },
  });
  const first = capture(one, "test", a);
  const second = capture(two, "another", b);
  expect(first.key).not.toBe(second.key);
  expect(list()).toMatchObject([
    { key: second.key, supporters: [], matches: [{ key: first.key, relation: "similar" }] },
    { key: first.key, supporters: [], matches: [{ key: second.key, relation: "similar" }] },
  ]);
  expect(files("records").filter(row => row.kind === "experience").map(row => row.key).sort())
    .toEqual([first.key, second.key].sort());
});

it("冲突只提示，合并检查目标版本，回退产生待审新版本并保留历史", () => {
  policy();
  const base = service.capture(a, { ...claim(), draft });
  review(base.key, 1);
  const other = service.capture(b, { ...claim("next", b), draft: { ...draft, content: "禁止运行测试" } });
  expect(list()[0].matches).toMatchObject([{ relation: "conflict", key: base.key }]);
  expect(() => review(other.key, 1, "merge", { target: base.key, targetRevision: 1 })).toThrow(err("conflict"));
  review(other.key, 1, "merge", { target: base.key, targetRevision: 2 });
  expect(list()[0]).toMatchObject({ status: "merged", target: base.key });
  expect(published()).toMatchObject([draft]);
  review(other.key, 2, "rollback", { restoreRevision: 1 });
  expect(list()[0]).toMatchObject({ status: "pending", revision: 3 });
  expect(list()[0]).not.toHaveProperty("target");
  review(other.key, 3, "reject");
  expect(manage({ action: "history", key: other.key }).items.map((item: any) => item.status))
    .toEqual(["rejected", "pending", "merged", "pending"]);
  review(base.key, 2, "retire");
  expect(published()).toEqual([]);
  review(base.key, 3, "rollback", { restoreRevision: 2 });
  expect(published()).toEqual([]);
  review(base.key, 4);
  expect(published()).toMatchObject([{ ...draft, revision: 5 }]);
});

it("绑定门禁、规范及导入知识版本，过期停止推荐，停用的来源不能复核通过", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  policy();
  const knowledge = { repo: "app", kind: "api", source: "app.ts", title: "部署", summary: "步骤" };
  const library = (cmd: object) => service.adminLibrary(admin, { project, ...cmd });
  const save = (expectedRevision: number) => library({ action: "import", items: [{ ...knowledge, expectedRevision }], confirmed: true });
  save(0);
  const source = service.knowledge(b, { project }).items[0];
  const input = claim();
  service.taskWrite(a, { project, key: input.task, action: "progress", progress: "测试通过", lease: input.lease, expectedRevision: 2 });
  library({ action: "gate", key: input.task, approve: true, expectedRevision: 0, taskRevision: 3, policyRevision: 0, evidence: "CI" });
  const { key } = service.capture(a, { ...input, expectedRevision: 3,
    draft: { ...draft, knowledge: { key: source.key, revision: 1 } } });
  review(key, 1);
  expect(published()[0].score).toBe(90);
  const beforeImport = list()[0].reviewStamp;
  save(1);
  expect(published()).toEqual([]);
  expect(list()[0].stale).toBe(true);
  expect(() => review(key, 2, "revalidate", { reviewStamp: beforeImport })).toThrow(err("conflict"));
  expect(list()[0].currentKnowledgeRevision).toBe(2);
  review(key, 2, "revalidate", { reviewStamp: list()[0].reviewStamp });
  expect(published()[0].score).toBe(60);
  const beforeSpec = list()[0].reviewStamp;
  service.publish(a, { project, kind: "spec", key: "ci", content: "运行新流程", expectedRevision: 0 });
  expect(published()).toEqual([]);
  expect(() => review(key, 3, "revalidate", { reviewStamp: beforeSpec })).toThrow(err("conflict"));
  review(key, 3, "revalidate", { reviewStamp: list()[0].reviewStamp });
  vi.advanceTimersByTime(86400000);
  expect(published()).toEqual([]);
  review(key, 4, "revalidate", { reviewStamp: list()[0].reviewStamp });
  expect(published()).toHaveLength(1);
  library({ action: "retire", key: source.key, expectedRevision: 2 });
  const history = manage({ action: "history", key }).items;
  expect(history.at(-1)).toMatchObject({ revision: 1, status: "pending", currentKnowledgeRevision: 0 });
  expect(() => review(key, 5, "rollback", { restoreRevision: 1 })).toThrow(err("conflict"));
  expect(() => review(key, 5, "revalidate", { reviewStamp: list()[0].reviewStamp })).toThrow(err("conflict"));
  expect(published()).toEqual([]);
});

it("过期租约不能提炼，过期草稿不能发布，重试不会重新打开已退回的草稿", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  policy();
  const input = { ...claim(), draft };
  const { key } = service.capture(a, input);
  review(key, 1, "reject");
  service.capture(a, input);
  expect(list()[0].status).toBe("rejected");
  const next = service.capture(a, { ...claim("other"), draft });
  vi.advanceTimersByTime(86400000);
  expect(() => service.capture(a, input)).toThrow(err("conflict"));
  expect(() => review(key, next.revision)).toThrow(err("conflict"));
  expect(list()[0].stale).toBe(true);
  const fresh = service.capture(b, { ...claim("target", b), draft: { ...draft, source: "QA-2" } });
  review(fresh.key, 1);
  expect(() => review(key, next.revision, "merge", { target: fresh.key, targetRevision: 2 })).toThrow(err("conflict"));
});

it("按检索条件跨过空页，停用不复活旧版，重启后仍能分页", () => {
  policy();
  const input = claim();
  for (let i = 0; i < 66; i++) {
    const row = service.capture(a, { ...input, draft: { ...draft, title: "验收 #" + i } });
    review(row.key, 1);
    if (i === 1) review(row.key, 2, "retire");
  }
  service.close();
  service = new TeamService(dir);
  const first = service.experiences(b, { project, query: "#0" });
  expect(first).toEqual({ items: [], nextOffset: 64 });
  expect(service.experiences(b, { project, query: "#0", offset: first.nextOffset }).items).toMatchObject([{ title: "验收 #0" }]);
  expect(service.start(b, { project }).experiences).toMatchObject({ nextOffset: 5 });
  expect(service.experiences(b, { project, offset: 63 }).items.map(x => x.title)).toEqual(["验收 #2", "验收 #0"]);
});

it("任务简报只引用启用中的已发布有效经验", () => {
  vi.useFakeTimers();
  policy();
  const candidate = service.capture(a, { ...claim(), draft });
  const rows = () => service.brief(b, { project, task: "test" }).items.filter(i => i.kind === "experience");
  expect(rows()).toEqual([]);
  review(candidate.key, 1);
  expect(rows()).toMatchObject([{ key: candidate.key, source: draft.source, revision: 2 }]);
  vi.advanceTimersByTime(2 * 86400000);
  expect(rows()).toEqual([]);
});

it("收回记忆写权限后不可审核发布旧草稿，任务持有人仍可说明跳过并完成", () => {
  policy();
  const { key } = service.capture(a, { ...claim(), draft });
  const input = claim("second");
  service.hostPermissions({ project, member: "alice", action: "update", expectedRevision: 0, denied: ["memory"] });
  expect(list()[0].authorEligible).toBe(false);
  expect(() => review(key, 1)).toThrow(err("conflict"));
  expect(() => service.capture(a, { ...input, draft })).toThrow(err("forbidden"));
  service.capture(a, { ...input, skipReason: "sensitive" });
  expect(service.taskWrite(a, { project, key: input.task, expectedRevision: 2, lease: input.lease,
    action: "complete" }).state).toBe("done");
});

it.each(["progress", "renew", "release", "complete"] as const)("已验收经验随任务 %s 复核门禁分值", action => {
  policy();
  const input = claim();
  const task = { project, key: input.task, lease: input.lease };
  service.taskWrite(a, { ...task, action: "progress", progress: "通过", expectedRevision: 2 });
  service.adminLibrary(admin, { project, action: "gate", key: input.task, approve: true,
    expectedRevision: 0, taskRevision: 3, policyRevision: 0, evidence: "CI" });
  const { key } = service.capture(a, { ...input, expectedRevision: 3, draft });
  review(key, 1);
  expect(published()[0].score).toBe(90);
  service.taskWrite(a, { ...task, action, expectedRevision: 3, ...(action === "progress" && { progress: "失败" }) });
  const expected = action === "complete" ? 90 : 60;
  expect(published()[0].score).toBe(expected);
  expect(list()[0].score).toBe(expected);
});

it("实例与项目审计均保留默认设置的修订号 0", () => {
  expect(manage({ action: "policy", enabled: false, ttlDays: 90, expectedRevision: 0 }).revision).toBe(0);
  const first = service.adminOverview(admin, {}).audit.items[0];
  expect(first.revision).toBe(0);
  expect(service.hostReports({ project }).audit.items[0]).toEqual(first);
  expect(files("audit")).toContainEqual(first);
});
