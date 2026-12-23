import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, service: TeamService, admin: string, alice: string, bob: string, reader: string;
const project = "shop", session = "desktop";
const candidate = (key: string, scope = ["app/" + key], expectedRevision = 1) => ({ key, scope, expectedRevision });
const ui = candidate("ui", ["app/src", "docs/café"]);
const claim = { project, session, optIn: true as const, candidates: [ui] };
const check = { project, session, key: ui.key, scope: ["app/SRC/a.ts", "docs/cafe\u0301"] };
const policy = { action: "policy", project, repositories: ["app"], requireScope: true, requireReview: true,
  standard: "", overrides: [], expectedRevision: 0 };
const error = (code: string) => expect.objectContaining({ name: "TeamError", code });
const create = (key: string, dependsOn?: string[]) =>
  service.taskWrite(alice, { project, key, title: key, action: "create", expectedRevision: 0, dependsOn });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-edit-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  service.addProject(project, "示例");
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  reader = service.addMember("reader");
  service.grant(project, "alice", "editor");
  service.grant(project, "bob", "editor");
  service.grant(project, "reader", "reader");
  create(ui.key);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  service.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

// 每次确认任务、审计均与文件一致，同时记录变更游标以验证只读和回滚。
function snapshot() {
  const files = (folder: string) => readdirSync(join(dir, folder)).map(file =>
    JSON.parse(readFileSync(join(dir, folder, file), "utf8")));
  const tasks = service.taskEvents(reader, { project, limit: 20 }).items;
  const audit = service.adminOverview(admin, {}).audit.items;
  expect(files("tasks").sort((a, b) => a.cursor - b.cursor)).toEqual(tasks);
  expect(files("audit").sort((a, b) => b.id - a.id)).toEqual(audit);
  return { tasks, audit, changeCursor: service.start(reader, { project }).changeCursor };
}

it("预检只读，要求同人同会话的有效租约，逐条按目录边界验证覆盖", () => {
  expect(service.editCheck(alice, check)).toMatchObject({ canClaim: true, canEdit: false, revision: 1 });
  const { lease, expiresAt } = service.autoClaim(alice, claim);
  const before = snapshot();
  const input = { ...check, lease };
  const allowed = service.editCheck(alice, input);
  expect(allowed).toMatchObject({ owner: "alice", expiresAt, state: "active", scopeAllowed: true, uncovered: [],
    canEdit: true, leaseValid: true, canClaim: false, conflicts: [], hasUnscopedLeases: false });
  for (const invalid of [check, { ...input, session: "laptop" }, { ...input, lease: "wrong" }]) {
    expect(service.editCheck(alice, invalid)).toMatchObject({ canEdit: false, leaseValid: false });
  }
  expect(service.editCheck(bob, input)).toMatchObject({ canEdit: false, leaseValid: false, owner: "alice" });
  const uncovered = ["app/src2", "app/s", "docs/other", "other/src"];
  expect(service.editCheck(alice, { ...input, scope: [...check.scope, ...uncovered] }))
    .toMatchObject({ canEdit: false, leaseValid: true, uncovered });
  expect(snapshot()).toEqual(before);
  const shared = JSON.stringify([before, allowed, service.start(reader, { project }), service.changes(reader, { project })]);
  for (const secret of [alice, lease!, createHash("sha256").update(lease!).digest("hex")]) {
    expect(shared).not.toContain(secret);
  }
  expect(readFileSync(join(dir, "team.db")).includes(lease!)).toBe(false);
});

it("大小写折叠覆盖大写 ẞ 和词尾 sigma，子目录授权和跨任务占用采用相同规则", () => {
  create("other");
  const held = ["app/Straße", "app/ΟΣ", "docs/Straße/nested"];
  const { lease } = service.autoClaim(alice, { ...claim, candidates: [candidate(ui.key, held)] });
  const before = snapshot();
  for (const path of ["app/STRAẞE", "app/STRASSE", "app/οσ", "app/ος"]) {
    const scope = [path + "/a.ts"];
    expect(service.editCheck(alice, { ...check, lease, scope })).toMatchObject({ canEdit: true, uncovered: [] });
    expect(service.editCheck(bob, { ...check, key: "other", scope })).toMatchObject({
      canClaim: false, conflicts: [{ key: ui.key }],
    });
    expect(() => service.autoClaim(bob, { ...claim, candidates: [candidate("other", scope)] }))
      .toThrow(error("conflict"));
  }
  const outside = ["app/STRAẞE2", "docs/STRAẞE"];
  expect(service.editCheck(alice, { ...check, lease, scope: outside }))
    .toMatchObject({ canEdit: false, uncovered: outside });
  expect(service.editCheck(bob, { ...check, key: "other", scope: outside }))
    .toMatchObject({ canClaim: false, conflicts: [{ key: ui.key, path: held[2] }] });
  expect(snapshot()).toEqual(before);
});

it("编辑检查不回显嵌在路径里的租约或摘要", () => {
  const { lease } = service.autoClaim(alice, claim);
  const before = snapshot();
  for (const secret of [lease!, createHash("sha256").update(lease!).digest("hex")]) {
    const scope = ["app/src/copy-" + secret + ".ts"];
    expect(() => service.editCheck(alice, { ...check, lease, scope })).toThrow(error("invalid"));
  }
  expect(snapshot()).toEqual(before);
});

it("报告其他任务占用与依赖，旧版无范围租约不能证明可编辑，到期后允许重新领取", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  create("old");
  create("blocked", ["old"]);
  const { lease, expiresAt } = service.taskWrite(bob, { project, key: "old", action: "claim",
    session, expectedRevision: 1, ttlSeconds: 30 });
  expect(service.editCheck(bob, { ...check, key: "old", lease })).toMatchObject({
    leaseValid: true, hasUnscopedLeases: true, canEdit: false, uncovered: ["app/SRC/a.ts", "docs/café"],
  });
  const active = service.autoClaim(alice, { ...claim, ttlSeconds: 30 });
  expect(service.editCheck(bob, { ...check, key: "blocked" })).toMatchObject({
    state: "blocked", blockedBy: ["old"], hasUnscopedLeases: true, canClaim: false, canEdit: false,
    conflicts: [{ owner: "alice", key: ui.key, path: "app/src", expiresAt: active.expiresAt }],
  });
  vi.setSystemTime(Date.parse(expiresAt!));
  expect(service.editCheck(alice, { ...check, lease: active.lease })).toMatchObject({
    canEdit: false, leaseValid: false, canClaim: true, hasUnscopedLeases: false, revision: 2,
  });
  const next = service.autoClaim(alice, { ...claim, candidates: [{ ...ui, expectedRevision: 2 }] });
  expect(next.lease).not.toBe(active.lease);
  expect(service.editCheck(alice, { ...check, lease: active.lease }).canEdit).toBe(false);
});

it("策略收紧后旧租约须符合完整仓库范围，读者不能领，也不能凭旧凭证编辑", () => {
  const { lease } = service.autoClaim(alice, claim);
  service.adminLibrary(admin, policy);
  const query = { ...check, scope: ["app/src"] };
  expect(service.editCheck(alice, { ...query, lease })).toMatchObject({
    canEdit: false, leaseValid: true, scopeAllowed: false, review: "pending", uncovered: [],
  });
  service.grant(project, "alice", "reader");
  expect(service.editCheck(alice, { ...query, lease })).toMatchObject({ canEdit: false, canClaim: false, leaseValid: false });
  expect(service.editCheck(bob, query).canClaim).toBe(true);
  expect(() => service.autoClaim(reader, claim)).toThrow(error("forbidden"));
  expect(() => service.editCheck(bob, { ...query, project: "other" })).toThrow(error("forbidden"));
  expect(() => service.editCheck(bob, { ...query, key: "missing" })).toThrow(error("invalid"));
  expect(() => service.autoClaim(bob, { ...claim, project: "other" })).toThrow(error("forbidden"));
  service.revoke("bob");
  expect(() => service.autoClaim(bob, claim)).toThrow(error("unauthorized"));
});

it("按序跳过缺失、阻塞、占用、范围冲突、过时与策略不允许的任务，只写一次领取及审计", () => {
  service.adminLibrary(admin, policy);
  create("blocked", [ui.key]);
  for (const key of ["busy", "overlap", "stale", "first", "next"]) create(key);
  service.taskWrite(bob, { project, action: "claim", session, ...candidate("busy", ["app/lib/a.ts"]) });
  const skipped = [candidate("missing"), candidate("blocked"), candidate("busy", ["app/free"], 2),
    candidate("overlap", ["app/LIB"]), candidate("stale", ["app/stale"], 2), ui];
  const before = snapshot();
  expect(() => service.autoClaim(alice, { ...claim, candidates: skipped })).toThrow(error("conflict"));
  expect(snapshot()).toEqual(before);
  const first = candidate("first", ["app/x", "app/y"]);
  const picked = service.autoClaim(alice, { ...claim, candidates: [...skipped, first, candidate("next")], ttlSeconds: 40 });
  expect(picked).toMatchObject({ state: "active", key: first.key, scope: first.scope, owner: "alice", session, revision: 2 });
  expect(picked.lease).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  expect(Date.parse(picked.expiresAt!) - Date.parse(picked.createdAt)).toBe(40_000);
  const after = snapshot();
  expect(after.tasks).toHaveLength(before.tasks.length + 1);
  expect(after.audit).toHaveLength(before.audit.length + 1);
  expect(after.audit[0]).toMatchObject({ actor: "alice", action: "task.claim", project, target: "first", revision: 2 });
  expect(service.changes(reader, { project, after: before.changeCursor }).items)
    .toMatchObject([{ type: "task", key: "first", action: "claim" }]);
  expect(() => service.autoClaim(alice, { ...claim, candidates: [candidate("next"), first] })).toThrow(error("conflict"));
  expect(() => service.taskWrite(alice, { project, key: first.key, action: "complete", expectedRevision: 2,
    lease: picked.lease })).toThrow(error("review_required"));
  expect(snapshot()).toEqual(after);
});

it("指定单任务遵守交接目标，不抢占、不复用旧凭证、不重开已完成任务", () => {
  const active = service.autoClaim(alice, claim);
  service.taskWrite(alice, { project, key: ui.key, action: "handoff", expectedRevision: 2,
    lease: active.lease, to: "bob", progress: "待测试" });
  const receive = { ...claim, candidates: [candidate(ui.key, ui.scope, 3)] };
  expect(() => service.autoClaim(alice, receive)).toThrow(error("conflict"));
  const picked = service.autoClaim(bob, receive);
  expect(picked).toMatchObject({ revision: 4, progress: "待测试", owner: "bob" });
  expect(picked.lease).not.toBe(active.lease);
  service.taskWrite(bob, { project, key: ui.key, action: "complete", expectedRevision: 4, lease: picked.lease });
  expect(() => service.autoClaim(alice, { ...claim, candidates: [candidate(ui.key, ui.scope, 5)] })).toThrow(error("conflict"));
  expect(service.editCheck(bob, { ...check, lease: picked.lease })).toMatchObject({ canEdit: false, canClaim: false });
});

it("整批校验显式授权、候选数量及路径边界，拒绝共享字段混入凭证", () => {
  const before = snapshot();
  const tooMany = Array.from({ length: 21 }, (_, i) => candidate(String(i)));
  for (const fields of [{ optIn: undefined }, { optIn: false }, { session: "" }, { session: alice },
    { ttlSeconds: 29 }, { ttlSeconds: 3601 }, { candidates: [] }, { candidates: [ui, ui] },
    { candidates: tooMany }, { candidates: [ui, candidate("bad", ["app/x"], 0)] },
    { candidates: [ui, { ...candidate("bad"), lease: bob }] }]) {
    expect(() => service.autoClaim(alice, { ...claim, ...fields } as typeof claim)).toThrow(error("invalid"));
  }
  const paths = Array.from({ length: 32 }, (_, i) => "app/" + i);
  for (const scope of [[], ["app/../x"], ["app/x", "app/X"], ["app/" + bob], [...paths, "app/32"]]) {
    expect(() => service.editCheck(alice, { ...check, scope })).toThrow(error("invalid"));
    expect(() => service.autoClaim(alice, { ...claim, candidates: [ui, candidate("bad", scope)] })).toThrow(error("invalid"));
  }
  expect(snapshot()).toEqual(before);
  const { lease } = service.autoClaim(alice, { ...claim, candidates: [...tooMany.slice(0, 19), { ...ui, scope: paths }] });
  expect(service.editCheck(alice, { ...check, scope: paths, lease }).canEdit).toBe(true);
});

it("文件已发布后失败也回滚任务、租约、变更和审计，其他成员可立即领取", () => {
  const before = snapshot();
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("failed");
  });
  expect(() => service.autoClaim(alice, claim)).toThrow(error("internal"));
  expect(snapshot()).toEqual(before);
  expect(service.autoClaim(bob, claim)).toMatchObject({ owner: "bob", revision: 2 });
  expect(snapshot().tasks).toHaveLength(2);
});

it("两个独立进程同时重试同一会话的清单，只有一方拿到租约，下一项保持空闲", async () => {
  create("next");
  const input = { ...claim, candidates: [ui, candidate("next")] };
  const children = [0, 1].map(() => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { TeamService } from "./src/services/teamService.ts";
      const service = new TeamService(process.env.TEST_DIR);
      const { token, input } = JSON.parse(process.env.TEST_DATA);
      try {
        process.send("ready");
        await new Promise(resolve => process.once("message", resolve));
        const task = service.autoClaim(token, input);
        process.send(task.lease ? task.key : "missing_lease");
      } catch (error) {
        process.send(error.code);
      } finally { service.close(); process.disconnect(); }
    `], { env: { ...process.env, TEST_DIR: dir, TEST_DATA: JSON.stringify({ token: alice, input }) },
      stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exit = once(child, "exit");
    const message = () => Promise.race([once(child, "message"), exit]).then(([data]) => data);
    return { child, exit, message, ready: message() };
  });
  try {
    expect(await Promise.all(children.map(c => c.ready))).toEqual(["ready", "ready"]);
    const results = await Promise.all(children.map(async ({ child, exit, message }) => {
      const result = message();
      child.send("go");
      const [reply, [code]] = await Promise.all([result, exit]);
      expect(code).toBe(0);
      return reply;
    }));
    expect(results.sort()).toEqual(["conflict", "ui"]);
    expect(snapshot().tasks.map(task => task.action)).toEqual(["create", "create", "claim"]);
    expect(service.editCheck(bob, { ...check, key: "next", scope: ["app/next"] }).canClaim).toBe(true);
  } finally {
    for (const { child } of children) if (child.exitCode === null) child.kill();
  }
}, 30_000);
