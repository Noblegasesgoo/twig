import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamError, TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let root: string, dir: string, service: TeamService, alice: string, bob: string;
const project = "atlas";
const entry = { project, scope: "project", key: "退款流程" } as const;
const personal = { ...entry, scope: "personal" } as const;
const initial = { ...entry, content: "客服确认\n再退款 🌱", source: "ADR-42 第三条", expectedRevision: 0 };

function fails(code: TeamError["code"], action: () => unknown) {
  expect(action).toThrowError(expect.objectContaining({ name: "TeamError", code }));
}

function files() {
  return readdirSync(join(dir, "memories")).map(name => {
    expect(name).toMatch(/^[0-9a-f-]{36}\.json$/);
    return JSON.parse(readFileSync(join(dir, "memories", name), "utf8"));
  });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-memory-")));
  dir = join(root, "team");
  vi.stubEnv("TWIG_HOME", join(root, "local"));
  service = new TeamService(dir);
  service.addProject(project, "项目");
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  for (const member of ["alice", "bob"]) service.grant(project, member, "editor");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  service.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("跨连接按版本追加，冲突不留文件，重启后从库逐条核对作者、出处和原文", () => {
  const peer = new TeamService(dir);
  try {
    const first = service.memoryWrite(alice, initial);
    expect(first).toEqual({ ...entry, content: initial.content, source: initial.source,
      author: "alice", revision: 1, createdAt: expect.any(String), status: "active" });
    expect(files()).toEqual([first]);
    fails("conflict", () => peer.memoryWrite(bob, initial));
    const change = { ...initial, content: "自动退款", source: "流程记录 2", reason: "已取消人工确认", expectedRevision: 1 };
    const second = peer.memoryWrite(bob, change);
    expect(second).toMatchObject({ author: "bob", revision: 2, content: change.content, source: change.source, reason: change.reason });
    fails("conflict", () => service.memoryWrite(alice, change));
    fails("conflict", () => service.memoryWrite(alice, { ...initial, expectedRevision: 3 }));
    service.close();
    service = new TeamService(dir);
    expect(service.memoryHistory(alice, { ...entry, limit: 1 })).toEqual({ items: [second], nextOffset: 1 });
    expect(service.memoryHistory(bob, { ...entry, limit: 1, offset: 1 })).toEqual({ items: [first], nextOffset: null });
    expect(service.memorySearch(alice, { project, query: "客服" }).items).toEqual([]);
    expect(service.memorySearch(alice, { project, query: "adr-42", includeInactive: true }).items).toEqual([]);
    expect(service.memorySearch(bob, { project }).items).toEqual([second]);
    expect(files().sort((a, b) => a.revision - b.revision)).toEqual([first, second]);
  } finally { peer.close(); }
});

it("同键在不同项目、功能和个人下独立计数，检索及历史均隔离，个人记录不会挤占他人分页", () => {
  service.addProject("other", "另一个项目");
  service.grant("other", "alice", "editor");
  const shared = service.memoryWrite(alice, initial);
  const f1 = service.memoryWrite(bob, { ...initial, scope: "feature", feature: "支付-1" });
  const f2 = service.memoryWrite(alice, { ...initial, scope: "feature", feature: "支付-2" });
  const mine = service.memoryWrite(alice, { ...initial, ...personal, content: "甲的笔记" });
  const theirs = service.memoryWrite(bob, { ...initial, ...personal, content: "乙的笔记" });
  const other = service.memoryWrite(alice, { ...initial, ...personal, project: "other" });
  expect(service.memorySearch(alice, { project, limit: 2 })).toEqual({ items: [mine, f2], nextOffset: 2 });
  expect(service.memorySearch(alice, { project, limit: 2, offset: 2 })).toEqual({ items: [f1, shared], nextOffset: null });
  expect(service.memorySearch(bob, { project, scope: "feature" }).items).toEqual([f2, f1]);
  expect(service.memorySearch(bob, { project, feature: "支付-1" }).items).toEqual([f1]);
  expect(service.memoryHistory(bob, { ...entry, scope: "feature", feature: "支付-2" }).items).toEqual([f2]);
  expect(service.memoryHistory(bob, personal).items).toEqual([theirs]);
  expect(service.memoryHistory(alice, personal).items).toEqual([mine]);
  expect(service.memoryHistory(alice, { ...personal, project: "other" }).items).toEqual([other]);
  service.memoryWrite(alice, { ...personal, expectedRevision: 1, invalidate: true, reason: "不再使用" });
  expect(service.memorySearch(bob, { project, query: "甲的笔记", includeInactive: true }).items).toEqual([]);
  expect(service.memorySearch(bob, { project, scope: "personal" }).items).toEqual([theirs]);
  expect(service.context(alice, { project }).items).toEqual([]);
  expect(files()).toHaveLength(7);
});

it("功能标识按字面值分项目存储，路径片段不参与归档命名", () => {
  service.addProject("other", "另一个项目");
  service.grant("other", "alice", "editor");
  const feature = "../../" + "x".repeat(122);
  const identity = { ...entry, scope: "feature", feature } as const;
  const first = service.memoryWrite(alice, { ...initial, ...identity });
  const other = service.memoryWrite(alice, { ...initial, ...identity, project: "other" });
  service.close();
  service = new TeamService(dir);
  expect(service.memoryHistory(bob, identity).items).toEqual([first]);
  expect(service.memorySearch(alice, { project: "other", feature }).items).toEqual([other]);
  expect(service.start(bob, { project, feature }).featureMemories.items).toEqual([first]);
  const archived = files();
  expect(archived).toHaveLength(2);
  expect(archived).toEqual(expect.arrayContaining([first, other]));
  expect(readdirSync(root)).toEqual(["team"]);
});

it("三种操作都按当前令牌和项目鉴权，降权后可读但不能写自己的记忆", () => {
  const mine = service.memoryWrite(alice, { ...initial, ...personal });
  const admin = new TeamService(dir);
  try {
    admin.grant(project, "alice", "reader");
    expect(service.memorySearch(alice, { project }).items).toEqual([mine]);
    fails("forbidden", () => service.memoryWrite(alice, { ...initial, ...personal, expectedRevision: 1 }));
    fails("forbidden", () => service.memoryWrite(alice, initial));
    admin.ungrant(project, "alice");
    for (const target of [project, "absent"]) {
      fails("forbidden", () => service.memorySearch(alice, { project: target }));
      fails("forbidden", () => service.memoryHistory(alice, { ...personal, project: target }));
      fails("forbidden", () => service.memoryWrite(alice, { ...initial, ...personal, project: target }));
    }
    admin.grant(project, "alice", "editor");
    const rotated = admin.rotate("alice");
    expect(service.memoryHistory(rotated, personal).items).toEqual([mine]);
    admin.revoke("alice");
    for (const token of [alice, rotated]) {
      fails("unauthorized", () => service.memorySearch(token, { project }));
      fails("unauthorized", () => service.memoryHistory(token, personal));
      fails("unauthorized", () => service.memoryWrite(token, initial));
    }
    expect(files()).toEqual([mine]);
  } finally { admin.close(); }
});

it("按读取时间判断到期，作废保留依据，恢复须基于最后版本，历史文件保持写入时的状态", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  const first = service.memoryWrite(alice, initial);
  const temporary = service.memoryWrite(alice, { ...initial, expectedRevision: 1, expiresAt: "2030-01-01T08:00:01+08:00" });
  expect(temporary).toMatchObject({ expiresAt: "2030-01-01T00:00:01.000Z", status: "active" });
  expect(service.memorySearch(alice, { project }).items).toEqual([temporary]);
  vi.setSystemTime(new Date(temporary.expiresAt!));
  const expired = { ...temporary, status: "expired" };
  expect(service.memorySearch(bob, { project }).items).toEqual([]);
  expect(service.memorySearch(bob, { project, includeInactive: true }).items).toEqual([expired]);
  const retired = service.memoryWrite(bob, { ...entry, expectedRevision: 2, invalidate: true, reason: "撤销" });
  expect(retired).toEqual({ ...expired, createdAt: temporary.expiresAt, revision: 3,
    author: "bob", reason: "撤销", status: "invalidated" });
  expect(service.memorySearch(alice, { project }).items).toEqual([]);
  expect(service.memorySearch(alice, { project, includeInactive: true }).items).toEqual([retired]);
  fails("conflict", () => service.memoryWrite(alice, { ...initial, expectedRevision: 2 }));
  const restored = service.memoryWrite(alice, { ...initial, expectedRevision: 3 });
  expect(restored.status).toBe("active");
  expect(restored.expiresAt).toBeUndefined();
  expect(service.memoryHistory(alice, entry).items).toEqual([restored, retired, expired, first]);
  expect(files().sort((a, b) => a.revision - b.revision)).toEqual([first, temporary, retired, restored]);
});

it("键、正文、出处按字面子串检索，SQL 通配符与引号没有特殊含义", () => {
  const plain = service.memoryWrite(alice, initial);
  const special = service.memoryWrite(alice, { ...initial, key: "../../特例", source: "Docs 10%_'", content: "fullRefund" });
  for (const query of ["退款流程", "客服", "adr-42"]) {
    expect(service.memorySearch(alice, { project, query }).items).toEqual([plain]);
  }
  for (const query of ["特例", "FULLREFUND", "%", "_", "10%_'"]) {
    expect(service.memorySearch(alice, { project, query }).items).toEqual([special]);
  }
  expect(service.memorySearch(alice, { project, query: "' OR 1=1 --" }).items).toEqual([]);
  expect(files()).toContainEqual(special);
});

it("拒绝伪造身份、无效层级、遗漏出处、错误时间及缺少原记录或原因的作废", () => {
  for (const change of [
    { author: "bob" }, { owner: "bob" }, { project: "" }, { scope: "team" as never }, { feature: "wrong" },
    { scope: "feature" as const },
    { scope: "personal" as const, feature: "x" }, { key: "a\nb" }, { key: "\uD800" },
    { content: undefined }, { source: undefined }, { source: " " }, { source: "a\0b" },
    { content: "a".repeat(16385) }, { source: "a".repeat(2049) }, { reason: "a".repeat(2049) },
    { expectedRevision: -1 }, { expectedRevision: 1.2 }, { invalidate: true, reason: "撤销" },
    { expiresAt: "2030-02-29T00:00:00Z" }, { expiresAt: "2030-01-01T00:00:00" },
  ]) fails("invalid", () => service.memoryWrite(alice, { ...initial, ...change }));
  for (const filter of [
    { scope: "project" as const, feature: "x" }, { query: " " }, { query: "a".repeat(257) },
    { offset: -1 }, { limit: 21 }, { author: "bob" },
  ]) fails("invalid", () => service.memorySearch(alice, { project, ...filter }));
  for (const feature of ["", "   ", "a".repeat(129), "a\nb", "a\0b", "a\u007fb", "a\u2028b", "\uD800"]) {
    const identity = { ...entry, scope: "feature", feature } as const;
    fails("invalid", () => service.memoryWrite(alice, { ...initial, ...identity }));
    fails("invalid", () => service.memorySearch(alice, { project, feature }));
    fails("invalid", () => service.memoryHistory(alice, identity));
    fails("invalid", () => service.start(alice, { project, feature }));
  }
  fails("invalid", () => service.memoryHistory(alice, { ...entry, scope: "feature" }));
  fails("invalid", () => service.memoryHistory(alice, { ...personal, feature: "x" }));
  expect(readdirSync(dir).sort()).toEqual(["audit", "team.db"]);
  const first = service.memoryWrite(alice, initial);
  fails("invalid", () => service.memoryWrite(alice, { ...entry, expectedRevision: 1, invalidate: true }));
  expect(service.memoryHistory(alice, entry).items).toEqual([first]);
  expect(files()).toEqual([first]);
});

it("拒绝链接目录，并在文件发布后故障时撤回数据库和文件，允许原版本重试", () => {
  symlinkSync(root, join(dir, "memories"), "dir");
  fails("internal", () => service.memoryWrite(alice, initial));
  expect(service.memoryHistory(alice, entry).items).toEqual([]);
  expect(readdirSync(root)).toEqual(["team"]);
  rmSync(join(dir, "memories"));
  const first = service.memoryWrite(alice, initial);
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error(dir + alice);
  });
  const change = { ...entry, expectedRevision: 1, invalidate: true, reason: "撤销" };
  expect(() => service.memoryWrite(bob, change)).toThrowError(new TeamError("internal"));
  expect(files()).toEqual([first]);
  expect(service.memoryHistory(alice, entry).items).toEqual([first]);
  const retried = service.memoryWrite(bob, change);
  expect(retried.revision).toBe(2);
  expect(files()).toContainEqual(retried);
  expect(service.memoryHistory(alice, entry).items).toEqual([retried, first]);
});
