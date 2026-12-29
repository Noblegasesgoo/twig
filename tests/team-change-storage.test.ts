import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

const project = "atlas", key = "支付 / api.v2";
const record = { project, key, kind: "spec", content: "规范正文", expectedRevision: 0 } as const;
const memory = { project, key, scope: "project", content: "记忆正文", source: "来源", expectedRevision: 0 } as const;
const task = { project, key, action: "create", title: "任务标题", expectedRevision: 0 } as const;
const now = "2030-01-01T00:00:00.000Z";
let dir: string, file: string, service: TeamService, repo: TeamRepositories, alice: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-changes-")));
  file = join(dir, "team.db");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  repo?.close();
  service?.close();
  rmSync(dir, { recursive: true, force: true });
});

function init() {
  service = new TeamService(dir);
  service.addProject(project, "Atlas");
  alice = service.addMember("alice");
  service.grant(project, "alice", "editor");
}

function archives(folder: string) {
  return readdirSync(join(dir, folder)).map(name => JSON.parse(readFileSync(join(dir, folder, name), "utf8")));
}

it("从库 5 升级保留原记录、任务游标与授权，不为旧事件推断跨表顺序", () => {
  // 从完整的文件与库双写夹具还原 v5，避免绕过迁移提交前的结构校验。
  init();
  const spec = service.publish(alice, record);
  const note = service.memoryWrite(alice, memory);
  service.taskWrite(alice, task);
  service.close();
  const legacy = new Database(file);
  try {
    legacy.exec(`DROP TRIGGER team_record_change; DROP TRIGGER team_memory_change; DROP TRIGGER team_task_change;
      DROP TABLE team_changes; DROP TABLE team_integrations; DROP INDEX team_tasks_assigned;
      CREATE INDEX team_tasks_assigned ON team_tasks(assignee,project); PRAGMA user_version=5;`);
    expect(legacy.pragma("user_version", { simple: true })).toBe(5);
  }
  finally { legacy.close(); }

  repo = new TeamRepositories(file);
  service = new TeamService(dir);
  expect(repo.changeCursor(project)).toBeNull();
  expect(repo.changes(project, null, 10)).toEqual([]);
  expect(service.context(alice, { project }).items).toEqual([spec]);
  expect(service.memorySearch(alice, { project }).items).toEqual([note]);
  expect(service.taskEvents(alice, { project }).items).toEqual(archives("tasks"));
  const next = service.publish(alice, { ...record, content: "新规范", expectedRevision: 1 });
  expect(archives("records")).toEqual(expect.arrayContaining([spec, next]));
  expect(repo.changes(project, null, 10)).toEqual([expect.objectContaining({ type: "record", revision: 2 })]);
  expect(repo.nextTaskCursor(project)).toBe(2);
});

it.each([
  [6, "DROP TRIGGER team_record_change"],
  [6, "DROP TABLE team_task_dependencies"],
  [7, "DROP TABLE team_integrations"],
] as const)("拒绝残缺的团队库 v%i，保留版本、已发布记录及原表结构（%s）", (version, drop) => {
  init();
  const saved = service.publish(alice, record);
  service.close();
  const db = new Database(file);
  try {
    if (version === 6) db.exec("DROP TABLE team_integrations; PRAGMA user_version=6");
    db.exec(drop);
    expect(() => new TeamRepositories(file)).toThrow("团队数据库结构不完整");
    expect(db.pragma("user_version", { simple: true })).toBe(version);
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='team_integrations'").get()).toBeUndefined();
    expect(db.prepare("SELECT content FROM team_records").pluck().all()).toEqual([saved.content]);
    expect(archives("records")).toEqual([saved]);
  } finally { db.close(); }
});

it("拒绝打开未知的新版本，不降级", () => {
  const db = new Database(file);
  try {
    db.pragma("user_version = 8");
    expect(() => new TeamRepositories(file)).toThrow("团队数据库版本不兼容");
    expect(db.pragma("user_version", { simple: true })).toBe(8);
  } finally { db.close(); }
});

it("同一时间跨表写入按提交顺序翻页，隔离项目、个人记忆和原文，重启保持游标", () => {
  init();
  repo = new TeamRepositories(file);
  service.addProject("other", "Other");
  service.grant("other", "alice", "editor");
  const spec = service.publish(alice, record);
  const first = repo.changeCursor(project)!;
  service.publish(alice, { ...record, project: "other" });
  service.memoryWrite(alice, { ...memory, scope: "personal", key: "私有键" });
  expect(repo.changeCursor(project)).toBe(first);
  expect(repo.changes(project, repo.changeCursor("other"), 2)).toBeNull();
  expect(repo.changes(project, "0".repeat(32), 2)).toBeNull();

  const expiresAt = "2030-01-02T00:00:00.000Z";
  const feature = { ...memory, scope: "feature", feature: key, expiresAt } as const;
  const note = service.memoryWrite(alice, feature);
  service.taskWrite(alice, task);
  const page = repo.changes(project, null, 2)!;
  const common = { key, author: "alice", revision: 1, createdAt: now };
  expect(page).toEqual([
    { ...common, type: "record", kind: "spec", cursor: first },
    { ...common, type: "memory", scope: "feature", feature: key, action: "write", expiresAt, cursor: expect.any(String) },
  ]);
  const invalid = service.memoryWrite(alice, { ...feature, expectedRevision: 1, invalidate: true, reason: "作废原因" });
  const active = service.taskWrite(alice, { project, key, action: "claim", expectedRevision: 1, session: "会话标识" });
  const last = repo.changeCursor(project);
  repo.close();
  repo = new TeamRepositories(file);
  const tail = repo.changes(project, page[1].cursor, 3)!;
  expect(tail).toEqual([
    { ...common, type: "task", taskCursor: 1, action: "create", unblocked: [], cursor: expect.any(String) },
    { ...common, type: "memory", scope: "feature", feature: key, action: "invalidate", expiresAt, revision: 2, cursor: expect.any(String) },
    { ...common, type: "task", taskCursor: 2, action: "claim", revision: 2, unblocked: [], cursor: last },
  ]);
  const cursors = [...page, ...tail].map(row => row.cursor);
  expect(new Set(cursors).size).toBe(5);
  for (const cursor of cursors) expect(cursor).toMatch(/^[a-f0-9]{32}$/);
  expect(repo.changeCursor(project)).toBe(last);
  expect(repo.changes(project, last, 1)).toEqual([]);
  expect(archives("records")).toContainEqual(spec);
  expect(archives("memories")).toEqual(expect.arrayContaining([note, invalid]));
  expect(archives("tasks")).toContainEqual(expect.objectContaining({ session: active.session, cursor: 2 }));
});

it("归档发布后发生错误，变更索引与文件一起撤回，原版号可重试", () => {
  init();
  repo = new TeamRepositories(file);
  service.publish(alice, record);
  const cursor = repo.changeCursor(project);
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("模拟发布失败");
  });
  expect(() => service.memoryWrite(alice, memory)).toThrow(expect.objectContaining({ code: "internal" }));
  expect(repo.changeCursor(project)).toBe(cursor);
  expect(repo.changes(project, cursor, 1)).toEqual([]);
  expect(readdirSync(dir)).not.toContain("memories");
  const saved = service.memoryWrite(alice, memory);
  expect(archives("memories")).toEqual([saved]);
  expect(repo.changes(project, cursor, 1)).toEqual([{
    type: "memory", scope: "project", key, action: "write", revision: 1,
    author: "alice", createdAt: now, cursor: repo.changeCursor(project),
  }]);
});

it("本人筛选在分页前排除过期租约，保留本人待接手任务，撤权释放也计入索引", () => {
  init();
  repo = new TeamRepositories(file);
  const bob = service.addMember("bob");
  service.grant(project, "bob", "editor");
  function claim(key: string, token: string, ttlSeconds = 900) {
    service.taskWrite(token, { ...task, key });
    return service.taskWrite(token, { project, key, action: "claim", expectedRevision: 1, session: "会话", ttlSeconds });
  }
  claim("active", alice);
  const { lease } = claim(key, bob);
  service.taskWrite(bob, { project, key, action: "handoff", expectedRevision: 2, progress: "进度", to: "alice", lease });
  claim("expired", alice, 30);
  claim("other", bob);
  const mine = { member: "alice", now: "2030-01-01T00:00:30.000Z" };
  expect(repo.taskHeads({ project }, 0, 1, mine)[0].event.key).toBe(key);
  expect(repo.taskHeads({ project }, 1, 1, mine)[0].event.key).toBe("active");
  expect(repo.taskHeads({ project }, 2, 1, mine)).toEqual([]);
  expect(repo.taskHeads({ project, key: "expired" }, 0, 1, mine)).toEqual([]);
  expect(repo.taskHeads({ project }, 0, 10)).toHaveLength(4);
  const before = repo.changeCursor(project);
  vi.setSystemTime(new Date(mine.now));
  service.ungrant(project, "alice");
  expect(repo.taskHeads({ project }, 0, 5, mine)).toEqual([]);
  const freed = repo.changes(project, before, 10)!;
  expect(freed.map(change => change.key)).toEqual(["active", key]);
  for (const change of freed) expect(change).toMatchObject({ type: "task", action: "release", author: "@host" });
  expect(archives("tasks").filter(event => event.action === "release")).toHaveLength(2);
});
