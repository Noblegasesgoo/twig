import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamError, TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let root: string, dir: string, service: TeamService, alice: string;
const record = { project: "p", kind: "spec", key: "开发规范" } as const;
const initial = { ...record, content: "一\n二 🌱", expectedRevision: 0 };
function files() {
  return readdirSync(join(dir, "records")).map(name => {
    expect(name).toMatch(/^[0-9a-f-]{36}\.json$/);
    return join(dir, "records", name);
  });
}

function fails(code: TeamError["code"], action: () => unknown) {
  expect(action).toThrowError(expect.objectContaining({ name: "TeamError", code }));
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-team-")));
  dir = join(root, "team");
  vi.stubEnv("TWIG_HOME", join(root, "local"));
  service = new TeamService(dir);
  service.addProject("p", "项目");
  alice = service.addMember("alice");
  service.grant("p", "alice", "editor");
});

afterEach(() => {
  vi.restoreAllMocks();
  service.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("隔离团队与本地库，签发和轮换不落明文，其他连接即时看到撤销和恢复", () => {
  const admin = new TeamService(dir);
  const other = new TeamService(join(root, "other"));
  try {
    expect(service.authenticate(alice)).toBe("alice");
    expect(other.authenticate(alice)).toBeNull();
    expect(other.access()).toEqual({ projects: [], members: [], grants: [] });
    expect(service.access()).toEqual({
      projects: [{ project: "p", name: "项目" }], members: [{ member: "alice", active: true }],
      grants: [{ project: "p", member: "alice", role: "editor" }],
    });
    const next = admin.rotate("alice");
    expect(next).not.toBe(alice);
    expect(service.authenticate(alice)).toBeNull();
    expect(service.authenticate(next)).toBe("alice");
    admin.revoke("alice");
    expect(service.access().members).toEqual([{ member: "alice", active: false }]);
    expect(service.authenticate(next)).toBeNull();
    fails("unauthorized", () => service.projects(next));
    fails("unauthorized", () => service.context(next, { project: "p" }));
    fails("unauthorized", () => service.history(next, record));
    fails("unauthorized", () => service.publish(next, initial));
    const restored = admin.rotate("alice");
    expect(service.projects(restored)).toEqual([{ project: "p", name: "项目", role: "editor" }]);
    const bytes = readFileSync(join(dir, "team.db"));
    for (const token of [alice, next, restored]) expect(bytes.includes(token)).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(["audit", "team.db"]);
    expect(readdirSync(root).sort()).toEqual(["other", "team"]);
  } finally {
    admin.close();
    other.close();
  }
});

it("独立项目授权，读者不能写、冒充或探测其他项目，降权和取消授权作用于原令牌", () => {
  const bob = service.addMember("bob");
  expect(service.projects(bob)).toEqual([]);
  service.addProject("private", "私有");
  service.grant("private", "alice", "editor");
  service.publish(alice, { ...initial, project: "private", content: "私有" });
  const shared = service.publish(alice, initial);
  service.grant("p", "bob", "reader");
  expect(service.projects(bob)).toEqual([{ project: "p", name: "项目", role: "reader" }]);
  expect(service.context(bob, { project: "p" }).items).toEqual([shared]);
  expect(service.history(bob, record).items).toEqual([shared]);
  fails("forbidden", () => service.publish(bob, initial));
  for (const project of ["private", "missing"]) {
    fails("forbidden", () => service.context(bob, { project }));
    fails("forbidden", () => service.history(bob, { ...record, project }));
    fails("forbidden", () => service.publish(bob, { ...initial, project }));
  }
  service.grant("p", "bob", "editor");
  const forged = { ...initial, expectedRevision: 1, author: "alice" };
  fails("invalid", () => service.publish(bob, forged));
  const updated = service.publish(bob, { ...initial, expectedRevision: 1 });
  expect(updated.author).toBe("bob");
  service.grant("p", "bob", "reader");
  fails("forbidden", () => service.publish(bob, { ...initial, expectedRevision: 2 }));
  service.ungrant("p", "bob");
  expect(service.projects(bob)).toEqual([]);
  fails("forbidden", () => service.history(bob, record));
  expect(service.history(alice, record).items).toEqual([updated, shared]);
});

it("跨连接比较版本，只追加成功事件，重启后核对数据库及每个不可覆盖的文件", () => {
  const peer = new TeamService(dir);
  try {
    const first = service.publish(alice, initial);
    expect(first).toEqual({ ...record, content: initial.content, revision: 1, author: "alice", createdAt: expect.any(String) });
    expect(new Date(first.createdAt).toISOString()).toBe(first.createdAt);
    const [file] = files();
    const original = readFileSync(file, "utf8");
    fails("conflict", () => peer.publish(alice, initial));
    const change = { ...initial, content: "新版本", expectedRevision: 1 };
    const second = peer.publish(alice, change);
    fails("conflict", () => service.publish(alice, change));
    fails("conflict", () => service.publish(alice, { ...change, expectedRevision: 20 }));
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(JSON.parse(original)).toEqual(first);
    expect(files()).toHaveLength(2);
    expect(JSON.parse(readFileSync(files().find(path => path !== file)!, "utf8"))).toEqual(second);
    service.close();
    service = new TeamService(dir);
    expect(service.context(alice, { project: "p" })).toEqual({ items: [second], nextOffset: null });
    expect(service.history(alice, { ...record, limit: 1 })).toEqual({ items: [second], nextOffset: 1 });
    expect(service.history(alice, { ...record, limit: 1, offset: 1 })).toEqual({ items: [first], nextOffset: null });
  } finally { peer.close(); }
});

it("隔离类型和键，按最新事件分页，用户输入不参与文件命名", () => {
  const first = service.publish(alice, initial);
  const second = service.publish(alice, { ...initial, kind: "decision" });
  const third = service.publish(alice, { ...initial, kind: "progress" });
  const fourth = service.publish(alice, { ...initial, kind: "handoff", key: "../../其它文件" });
  expect(files().map(file => JSON.parse(readFileSync(file, "utf8")))).toContainEqual(fourth);
  expect(service.context(alice, { project: "p", kind: "decision" }).items).toEqual([second]);
  expect(service.context(alice, { project: "p", key: record.key }).items).toEqual([third, second, first]);
  for (let i = 0; i < 7; i++) service.publish(alice, { ...initial, key: "键" + i });
  const page = service.context(alice, { project: "p" });
  expect(page.items).toHaveLength(10);
  expect(page.nextOffset).toBe(10);
  expect(service.context(alice, { project: "p", offset: 10 })).toEqual({ items: [first], nextOffset: null });
});

it("文件冲突保留旧文件，原子发布后的异常也能同时回滚文件与库", () => {
  const first = service.publish(alice, initial);
  const update = { ...initial, expectedRevision: 1 };
  const [original] = files();
  let occupied = "";
  const add = StagedFiles.prototype.add;
  vi.spyOn(StagedFiles.prototype, "add").mockImplementationOnce(function(this: StagedFiles, path, data) {
    occupied = path;
    writeFileSync(path, "已存在", { flag: "wx" });
    add.call(this, path, data);
  });
  fails("internal", () => service.publish(alice, update));
  expect(readFileSync(occupied, "utf8")).toBe("已存在");
  expect(service.history(alice, record).items).toEqual([first]);
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error(dir + alice);
  });
  expect(() => service.publish(alice, update)).toThrowError(new TeamError("internal"));
  expect(files().sort()).toEqual([original, occupied].sort());
  expect(service.history(alice, record).items).toEqual([first]);
  expect(service.publish(alice, update).revision).toBe(2);
  expect(readFileSync(occupied, "utf8")).toBe("已存在");
  expect(files()).toHaveLength(3);
});

it("拒绝数据库和文件目录链接，不写到数据目录外", () => {
  symlinkSync(root, join(dir, "records"), "dir");
  fails("internal", () => service.publish(alice, initial));
  expect(service.history(alice, record).items).toEqual([]);
  symlinkSync(join(dir, "team.db"), join(root, "team.db"));
  fails("internal", () => new TeamService(root));
  expect(readdirSync(root).sort()).toEqual(["team", "team.db"]);
});

it("校验标识、权限、分页、修订号及文本边界，非法请求无副作用", () => {
  for (const invalid of ["", "A", "../p", "甲", "a".repeat(65)]) {
    fails("invalid", () => service.addMember(invalid));
    fails("invalid", () => service.addProject(invalid, "项目"));
  }
  fails("conflict", () => service.addMember("alice"));
  fails("conflict", () => service.addProject("p", "同名"));
  fails("invalid", () => service.grant("missing", "alice", "reader"));
  fails("invalid", () => service.grant("p", "alice", "admin" as never));
  fails("invalid", () => service.rotate("missing"));
  for (const query of [{ limit: 0 }, { limit: 21 }, { offset: -1 }, { offset: 0.5 }, { key: "a\nb" }]) {
    fails("invalid", () => service.context(alice, { project: "p", ...query }));
  }
  for (const change of [
    { key: "" }, { key: "a".repeat(129) }, { key: "a\u2028b" }, { content: "\t" },
    { content: "a\0b" }, { content: "\ud800" }, { content: "a".repeat(16385) },
    { expectedRevision: -1 }, { expectedRevision: 0.5 }, { kind: "secret" as never },
  ]) fails("invalid", () => service.publish(alice, { ...initial, ...change }));
  expect(service.context(alice, { project: "p" }).items).toEqual([]);
  const max = service.publish(alice, { ...initial, key: "甲".repeat(128), content: "文".repeat(16384) });
  expect(service.context(alice, { project: "p", limit: 20 }).items).toEqual([max]);
});
