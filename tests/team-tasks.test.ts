import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamError, TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, service: TeamService, peer: TeamService, alice: string, bob: string;
const project = "atlas", other = "other", task = { project, key: "支付" };
const create = { ...task, action: "create", expectedRevision: 0, title: "支付回归" } as const;
const claim = { ...task, action: "claim", expectedRevision: 1, session: "desktop" } as const;
const complete = { ...task, action: "complete", expectedRevision: 2 } as const;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-tasks-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  service.addProject(project, "项目");
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  for (const member of ["alice", "bob"]) service.grant(project, member, "editor");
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

function fails(code: TeamError["code"], action: () => unknown) {
  expect(action).toThrowError(expect.objectContaining({ name: "TeamError", code }));
}

function addOtherProject() {
  service.addProject(other, "其他");
  for (const member of ["alice", "bob"]) service.grant(other, member, "editor");
}

function failPublish(secret = "") {
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error(dir + secret);
  });
}

function archives() {
  return readdirSync(join(dir, "tasks")).map(name => {
    expect(name).toMatch(/^[a-f0-9-]{36}\.json$/);
    return JSON.parse(readFileSync(join(dir, "tasks", name), "utf8"));
  }).sort((a, b) => a.cursor - b.cursor);
}

it("跨连接 CAS，重启后仍可续租，租约和摘要不进入公开事件、列表或归档", () => {
  service.taskWrite(alice, create);
  fails("conflict", () => peer.taskWrite(bob, create));
  const { lease, ...active } = service.taskWrite(alice, claim);
  expect(lease).toMatch(/^[A-Za-z0-9_-]{43}$/);
  fails("conflict", () => peer.taskWrite(bob, claim));
  fails("conflict", () => peer.taskWrite(bob, { ...claim, expectedRevision: 2 }));
  fails("conflict", () => peer.taskWrite(bob, { ...complete, lease }));
  fails("conflict", () => peer.taskWrite(alice, { ...complete, lease: "forged" }));
  service.close();
  service = new TeamService(dir);
  expect(service.taskList(alice, task).items).toEqual([active]);
  const renewed = service.taskWrite(alice, { ...complete, action: "renew", lease, ttlSeconds: 3600 });
  fails("conflict", () => peer.taskWrite(alice, { ...complete, lease }));
  const digest = createHash("sha256").update(lease!).digest("hex");
  for (const secret of [lease, digest]) {
    fails("invalid", () => peer.taskWrite(alice, { ...complete, action: "progress", lease,
      expectedRevision: 3, progress: "误贴 " + secret }));
  }
  const updated = peer.taskWrite(alice, { ...complete, action: "progress", lease, expectedRevision: 3, progress: "已测 🌱" });
  expect(updated.expiresAt).toBe(renewed.expiresAt);
  const done = peer.taskWrite(alice, { ...complete, lease, expectedRevision: 4 });
  expect(done).toMatchObject({ revision: 5, state: "done", progress: "已测 🌱" });
  fails("conflict", () => peer.taskWrite(bob, { ...claim, expectedRevision: 5 }));
  const { items } = service.taskEvents(bob, { project });
  expect(items.map(e => e.action)).toEqual(["create", "claim", "renew", "progress", "complete"]);
  expect(archives()).toEqual(items);
  const publicData = JSON.stringify([items, active, renewed, updated, done, service.taskList(bob, task)]);
  for (const secret of [lease!, digest, alice, bob]) expect(publicData).not.toContain(secret);
  expect(publicData).not.toMatch(/"lease[^"]*":/i);
  expect(readFileSync(join(dir, "team.db")).includes(lease!)).toBe(false);
});

it("到期边界按服务端时间判定，原持有人不能续租或凭过期租约操作重领的任务", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  service.taskWrite(alice, create);
  const { lease, expiresAt } = service.taskWrite(alice, { ...claim, ttlSeconds: 30 });
  expect(expiresAt).toBe("2030-01-01T00:00:30.000Z");
  vi.setSystemTime(Date.parse(expiresAt!) - 1);
  fails("conflict", () => peer.taskWrite(bob, { ...claim, expectedRevision: 2 }));
  vi.setSystemTime(Date.parse(expiresAt!));
  fails("conflict", () => service.taskWrite(alice, { ...complete, action: "renew", lease }));
  const [idle] = peer.taskList(bob, task).items;
  expect(idle.state).toBe("todo");
  for (const field of ["session", "expiresAt", "owner"]) expect(idle).not.toHaveProperty(field);
  const next = peer.taskWrite(alice, { ...claim, expectedRevision: 2, session: "laptop" });
  expect(next.expiresAt).toBe("2030-01-01T00:15:30.000Z");
  expect(next.lease).not.toBe(lease);
  fails("conflict", () => service.taskWrite(alice, { ...complete, expectedRevision: 3, lease }));
  service.taskWrite(alice, { ...complete, expectedRevision: 3, lease: next.lease, action: "release" });
  expect(peer.taskWrite(bob, { ...claim, expectedRevision: 4 }).owner).toBe("bob");
  expect(archives()).toEqual(peer.taskEvents(alice, { project }).items);
});

it.each(["revoke", "reader", "ungrant"])("%s 失权后从快照游标读到释放，恢复授权也不能复活旧租约", change => {
  service.taskWrite(bob, create);
  const { lease } = service.taskWrite(alice, claim);
  const { cursor } = service.start(bob, { project });
  if (change === "revoke") {
    peer.revoke("alice");
    fails("unauthorized", () => service.taskWrite(alice, { ...complete, lease }));
    alice = peer.rotate("alice");
  } else {
    if (change === "reader") peer.grant(project, "alice", "reader");
    else peer.ungrant(project, "alice");
    fails("forbidden", () => service.taskWrite(alice, { ...complete, lease }));
    if (change === "reader") expect(service.taskList(alice, task).items[0].state).toBe("todo");
    else fails("forbidden", () => service.taskEvents(alice, { project }));
    peer.grant(project, "alice", "editor");
  }
  service.close();
  service = new TeamService(dir);
  const [free] = service.taskList(bob, task).items;
  expect(free).toEqual({ ...task, title: create.title, revision: 3, state: "todo", author: "@host",
    createdAt: expect.any(String), dependsOn: [], blockedBy: [] });
  const changes = service.taskEvents(bob, { project, after: cursor });
  expect(changes).toEqual({ items: [{ ...free, action: "release", cursor: cursor + 1, unblocked: [] }],
    nextCursor: cursor + 1, hasMore: false });
  expect(archives().slice(cursor)).toEqual(changes.items);
  fails("conflict", () => peer.taskWrite(bob, { ...claim, expectedRevision: 2 }));
  fails("conflict", () => service.taskWrite(alice, { ...complete, lease, expectedRevision: free.revision }));
  expect(peer.taskWrite(bob, { ...claim, expectedRevision: free.revision }).owner).toBe("bob");
  expect(archives()).toEqual(peer.taskEvents(alice, { project }).items);
});

it("交接只允许有效的其他编辑者，交接目标失权后其他人可立即接手", () => {
  service.taskWrite(alice, create);
  const { lease } = service.taskWrite(alice, claim);
  const handoff = { ...complete, lease, action: "handoff", progress: "请复测", to: "bob" } as const;
  peer.grant(project, "bob", "reader");
  for (const to of ["unknown", "alice", "bob"]) fails("invalid", () => service.taskWrite(alice, { ...handoff, to }));
  peer.grant(project, "bob", "editor");
  peer.revoke("bob");
  fails("invalid", () => service.taskWrite(alice, handoff));
  bob = peer.rotate("bob");
  const waiting = service.taskWrite(alice, handoff);
  expect(peer.taskList(bob, task).items).toEqual([waiting]);
  const reclaim = { ...claim, expectedRevision: 3 };
  fails("conflict", () => service.taskWrite(alice, reclaim));
  const { cursor } = service.start(alice, { project });
  peer.ungrant(project, "bob");
  peer.grant(project, "bob", "editor");
  const [free] = service.taskList(alice, task).items;
  expect(free.state).toBe("todo");
  expect(free).not.toHaveProperty("to");
  expect(service.taskEvents(alice, { project, after: cursor }).items).toEqual([
    { ...free, action: "release", author: "@host", revision: 4, cursor: cursor + 1, unblocked: [] },
  ]);
  const next = service.taskWrite(alice, { ...reclaim, expectedRevision: free.revision });
  expect(next.progress).toBe(handoff.progress);
  expect(next.lease).not.toBe(lease);
  expect(archives()).toEqual(service.taskEvents(alice, { project }).items);
});

it("项目降权只释放有效指派，重复操作与到期租约不发事件，旧租约彻底失效", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  addOtherProject();
  service.taskWrite(alice, { ...create, project: other });
  const outside = service.taskWrite(alice, { ...claim, project: other });
  service.taskWrite(alice, create);
  const expired = service.taskWrite(alice, { ...claim, ttlSeconds: 30 });
  service.taskWrite(bob, { ...create, key: "其他人" });
  const kept = service.taskWrite(bob, { ...claim, key: "其他人" });
  service.taskWrite(bob, { ...create, key: "交接" });
  const outgoing = service.taskWrite(bob, { ...claim, key: "交接" });
  service.taskWrite(bob, { ...complete, key: "交接", action: "handoff", to: "alice",
    lease: outgoing.lease, progress: "已核对" });
  const { cursor } = service.start(bob, { project });
  vi.setSystemTime(Date.parse(expired.expiresAt!));
  peer.grant(project, "alice", "editor");
  expect(service.start(bob, { project }).cursor).toBe(cursor);
  peer.grant(project, "alice", "reader");
  peer.grant(project, "alice", "reader");
  peer.ungrant(project, "alice");
  peer.grant(project, "alice", "editor");
  expect(service.taskEvents(bob, { project, after: cursor }).items).toMatchObject([
    { project, key: "交接", action: "release", revision: 4, progress: "已核对", state: "todo" },
  ]);
  expect(service.start(bob, { project: other }).cursor).toBe(2);
  // 即使时钟回拨到过期之前，也不能恢复已清除的指派和租约。
  vi.setSystemTime(Date.parse(expired.expiresAt!) - 1);
  fails("conflict", () => service.taskWrite(alice, { ...complete, lease: expired.lease }));
  expect(service.taskWrite(alice, { ...complete, project: other, lease: outside.lease }).state).toBe("done");
  expect(service.taskWrite(bob, { ...complete, key: kept.key, lease: kept.lease }).state).toBe("done");
  expect(archives().filter(e => e.project === project)).toEqual(service.taskEvents(bob, { project }).items);
});

it("全局撤销按项目分别推进游标，多任务释放可分页，失败回滚后重试不跳号", () => {
  addOtherProject();
  const projects = [project, other];
  service.taskWrite(bob, { ...create, project: other });
  for (const project of projects) {
    for (const key of ["a", "b"]) {
      service.taskWrite(alice, { ...create, project, key });
      service.taskWrite(alice, { ...claim, project, key });
    }
  }
  const before = archives();
  const snapshots = projects.map(project => service.start(bob, { project }));
  failPublish();
  fails("internal", () => peer.revoke("alice"));
  expect(archives()).toEqual(before);
  for (const { project, cursor, tasks } of snapshots) {
    expect(service.start(alice, { project })).toMatchObject({ cursor, tasks });
  }
  peer.revoke("alice");
  peer.revoke("alice");
  for (const { project, cursor } of snapshots) {
    const first = service.taskEvents(bob, { project, after: cursor, limit: 1 });
    expect(first).toMatchObject({ nextCursor: cursor + 1, hasMore: true,
      items: [{ project, key: "a", action: "release", revision: 3, cursor: cursor + 1 }] });
    const second = service.taskEvents(bob, { project, after: first.nextCursor });
    expect(second).toMatchObject({ nextCursor: cursor + 2, hasMore: false,
      items: [{ project, key: "b", action: "release", revision: 3, cursor: cursor + 2 }] });
    expect(archives().filter(e => e.project === project)).toEqual(service.taskEvents(bob, { project }).items);
  }
});

it("多依赖只在最后一项完成时解除阻塞，任务及事件分页不串项目", () => {
  service.addProject("other", "另一个项目");
  service.grant("other", "alice", "editor");
  service.taskWrite(alice, { ...create, project: "other", key: "外部" });
  fails("invalid", () => service.taskWrite(alice, { ...create, dependsOn: ["外部"] }));
  fails("forbidden", () => peer.taskList(bob, { project: "other" }));
  fails("forbidden", () => peer.taskEvents(bob, { project: "other" }));
  for (const key of ["a", "b"]) service.taskWrite(alice, { ...create, key });
  const blocked = service.taskWrite(alice, { ...create, dependsOn: ["b", "a"] });
  expect(blocked.blockedBy).toEqual(["b", "a"]);
  expect(peer.taskList(bob, { project, limit: 1 })).toEqual({ items: [blocked], nextOffset: 1 });
  expect(peer.taskList(bob, { project, limit: 2, offset: 1 }).items.map(t => t.key)).toEqual(["b", "a"]);
  for (const key of ["a", "b"]) {
    fails("conflict", () => service.taskWrite(alice, claim));
    const { lease } = peer.taskWrite(bob, { ...claim, key });
    peer.taskWrite(bob, { ...complete, key, lease });
    expect(service.taskList(alice, task).items[0].blockedBy).toEqual(key === "a" ? ["b"] : []);
  }
  const first = service.taskEvents(alice, { project, limit: 5 });
  expect(first.items[4].unblocked).toEqual([]);
  expect(first).toMatchObject({ nextCursor: 5, hasMore: true });
  const tail = service.taskEvents(alice, { project, after: first.nextCursor });
  expect(tail.items[1].unblocked).toEqual([task.key]);
  expect(tail).toMatchObject({ nextCursor: 7, hasMore: false });
  expect(service.taskEvents(alice, { project: "other" }).nextCursor).toBe(1);
  expect(service.taskWrite(alice, claim).state).toBe("active");
  expect(service.taskWrite(alice, { ...create, key: "完工后", dependsOn: ["b"] }).state).toBe("todo");
});

it("发布异常回滚事件、当前投影与租约，重试不跳号", () => {
  service.taskWrite(alice, create);
  const { lease } = service.taskWrite(alice, claim);
  failPublish(lease);
  fails("internal", () => peer.taskWrite(alice, { ...complete, lease }));
  expect(service.taskList(alice, task).items[0]).toMatchObject({ state: "active", revision: 2 });
  expect(archives()).toHaveLength(2);
  expect(archives()).toEqual(service.taskEvents(bob, { project }).items);
  expect(service.taskWrite(alice, { ...complete, lease }).state).toBe("done");
  expect(archives()).toEqual(peer.taskEvents(bob, { project }).items);
  expect(archives()[2].cursor).toBe(3);
});

it("拒绝未知字段、动作混用、重复依赖、自依赖和越界输入", () => {
  for (const change of [
    { title: " " }, { title: "x".repeat(257) }, { key: "\0" }, { expectedRevision: 1 }, { session: "x" },
    { ttlSeconds: 30 }, { lease: "x" }, { progress: "x" }, { to: "alice" }, { cursor: 1 },
    { dependsOn: [task.key] }, { dependsOn: ["a", "a"] }, { dependsOn: Array.from({ length: 33 }, (_, i) => String(i)) },
  ]) fails("invalid", () => service.taskWrite(alice, { ...create, ...change }));
  for (const change of [{ dependsOn: [] }, { ttlSeconds: 30.5 }, { session: "\n" }, { lease: "x" }]) {
    fails("invalid", () => service.taskWrite(alice, { ...claim, ...change }));
  }
  fails("invalid", () => service.taskWrite(alice, { ...complete, action: "handoff", lease: "x", to: "bob" }));
  fails("invalid", () => service.taskWrite(alice, { ...complete, action: "progress", lease: "x" }));
  expect(service.taskEvents(alice, { project }).items).toEqual([]);
  expect(readdirSync(dir).sort()).toEqual(["audit", "team.db"]);
});

it("限制单任务直接后继数量，完成事件一次列出全部解锁任务", () => {
  service.taskWrite(alice, create);
  const keys = Array.from({ length: 128 }, (_, i) => "child-" + i);
  for (const key of keys) peer.taskWrite(bob, { ...create, key, dependsOn: [task.key] });
  fails("invalid", () => service.taskWrite(alice, { ...create, key: "overflow", dependsOn: [task.key] }));
  const { lease } = service.taskWrite(alice, claim);
  service.taskWrite(alice, { ...complete, lease });
  const { items, nextCursor } = peer.taskEvents(bob, { project, after: 130 });
  expect(nextCursor).toBe(131);
  expect(items[0].unblocked).toEqual(keys.sort());
  expect(archives()[130]).toEqual(items[0]);
});
