import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, team: TeamService, alice: string, bob: string;
const project = "shop", member = "alice", key = "orders", session = "primary";
const scope = { project, member };
const update = { ...scope, action: "update", expectedRevision: 0 };
const task = { project, key };
const create = { ...task, action: "create", title: key, expectedRevision: 0 } as const;
const err = (code: string) => expect.objectContaining({ code });
function claim() {
  team.taskWrite(alice, create);
  return team.taskWrite(alice, { ...task, action: "claim", session, expectedRevision: 1 }).lease!;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-permissions-"));
  team = new TeamService(dir);
  alice = team.addMember(member);
  bob = team.addMember("bob");
  team.addProject(project, project);
  team.grant(project, member, "editor");
  team.grant(project, "bob", "editor");
});
afterEach(() => {
  vi.restoreAllMocks();
  team.close();
  rmSync(dir, { recursive: true, force: true });
});

it("scopes denials to the member and project, checks role and revision, and preserves them on regrant", () => {
  team.addProject("other", "other");
  team.grant("other", member, "editor");
  const admin = team.adminRotate();
  const cmd = { ...update, denied: ["records", "memory", "messages"] };
  expect(() => team.adminPermissions(alice, cmd)).toThrow();
  for (const denied of [["admin"], ["records", "records"]])
    expect(() => team.hostPermissions({ ...update, denied })).toThrow(err("invalid"));
  expect(team.permissions(alice, { project })).toMatchObject({ revision: 0, denied: [] });
  expect(team.adminPermissions(admin, cmd)).toMatchObject({ revision: 1, effective: ["tasks", "plans", "sources"] });
  expect(() => team.hostPermissions(cmd)).toThrow(err("conflict"));
  const record = { ...task, kind: "progress", content: "测试", expectedRevision: 0 } as const;
  expect(() => team.publish(alice, record)).toThrow(err("forbidden"));
  expect(() => team.memoryWrite(alice, { ...task, scope: "personal", source: key, content: key, expectedRevision: 0 }))
    .toThrow(err("forbidden"));
  expect(() => team.sendMessage(alice, { project, to: "bob", content: key, requestId: "request_123" }))
    .toThrow(err("forbidden"));
  expect(team.changes(bob, { project }).items).toEqual([]);
  expect(team.publish(bob, record).revision).toBe(1);
  expect(team.publish(alice, { ...record, project: "other" }).revision).toBe(1);
  team.grant(project, member, "reader");
  const reset = { ...scope, action: "reset", expectedRevision: 1 };
  expect(() => team.adminPermissions(admin, { ...reset, expectedRole: "editor" })).toThrow(err("conflict"));
  expect(team.permissions(alice, { project }).effective).toEqual(["sources"]);
  team.ungrant(project, member);
  expect(() => team.permissions(alice, { project })).toThrow(err("forbidden"));
  team.grant(project, member, "editor");
  expect(team.permissions(alice, { project }).denied).toEqual(cmd.denied);
  expect(team.adminPermissions(admin, reset)).toMatchObject({ revision: 2, denied: [] });
  expect(team.hostReports({ project }).audit.items.map(row => row.action)).toEqual(
    expect.arrayContaining(["permissions.update", "permissions.reset"]));
});

it("can remove business data access from a reader without elevating them on reset", () => {
  team.grant(project, member, "reader");
  expect(() => team.hostPermissions({ ...update, denied: ["tasks"] })).toThrow(err("invalid"));
  expect(team.hostPermissions({ ...update, denied: ["sources"] }).effective).toEqual([]);
  expect(() => team.sources(alice, { project })).toThrow(err("forbidden"));
  expect(team.hostPermissions({ ...scope, action: "reset", expectedRevision: 1 }).effective).toEqual(["sources"]);
  expect(() => team.taskWrite(alice, create)).toThrow(err("forbidden"));
});

it("distinguishes batch creation from manual work and checks a previously previewed plan", () => {
  const input = { ...task, title: key, scope: ["api/orders", "ui/orders"] };
  const planHash = team.plan(alice, input).planHash;
  team.hostPermissions({ ...update, denied: ["plans"] });
  expect(() => team.applyPlan(alice, { ...input, planHash, optIn: true })).toThrow(err("forbidden"));
  expect(claim()).toBeTruthy();
});

it("retires pending requests permanently and releases ownership on task denial", () => {
  const lease = claim();
  const request = { ...task, action: "request", expectedRevision: 2, reason: "接手" };
  team.handoffRequest(bob, request);
  team.hostPermissions({ ...update, member: "bob", denied: ["tasks"] });
  expect(() => team.taskWrite(alice, { ...task, action: "handoff", expectedRevision: 2, lease, to: "bob", progress: key }))
    .toThrow(err("invalid"));
  team.hostPermissions({ ...scope, member: "bob", action: "reset", expectedRevision: 1 });
  expect(team.handoffRequests(alice, { project }).items[0].status).toBe("stale");
  const result = team.hostPermissions({ ...update, denied: ["tasks"] });
  expect(result.effective).not.toContain("plans");
  expect(team.taskCheck(alice, task).canClaim).toBe(false);
  expect(team.taskCheck(bob, task).canClaim).toBe(true);
  expect(team.taskEvents(bob, { project }).items.at(-1)).toMatchObject({ action: "release", revision: 3 });
  team.hostPermissions({ ...scope, action: "reset", expectedRevision: 1 });
  expect(() => team.taskWrite(alice, { ...task, lease, action: "complete", expectedRevision: 2 })).toThrow(err("conflict"));
});

it("rolls back task release, audit and restrictions together on archive failure", () => {
  claim();
  const snapshot = () => ["tasks", "records", "audit"].map(folder => existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)).sort() : []);
  const before = snapshot();
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw Error("failed");
  });
  expect(() => team.hostPermissions({ ...update, denied: ["tasks"] })).toThrow();
  expect(snapshot()).toEqual(before);
  expect(team.permissions(alice, { project }).revision).toBe(0);
  expect(team.taskEvents(bob, { project }).items.at(-1)).toMatchObject({ revision: 2, state: "active" });
});

it("主机 CLI 可用 grantVersion 拒绝撤销重授前读取的旧版本", () => {
  const cli = (...args: string[]) => spawnSync(process.execPath,
    ["--import", "tsx", "src/cli.ts", "team", "permissions", project, member, ...args],
    { env: { ...process.env, HOME: dir, TWIG_TEAM_HOME: dir }, encoding: "utf8", timeout: 10000 });
  const prior = JSON.parse(cli().stdout);
  expect(prior.grantVersion).toBeGreaterThan(0);
  team.ungrant(project, member);
  team.grant(project, member, "editor");
  const write = (version: number) => cli("--role", "editor", "--revision", "0", "--grant-version", String(version), "--deny", "memory");
  const stale = write(prior.grantVersion);
  expect(stale.status).toBe(1);
  expect(team.permissions(alice, { project }).revision).toBe(0);
  const grantVersion = team.hostPermissions(scope).grantVersion;
  const fresh = write(grantVersion);
  expect(fresh.status, fresh.stderr).toBe(0);
  expect(JSON.parse(fresh.stdout)).toMatchObject({ grantVersion, revision: 1, denied: ["memory"] });
  expect(team.permissions(alice, { project })).not.toHaveProperty("grantVersion");
  expect(readdirSync(join(dir, "records"))).toHaveLength(1);
}, 35000);

it("撤销任务权限只释放当前项目的任务，旧申请和旧租约不会在恢复后重新生效", () => {
  const lease = claim();
  const request = team.handoffRequest(bob, { ...task, action: "request", expectedRevision: 2 });
  const other = "other";
  team.addProject(other, other);
  team.grant(other, member, "editor");
  team.taskWrite(alice, { ...create, project: other });
  const parallel = team.taskWrite(alice, { project: other, key, action: "claim", session, expectedRevision: 1 });
  team.hostPermissions({ ...update, denied: ["tasks"] });
  team.hostPermissions({ ...scope, action: "reset", expectedRevision: 1 });
  expect(() => team.handoffRequest(alice, { project, id: request.id, action: "accept", lease, progress: "继续" }))
    .toThrow(err("conflict"));
  expect(team.taskWrite(alice, { project: other, key, action: "complete", lease: parallel.lease, expectedRevision: 2 }).state).toBe("done");
  expect(team.taskEvents(alice, { project }).items.at(-1)).toMatchObject({ action: "release", revision: 3 });
});
