import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamError, TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, service: TeamService, peer: TeamService;
const project = "atlas";
const invite = { project, member: "alice", role: "reader", ttlMinutes: 60 } as const;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-invite-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  service.addProject(project, "测试项目");
  service.addProject("other", "其他项目");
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

function unavailable(code: string) {
  for (const fn of [() => service.invitePreview(code), () => peer.inviteRedeem(code)]) {
    expect(fn).toThrowError(new TeamError("invalid"));
  }
}

function files() {
  return readdirSync(join(dir, "invitations")).map(name => {
    expect(name).toMatch(/^[a-f0-9-]{36}\.json$/);
    return JSON.parse(readFileSync(join(dir, "invitations", name), "utf8"));
  });
}

it("跨连接预览不消耗凭证，重启后仅可按原授权兑换一次，库只存摘要，事件无凭据", () => {
  const { code, ...preview } = service.inviteCreate(invite);
  expect(code).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  expect(service.authenticate(code)).toBeNull();
  expect(peer.invitePreview(code)).toEqual(preview);
  expect(peer.inviteList()).toEqual([{ ...preview, status: "pending" }]);
  expect(service.access().members).toEqual([]);
  fails("conflict", () => peer.inviteCreate({ ...invite, project: "other", role: "editor" }));
  expect(files()).toEqual([{ ...preview, action: "create", createdAt: expect.any(String) }]);
  service.close();
  service = new TeamService(dir);
  const { token, ...grant } = service.inviteRedeem(code);
  expect(grant).toEqual({ project, member: "alice", role: "reader" });
  expect(token).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  expect(peer.projects(token)).toEqual([{ project, name: "测试项目", role: "reader" }]);
  fails("forbidden", () => peer.start(token, { project: "other" }));
  fails("forbidden", () => peer.publish(token, { project, kind: "spec", key: "规范", expectedRevision: 0, content: "测试" }));
  unavailable(code);
  unavailable(token);
  fails("invalid", () => peer.inviteRevoke(preview.id));
  expect(peer.inviteList()).toEqual([{ ...preview, status: "redeemed" }]);
  expect(files()).toHaveLength(2);
  expect(files()).toContainEqual({ ...preview, action: "redeem", createdAt: expect.any(String) });
  const serialized = JSON.stringify([files(), peer.inviteList(), peer.start(token, { project })]);
  const db = readFileSync(join(dir, "team.db"));
  for (const secret of [token, code]) {
    const hash = createHash("sha256").update(secret).digest("hex");
    expect(db.includes(secret)).toBe(false);
    expect(db.includes(hash)).toBe(true);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(hash);
  }
});

it("到期边界或管理员撤销立即使链接失效，原成员名可重新邀请，旧凭据始终无效", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  const first = service.inviteCreate({ ...invite, ttlMinutes: 1 });
  expect(first.expiresAt).toBe("2030-01-01T00:01:00.000Z");
  vi.setSystemTime(Date.parse(first.expiresAt) - 1);
  expect(peer.invitePreview(first.code).id).toBe(first.id);
  vi.setSystemTime(Date.parse(first.expiresAt));
  unavailable(first.code);
  const second = service.inviteCreate(invite);
  peer.inviteRevoke(second.id);
  unavailable(second.code);
  fails("invalid", () => service.inviteRevoke(second.id));
  const third = peer.inviteCreate({ ...invite, ttlMinutes: 10080, role: "editor" });
  expect(new Set([first.code, second.code, third.code]).size).toBe(3);
  unavailable(first.code);
  unavailable(second.code);
  expect(service.inviteList().map(i => i.status)).toEqual(["pending", "revoked", "expired"]);
  expect(files()).toContainEqual({ id: second.id, member: "alice", project, role: "reader",
    action: "revoke", expiresAt: second.expiresAt, createdAt: first.expiresAt });
  expect(service.inviteRedeem(third.code).role).toBe("editor");
  expect(files()).toHaveLength(5);
});

it("手工建号与兑换竞态不会覆盖既有成员、令牌或权限，已撤销的成员名也不可复用", () => {
  const { code } = service.inviteCreate(invite);
  expect(service.invitePreview(code).member).toBe("alice");
  const original = peer.addMember("alice");
  peer.grant("other", "alice", "editor");
  unavailable(code);
  expect(service.inviteList()[0].status).toBe("conflict");
  expect(service.projects(original)).toEqual([{ project: "other", name: "其他项目", role: "editor" }]);
  peer.revoke("alice");
  unavailable(code);
  fails("conflict", () => service.inviteCreate(invite));
  expect(service.access().members).toEqual([{ member: "alice", active: false }]);
  expect(files()).toHaveLength(1);
});

it("任一管理事件归档发布后异常，回滚邀请、凭证、成员与授权，旧链接仍按原状态可用", () => {
  const publish = StagedFiles.prototype.publish;
  function failNext() {
    vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
      publish.call(this);
      throw new Error(dir);
    });
  }
  failNext();
  fails("internal", () => service.inviteCreate(invite));
  expect(service.inviteList()).toEqual([]);
  expect(readdirSync(dir).sort()).toEqual(["audit", "team.db"]);
  const { code, ...preview } = service.inviteCreate(invite);
  failNext();
  fails("internal", () => peer.inviteRevoke(preview.id));
  expect(service.invitePreview(code)).toEqual(preview);
  failNext();
  fails("internal", () => service.inviteRedeem(code));
  expect(peer.access()).toMatchObject({ members: [], grants: [] });
  expect(peer.invitePreview(code)).toEqual(preview);
  expect(files()).toHaveLength(1);
  const { token } = peer.inviteRedeem(code);
  expect(service.authenticate(token)).toBe("alice");
  expect(files()).toHaveLength(2);
});

it("邀请字段、角色、有效期、标识和格式严格校验，拒绝越界或伪造参数", () => {
  for (const change of [
    { project: "missing" }, { member: "../x" }, { member: "a".repeat(65) }, { role: "owner" as never },
    { ttlMinutes: 0 }, { ttlMinutes: 1.1 }, { ttlMinutes: 10081 }, { code: "x" }, { id: "x" },
  ]) fails("invalid", () => service.inviteCreate({ ...invite, ...change }));
  for (const code of ["", "a".repeat(42), "*".repeat(43), "x".repeat(43), "x".repeat(44)]) unavailable(code);
  fails("invalid", () => service.inviteRevoke("x"));
  expect(service.inviteList()).toEqual([]);
  expect(readdirSync(dir).sort()).toEqual(["audit", "team.db"]);
});

it("接入快照按功能收窄进度、交接、任务及记忆，保留项目规范决策，绝不包含本人的个人记忆", () => {
  const { token } = service.inviteRedeem(service.inviteCreate({ ...invite, role: "editor" }).code);
  expect(service.start(token, { project }).cursor).toBe(0);
  const feature = "支付";
  const memory = { project, key: "说明", content: "项目层", source: "ADR-1", expectedRevision: 0 };
  const shared = service.memoryWrite(token, { ...memory, scope: "project" });
  const local = service.memoryWrite(token, { ...memory, scope: "feature", feature, content: "功能层" });
  service.memoryWrite(token, { ...memory, scope: "feature", feature: "其他", content: "不可见" });
  service.memoryWrite(token, { ...memory, scope: "personal", content: "私人笔记" });
  service.memoryWrite(token, { ...memory, key: "旧", scope: "project", expiresAt: "2000-01-01T00:00:00Z" });
  service.memoryWrite(token, { ...memory, key: "旧", scope: "feature", feature });
  service.memoryWrite(token, { project, key: "旧", scope: "feature", feature, invalidate: true, reason: "失效", expectedRevision: 1 });
  for (const key of [feature, "其他"]) {
    for (const kind of ["spec", "decision", "progress", "handoff"] as const) {
      service.publish(token, { project, key, kind, content: kind, expectedRevision: 0 });
    }
    service.taskWrite(token, { project, key, title: "任务", action: "create", expectedRevision: 0 });
  }
  const { lease } = service.taskWrite(token, { project, key: feature, action: "claim", session: "A", expectedRevision: 1 });
  const snapshot = peer.start(token, { project, feature });
  expect(snapshot).toMatchObject({ project, member: "alice", name: "测试项目", role: "editor", cursor: 3,
    memories: { items: [shared] }, featureMemories: { items: [local] }, asOf: expect.any(String) });
  expect(snapshot.specs).toEqual(service.context(token, { project, kind: "spec" }));
  expect(snapshot.decisions).toEqual(service.context(token, { project, kind: "decision" }));
  for (const page of [snapshot.progress, snapshot.handoffs, snapshot.tasks]) {
    expect(page.items.map(row => row.key)).toEqual([feature]);
  }
  expect(JSON.stringify(snapshot)).not.toContain(lease);
  expect(JSON.stringify(snapshot)).not.toContain("私人笔记");
  const all = peer.start(token, { project });
  expect(all.featureMemories).toEqual({ items: [], nextOffset: null });
  expect(all.memories.items).toEqual([shared]);
  expect(all.tasks.items).toHaveLength(2);
  service.taskWrite(token, { project, key: feature, action: "release", expectedRevision: 2, lease });
  expect(peer.taskEvents(token, { project, after: snapshot.cursor }).items.map(t => t.action)).toEqual(["release"]);
  service.grant(project, "alice", "reader");
  expect(peer.start(token, { project }).role).toBe("reader");
  service.ungrant(project, "alice");
  fails("forbidden", () => peer.start(token, { project }));
  service.revoke("alice");
  fails("unauthorized", () => peer.start(token, { project }));
});

it("接入各类只读最近五条，后续分页与原查询衔接", () => {
  const token = service.addMember("a");
  service.grant(project, "a", "editor");
  for (let i = 1; i <= 6; i++) {
    const base = { project, key: "k" + i, expectedRevision: 0 };
    service.taskWrite(token, { ...base, title: "任务", action: "create" });
    service.memoryWrite(token, { ...base, content: "内容", source: "来源", scope: "project" });
    service.publish(token, { ...base, content: "内容", kind: "spec" });
  }
  const { specs, memories, tasks } = peer.start(token, { project });
  for (const page of [specs, memories, tasks]) {
    expect(page.items.map(t => t.key)).toEqual(["k6", "k5", "k4", "k3", "k2"]);
    expect(page.nextOffset).toBe(5);
  }
  expect(peer.taskList(token, { project, offset: tasks.nextOffset! }).items[0].key).toBe("k1");
  for (const change of [{ feature: "a\nb" }, { member: "a" }, { scope: "personal" }, { limit: 100 }]) {
    fails("invalid", () => peer.start(token, { project, ...change }));
  }
});
