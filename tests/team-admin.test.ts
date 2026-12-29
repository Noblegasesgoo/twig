import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamError, TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, service: TeamService, peer: TeamService;
const project = "atlas", member = "alice";
const invite = { action: "invite.create", project, member, role: "editor", ttlMinutes: 60 };
const record = { project, kind: "spec", key: "规范", content: "仅记录正文", expectedRevision: 0 } as const;
const create = { project, action: "create", key: "支付", title: "支付流程", expectedRevision: 0 } as const;
const claim = { project, action: "claim", key: create.key, session: "会话标识", expectedRevision: 1 } as const;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-admin-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  peer = new TeamService(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  peer.close();
  service.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function fails(code: TeamError["code"], fn: () => unknown) {
  expect(fn).toThrowError(expect.objectContaining({ name: "TeamError", code }));
}

function setup() {
  const admin = peer.adminRotate();
  service.addProject(project, "项目");
  const token = service.addMember(member);
  service.grant(project, member, "editor");
  return { admin, token };
}

function archives() {
  return readdirSync(join(dir, "audit")).map(name => {
    expect(name).toMatch(/^[a-f0-9-]{36}\.json$/);
    return JSON.parse(readFileSync(join(dir, "audit", name), "utf8"));
  }).sort((a, b) => b.id - a.id);
}

function failPublish() {
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error(dir);
  });
}

it("管理员凭据默认禁用、作用域独立，跨连接轮换和撤销即时生效，重启后审计仍可逐条核验", () => {
  fails("unauthorized", () => service.adminOverview("a".repeat(43), {}));
  const { admin, token } = setup();
  expect(admin).toMatch(/^[A-Za-z0-9_-]{43}$/);
  fails("unauthorized", () => service.start(admin, { project }));
  fails("unauthorized", () => service.adminAction(token, { action: "member.revoke", member }));
  const rotated = peer.adminRotate();
  fails("unauthorized", () => service.adminOverview(admin, {}));
  service.adminRevoke();
  fails("unauthorized", () => peer.adminAction(rotated, invite));
  const restored = service.adminRotate();
  service.close();
  service = new TeamService(dir);
  const state = service.adminOverview(restored, {});
  expect(state.audit.items).toEqual(archives());
  expect(state.audit.items.map(a => a.action)).toEqual([
    "admin.rotate", "admin.revoke", "admin.rotate", "grant", "member.add", "project.add", "admin.rotate",
  ]);
  expect(state.audit.items.every(a => a.actor === "@host")).toBe(true);
  expect(service.authenticate(token)).toBe(member);
  const db = readFileSync(join(dir, "team.db"));
  for (const value of [token, admin, rotated, restored]) {
    expect(db.includes(value)).toBe(false);
    expect(JSON.stringify(state)).not.toContain(value);
    expect(JSON.stringify(state)).not.toContain(createHash("sha256").update(value).digest("hex"));
  }
});

it("审计区分主机、网页、受邀人，严格禁止网页签发令牌、修改角色枚举或冒名", () => {
  const admin = service.adminRotate();
  const add = { action: "project.add", project, name: "项目" };
  const act = (input: object) => peer.adminAction(admin, input);
  expect(act(add)).toEqual({ ok: true });
  fails("conflict", () => act(add));
  for (const bad of [
    { ...add, actor: "@host" }, { ...invite, role: "admin" }, { ...invite, ttlMinutes: 0 },
    { action: "member.add", member }, { action: "member.rotate", member }, { action: "admin.rotate" },
    { action: "admin.revoke" }, { action: "grant", project, member, role: "owner" },
  ]) fails("invalid", () => act(bad));
  for (const bad of [{ project: "../" }, { before: -1 }, { taskOffset: 0.5 }, { actor: "@root" }, { limit: 50 }]) {
    fails("invalid", () => peer.adminOverview(admin, bad));
  }
  const first = act(invite).invite!;
  act({ action: "invite.revoke", id: first.id });
  fails("invalid", () => service.inviteRedeem(first.code));
  const second = act(invite).invite!;
  const { token } = service.inviteRedeem(second.code);
  act({ action: "grant", project, member, role: "reader", expectedRole: "editor", expectedGrant: service.adminOverview(admin, {}).grants[0].grantVersion });
  expect(service.start(token, { project }).role).toBe("reader");
  act({ action: "ungrant", project, member, expectedRole: "reader", expectedGrant: service.adminOverview(admin, {}).grants[0].grantVersion });
  act({ action: "member.revoke", member });
  expect(service.authenticate(token)).toBeNull();
  const state = service.adminOverview(admin, {});
  expect(state.invitations).toEqual(service.inviteList());
  expect(state.members).toEqual([{ member, active: false }]);
  expect(state.grants).toEqual([]);
  expect(state.audit.items).toEqual(archives());
  expect(state.audit.items).toContainEqual(expect.objectContaining({
    action: "invite.redeem", actor: member, target: member, project, role: "editor",
  }));
  expect(peer.adminOverview(admin, { project, actor: "@admin" }).audit.items.map(a => a.action)).toEqual([
    "ungrant", "grant", "invite.create", "invite.revoke", "invite.create", "project.add",
  ]);
  for (const secret of [first.code, second.code, token]) {
    expect(JSON.stringify(state)).not.toContain(secret);
    expect(JSON.stringify(state)).not.toContain(createHash("sha256").update(secret).digest("hex"));
  }
});

it("以最新版统计共享记录和有效记忆，隐藏私有记忆键、正文、来源、租约与会话", () => {
  const { admin, token } = setup();
  service.addProject("other", "其他");
  service.publish(token, record);
  service.publish(token, { ...record, expectedRevision: 1 });
  service.publish(token, { ...record, kind: "handoff" });
  const memory = { project, scope: "project", key: "约定", content: "记忆正文", source: "机密来源", expectedRevision: 0 } as const;
  service.memoryWrite(token, memory);
  service.memoryWrite(token, { ...memory, scope: "personal", key: "私密键" });
  service.memoryWrite(token, { ...memory, scope: "feature", feature: "支付" });
  service.memoryWrite(token, { ...memory, key: "已过期", expiresAt: "2000-01-01T00:00:00Z" });
  service.memoryWrite(token, { ...memory, key: "已撤销" });
  service.memoryWrite(token, { ...memory, key: "已撤销", expectedRevision: 1, invalidate: true, reason: "不再使用" });
  service.taskWrite(token, create);
  const { lease } = service.taskWrite(token, claim);
  const state = peer.adminOverview(admin, { project });
  expect(state.projects).toMatchObject([
    { project, memberCount: 1, recordCount: 2, memoryCount: 2 },
    { project: "other", memberCount: 0, recordCount: 0, memoryCount: 0 },
  ]);
  expect(state.audit.items).toContainEqual(expect.objectContaining({ action: "record.publish", revision: 2, target: "规范" }));
  expect(state.audit.items).toContainEqual(expect.objectContaining({ action: "memory.invalidate", revision: 2, target: "已撤销" }));
  expect(peer.adminOverview(admin, {}).audit.items).toEqual(archives());
  const text = JSON.stringify([state, archives()]);
  for (const sensitive of ["私密键", memory.source, memory.content, record.content, claim.session, lease!,
    createHash("sha256").update(lease!).digest("hex")]) expect(text).not.toContain(sensitive);
});

it("聚合与任务页共同反映动态依赖、租约到期、待接手和目标失权", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  const { admin, token } = setup();
  service.addMember("bob");
  service.grant(project, "bob", "editor");
  service.taskWrite(token, create);
  service.taskWrite(token, { ...create, key: "依赖方", dependsOn: [create.key] });
  const first = service.taskWrite(token, { ...claim, ttlSeconds: 30 });
  const check = (todo: number, blocked: number, active: number, handoff: number, done: number) => {
    const state = peer.adminOverview(admin, { project });
    expect(state.projects[0].tasks).toEqual({ todo, blocked, active, handoff, done });
    expect(state.tasks.items.map(t => t.state)).toEqual(service.taskList(token, { project }).items.map(t => t.state));
  };
  check(0, 1, 1, 0, 0);
  vi.setSystemTime(new Date(first.expiresAt!));
  check(1, 1, 0, 0, 0);
  const second = service.taskWrite(token, { ...claim, expectedRevision: 2 });
  service.taskWrite(token, { project, key: create.key, action: "handoff", to: "bob",
    progress: "交接", expectedRevision: 3, lease: second.lease });
  check(0, 1, 0, 1, 0);
  peer.adminAction(admin, { action: "member.revoke", member: "bob" });
  check(1, 1, 0, 0, 0);
  expect(service.taskEvents(token, { project, after: 5 }).items).toMatchObject([
    { action: "release", author: "@admin", key: create.key, revision: 5, state: "todo", progress: "交接" },
  ]);
  expect(peer.adminOverview(admin, { project, actor: "@admin" }).audit.items).toMatchObject([
    { action: "task.release", target: create.key, revision: 5 },
  ]);
  const third = service.taskWrite(token, { ...claim, expectedRevision: 5 });
  service.taskWrite(token, { project, key: create.key, action: "complete", expectedRevision: 6, lease: third.lease });
  check(1, 0, 0, 0, 1);
  expect(peer.adminOverview(admin, {}).audit.items).toEqual(archives());
});

it("按项目、操作者和排他游标翻页，后续新写入不重复旧审计，任务独立分页", () => {
  const { admin, token } = setup();
  for (let i = 0; i < 28; i++) service.taskWrite(token, { ...create, key: "task-" + i });
  const filter = { project, actor: member };
  const first = peer.adminOverview(admin, filter);
  expect(first.audit.items).toHaveLength(25);
  expect(first.tasks.items).toHaveLength(20);
  expect(first.tasks.nextOffset).toBe(20);
  expect(peer.adminOverview(admin, {}).tasks).toEqual({ items: [], nextOffset: null });
  const tasks = peer.adminOverview(admin, { project, taskOffset: 20 }).tasks;
  expect(tasks.items).toHaveLength(8);
  expect(tasks.nextOffset).toBeNull();
  service.taskWrite(token, create);
  const tail = peer.adminOverview(admin, { ...filter, before: first.audit.nextBefore! });
  expect(tail.audit.nextBefore).toBeNull();
  expect([...first.audit.items, ...tail.audit.items]).toEqual(archives().filter(a => a.actor === member).slice(1));
});

it("审计发布失败回滚管理员和成员令牌、授权、邀请、业务数据及所有文件", () => {
  const { admin, token } = setup();
  service.taskWrite(token, create);
  const { lease } = service.taskWrite(token, claim);
  const before = archives();
  const taskFiles = readdirSync(join(dir, "tasks"));
  for (const write of [
    () => peer.adminRotate(), () => peer.adminRevoke(), () => peer.rotate(member),
    () => peer.adminAction(admin, { action: "grant", project, member, role: "reader", expectedRole: "editor", expectedGrant: service.adminOverview(admin, {}).grants[0].grantVersion }),
    () => peer.adminAction(admin, { ...invite, member: "bob" }),
    () => peer.publish(token, record),
    () => peer.taskWrite(token, { action: "complete", project, key: create.key, expectedRevision: 2, lease }),
  ]) {
    failPublish();
    fails("internal", write);
    expect(archives()).toEqual(before);
  }
  expect(service.adminOverview(admin, {}).audit.items).toEqual(before);
  expect(service.start(token, { project }).role).toBe("editor");
  expect(service.inviteList()).toEqual([]);
  expect(service.context(token, { project }).items).toEqual([]);
  expect(readdirSync(dir).sort()).toEqual(["audit", "tasks", "team.db"]);
  expect(readdirSync(join(dir, "tasks"))).toEqual(taskFiles);
  expect(service.taskWrite(token, { action: "complete", project, key: create.key, expectedRevision: 2, lease }).state).toBe("done");
});

it("普通任务、共享记录、记忆和提案拒绝成员令牌与摘要，拒绝时不留事件、游标或文件", () => {
  const { token } = setup();
  const state = () => ({
    tasks: peer.taskEvents(token, { project }), changes: peer.changes(token, { project }),
    files: readdirSync(dir, { recursive: true }).sort(), audit: archives(),
  });
  service.taskWrite(token, create);
  const before = state();
  for (const secret of [token, createHash("sha256").update(token).digest("hex")]) {
    for (const patch of [{ title: secret }, { key: secret }, { dependsOn: [secret] }])
      fails("invalid", () => service.taskWrite(token, { ...create, ...patch }));
    for (const patch of [{ session: "client-" + secret }, { scope: ["app/" + secret] }])
      fails("invalid", () => service.taskWrite(token, { ...claim, ...patch }));
    for (const patch of [{ content: "贴入" + secret }, { key: secret }]) {
      fails("invalid", () => service.publish(token, { ...record, kind: "progress", ...patch }));
      fails("invalid", () => service.propose(token, { project, key: "workflow", content: "规范", expectedRevision: 0, ...patch }));
    }
    for (const field of ["key", "feature", "content", "source", "reason"]) {
      fails("invalid", () => service.memoryWrite(token, { project, key: "data", scope: "feature", feature: "cart",
        content: "body", source: "docs", expectedRevision: 0, [field]: "prefix-" + secret }));
    }
  }
  expect(state()).toEqual(before);
  expect(service.context(token, { project }).items).toEqual([]);
  expect(service.memorySearch(token, { project }).items).toEqual([]);
  const { lease } = service.taskWrite(token, claim);
  const held = state();
  fails("invalid", () => service.taskWrite(token, { project, key: claim.key, action: "progress", expectedRevision: 2,
    lease, progress: "value " + token }));
  expect(state()).toEqual(held);
  expect(peer.taskList(token, { project }).items[0].revision).toBe(2);
});
