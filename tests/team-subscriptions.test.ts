import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TeamSubscriptionEvents } from "../src/domain/types.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

let dir: string, team: TeamService, repo: TeamRepositories, editor: string, reader: string;
const project = "atlas", name = "my-feed", feature = "支付 / API";
const feed = { project, name };
const create = { ...feed, action: "set", expectedRevision: 0, types: ["record", "task", "memory"] };
const record = { project, key: feature, kind: "progress", content: "项目正文", expectedRevision: 0 } as const;
const task = { project, key: feature, action: "create", title: "任务标题", expectedRevision: 0 } as const;
const memory = { project, key: feature, scope: "project", content: "记忆正文", source: "出处", expectedRevision: 0 } as const;
const err = (code: string) => expect.objectContaining({ code });
const events = (limit?: number) => team.subscriptionEvents(reader, { ...feed, limit });
const write = (input: object) => team.writeSubscription(reader, input);
const ack = ({ revision, after, nextCursor }: TeamSubscriptionEvents) =>
  ({ ...feed, action: "ack", expectedRevision: revision, after, cursor: nextCursor });
const archives = () => readdirSync(join(dir, "records")).map(file =>
  JSON.parse(readFileSync(join(dir, "records", file), "utf8")));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-subscriptions-"));
  team = new TeamService(dir);
  repo = new TeamRepositories(join(dir, "team.db"));
  team.addProject(project, "Atlas");
  editor = team.addMember("alice");
  reader = team.addMember("bob");
  team.grant(project, "alice", "editor");
  team.grant(project, "bob", "reader");
});
afterEach(() => {
  vi.restoreAllMocks();
  repo.close();
  team.close();
  rmSync(dir, { recursive: true, force: true });
});

it("读者可订阅，私有快照双写并跨重启保留，旧客户端、其他成员及审计均不可见", () => {
  const admin = team.adminRotate();
  const before = team.adminOverview(admin, { project });
  const audit = readdirSync(join(dir, "audit"));
  expect(write({ ...create, feature })).toEqual({ name, revision: 1, after: null, removed: false });
  const [row] = repo.library(project, "subscription", { key: "bob" });
  expect(archives()).toEqual([row]);
  const items = [{ name, feature, types: create.types, revision: 1, after: null }];
  expect(JSON.parse(row.content)).toEqual(items);
  team.close();
  team = new TeamService(dir);
  expect(team.subscriptions(reader, { project })).toEqual({ items });
  expect(team.subscriptions(editor, { project })).toEqual({ items: [] });
  expect(() => team.subscriptionEvents(editor, feed)).toThrow(err("invalid"));
  expect(() => team.writeSubscription(editor, { ...feed, action: "remove", expectedRevision: 1 })).toThrow(err("conflict"));
  expect(team.start(reader, { project }).messageCenter).toEqual({ unread: 0, subscriptions: 1 });
  expect(team.start(editor, { project })).not.toHaveProperty("messageCenter");
  expect(team.changes(editor, { project })).toEqual({ items: [], nextCursor: null, hasMore: false });
  expect(team.context(reader, { project }).items).toEqual([]);
  expect(team.adminOverview(admin, { project }).projects).toEqual(before.projects);
  expect(repo.audit({ project }, 10)).toEqual(before.audit.items);
  expect(readdirSync(join(dir, "audit"))).toEqual(audit);
  team.writeSubscription(editor, { ...create, types: ["task"] });
  expect(team.subscriptions(reader, { project })).toEqual({ items });
});

it("仅从设置时的快照末尾开始，精确匹配功能，项目级订阅按类型过滤", () => {
  team.publish(editor, { ...record, kind: "decision" });
  const after = repo.changeCursor(project);
  expect(write({ ...create, feature }).after).toBe(after);
  write({ ...create, name: "notes", types: ["memory"] });
  team.publish(editor, { ...record, kind: "spec" });
  team.publish(editor, { ...record, key: feature + "v2" });
  team.publish(editor, record);
  team.publish(editor, { ...record, kind: "handoff" });
  team.memoryWrite(editor, memory);
  team.memoryWrite(editor, { ...memory, scope: "personal" });
  team.memoryWrite(editor, { ...memory, scope: "feature", feature: feature.toLowerCase() });
  team.memoryWrite(editor, { ...memory, scope: "feature", feature, key: "备注" });
  team.taskWrite(editor, { ...task, key: feature + "v2" });
  team.taskWrite(editor, task);
  const changes = team.changes(reader, { project, after }).items;
  expect(changes).toHaveLength(9);
  expect(events()).toMatchObject({ after, items: [changes[2], changes[3], changes[6], changes[8]] });
  expect(JSON.stringify(events())).not.toMatch(/正文|标题|出处/);
  expect(team.subscriptionEvents(reader, { project, name: "notes" }).items).toEqual(changes.slice(4, 7));
  expect(write({ ...create, expectedRevision: 1 }).after).toBe(changes.at(-1)!.cursor);
  expect(events().items).toEqual([]);
});

it("仅重新排序或原样保存订阅不重置积压，旧版本仍须冲突", () => {
  write(create);
  team.publish(editor, record);
  write(ack(events()));
  team.publish(editor, { ...record, expectedRevision: 1 });
  write({ ...create, name: "other" });
  const pending = events();
  const before = archives();
  expect(pending.items).toHaveLength(1);
  expect(() => write(create)).toThrow(err("conflict"));
  for (const types of [create.types, [...create.types].reverse()]) {
    expect(write({ ...create, types, expectedRevision: pending.revision })).toEqual({
      name, revision: pending.revision, after: pending.after, removed: false,
    });
  }
  expect(archives()).toEqual(before);
  expect(events()).toEqual(pending);
  write(ack(pending));
  expect(events().items).toEqual([]);
});

it("关注下游任务时仅补读真正解除阻塞的上游完成事件", () => {
  for (const key of ["api", "test"]) team.taskWrite(editor, { ...task, key });
  team.taskWrite(editor, { ...task, dependsOn: ["api", "test"] });
  write({ ...create, feature, types: ["task"] });
  write({ ...create, name: "other", feature: feature + "-other", types: ["task"] });
  for (const key of ["api", "test"]) {
    const { lease } = team.taskWrite(editor, { project, key, action: "claim", session: "dev", expectedRevision: 1 });
    team.taskWrite(editor, { project, key, action: "complete", expectedRevision: 2, lease });
    if (key === "api") expect(events().items).toEqual([]);
  }
  const page = events();
  expect(page.items).toMatchObject([{ type: "task", key: "test", action: "complete", unblocked: [feature] }]);
  expect(team.subscriptionEvents(reader, { project, name: "other" }).items).toEqual([]);
  write(ack(page));
  expect(events().items).toEqual([]);
});

it("空页也能推进，重读不写入，穿插追加后按页确认不漏不重", () => {
  write({ ...create, types: ["task"] });
  team.publish(editor, record);
  team.publish(editor, { ...record, kind: "spec" });
  team.taskWrite(editor, task);
  const count = archives().length;
  const empty = events(2);
  expect(empty).toEqual({ name, after: null, revision: 1, items: [], hasMore: true,
    nextCursor: team.changes(reader, { project, limit: 2 }).nextCursor });
  expect(events(2)).toEqual(empty);
  expect(archives()).toHaveLength(count);
  write(ack(empty));
  const first = events(2);
  expect(first).toMatchObject({ after: empty.nextCursor, hasMore: false, items: [{ key: feature }] });
  team.taskWrite(editor, { ...task, key: "新增" });
  write(ack(first));
  expect(() => write(ack(first))).toThrow(err("conflict"));
  team.close();
  team = new TeamService(dir);
  const last = events(1);
  expect(last).toMatchObject({ after: first.nextCursor, items: [{ key: "新增" }], hasMore: false });
  write(ack(last));
  expect(events()).toEqual({ name, revision: 4, items: [], hasMore: false, after: last.nextCursor, nextCursor: last.nextCursor });
  expect(() => write(ack(events()))).toThrow(err("invalid"));
  expect(archives().filter(row => row.kind === "subscription")).toHaveLength(4);
  expect(team.changes(editor, { project }).items).toHaveLength(4);
});

it("拒绝跨项目、回退、伪造、超出扫描上限和并发覆盖的确认", () => {
  team.addProject("other", "Other");
  team.grant("other", "alice", "editor");
  team.grant("other", "bob", "reader");
  team.publish(editor, { ...record, project: "other" });
  write(create);
  expect(team.subscriptions(reader, { project: "other" }).items).toEqual([]);
  for (let i = 0; i < 21; i++) team.publish(editor, { ...record, key: String(i) });
  const page = events(20);
  expect(page.items).toHaveLength(20);
  expect(page.hasMore).toBe(true);
  for (const cursor of [repo.changeCursor("other"), repo.changeCursor(project), "a".repeat(32)])
    expect(() => write({ ...ack(page), cursor })).toThrow(err("invalid"));
  expect(() => write({ ...ack(page), after: page.nextCursor })).toThrow(err("conflict"));
  write(ack(page));
  const tail = events();
  expect(tail.items.map(row => row.key)).toEqual(["20"]);
  expect(() => write({ ...ack(tail), cursor: page.items[0].cursor })).toThrow(err("invalid"));
  expect(() => write({ ...ack(tail), after: null })).toThrow(err("conflict"));
  expect(events()).toEqual(tail);
});

it("只限制本人的 20 个活跃名称，允许修改、删除再建，旧版号失效", () => {
  write(create);
  for (let i = 1; i < 20; i++) write({ ...create, name: String(i) });
  expect(() => write({ ...create, name: "overflow" })).toThrow(err("conflict"));
  team.writeSubscription(editor, create);
  const update = write({ ...create, expectedRevision: 1, types: ["task"] });
  const remove = { ...feed, action: "remove", expectedRevision: update.revision };
  const removed = write(remove);
  expect(removed.removed).toBe(true);
  expect(team.subscriptions(reader, { project }).items).toHaveLength(19);
  expect(() => events()).toThrow(err("invalid"));
  expect(write(create).revision).toBeGreaterThan(removed.revision);
  expect(() => write(remove)).toThrow(err("conflict"));
  expect(() => write(create)).toThrow(err("conflict"));
  expect(team.start(reader, { project }).messageCenter?.subscriptions).toBe(20);
});

it("每次都验证当前成员和项目权限，移除授权及撤销令牌后即时生效", () => {
  write(create);
  const actions = [() => team.subscriptions(reader, { project }), () => events(),
    () => write({ ...feed, action: "remove", expectedRevision: 1 })];
  team.ungrant(project, "bob");
  for (const action of actions) expect(action).toThrow(err("forbidden"));
  team.grant(project, "bob", "reader");
  expect(events().revision).toBe(1);
  team.revoke("bob");
  for (const action of actions) expect(action).toThrow(err("unauthorized"));
});

it("拒绝代操作、重复类型、字段混用和缺少起始游标的确认", () => {
  for (const extra of [{ member: "alice" }, { name: "../x" }, { types: [] }, { types: ["task", "task"] },
    { types: ["message"] }, { types: undefined }, { expectedRevision: -1 }, { after: null }, { feature: reader },
    { action: "remove" }, { action: "ack" }, { action: "ack", types: undefined, cursor: "a".repeat(32) }])
    expect(() => write({ ...create, ...extra })).toThrow(err("invalid"));
  expect(() => team.subscriptions(reader, { project, member: "alice" })).toThrow(err("invalid"));
  expect(() => team.subscriptionEvents(reader, { ...feed, after: null })).toThrow(err("invalid"));
  for (const limit of [0, 21, 1.5]) expect(() => events(limit)).toThrow(err("invalid"));
  expect(team.subscriptions(reader, { project }).items).toEqual([]);
});

it("文件发布后失败时同时回滚库和文件，未确认的页面可以重试", () => {
  write(create);
  team.publish(editor, record);
  const page = events();
  const before = archives();
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("interrupted");
  });
  expect(() => write(ack(page))).toThrow(err("internal"));
  expect(archives()).toEqual(before);
  expect(events()).toEqual(page);
  expect(write(ack(page)).revision).toBe(2);
  expect(archives()).toContainEqual(repo.library(project, "subscription", { key: "bob" })[0]);
});
