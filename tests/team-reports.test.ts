import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";

let dir: string, service: TeamService;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-reports-")));
});
afterEach(() => {
  vi.useRealTimers();
  service?.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const from = "2026-12-26T08:00:00+08:00";
const until = "2026-12-26T00:01:00.000Z";
const zero = { claims: 0, completions: 0, handoffs: 0 };
for (const backend of ["sqlite", "mysql", "postgresql"]) {
  const raw = backend === "sqlite" ? undefined : process.env["TWIG_TEST_" + backend.toUpperCase() + "_URL"];
  it.skipIf(backend !== "sqlite" && (!raw || process.env.TWIG_TEST_DISPOSABLE !== "1"))(
    backend + " 当前分布与时间窗独立，交接与完成按操作者计数，隔离项目并在分页前剔除个人记忆", () => {
      if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
      service = new TeamService(dir);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.parse(from) - 1);
      const project = randomUUID(), other = randomUUID();
      const alice = randomUUID(), bob = randomUUID(), reader = randomUUID();
      const a = service.addMember(alice), b = service.addMember(bob);
      service.addMember(reader);
      for (const id of [project, other]) {
        service.addProject(id, "项目");
        service.grant(id, alice, "editor");
      }
      service.grant(project, bob, "editor");
      service.grant(project, reader, "reader");
      vi.setSystemTime(new Date(from));
      const create = { project, expectedRevision: 0, action: "create", title: "任务标题" } as const;
      const claim = { project, expectedRevision: 1, action: "claim", session: "会话名称" } as const;
      const memory = { project, key: "约定", content: "记忆正文", source: "内部来源", expectedRevision: 0 } as const;
      const first = () => service.hostReports({ project, from, until });
      service.taskWrite(a, { ...create, project: other, key: "另一项目" });
      service.taskWrite(a, { ...claim, project: other, key: "另一项目" });
      for (const key of ["done", "short", "live", "waiting"]) service.taskWrite(a, { ...create, key });
      service.taskWrite(a, { ...create, key: "unblocked", dependsOn: ["done"] });
      service.taskWrite(a, { ...create, key: "blocked", dependsOn: ["live"] });
      const { lease } = service.taskWrite(a, { ...claim, key: "done" });
      service.taskWrite(a, { project, key: "done", action: "handoff", to: bob, progress: "交接正文", lease, expectedRevision: 2 });
      const received = service.taskWrite(b, { ...claim, key: "done", expectedRevision: 3 });
      service.taskWrite(a, { ...claim, key: "short", ttlSeconds: 30 });
      const live = service.taskWrite(a, { ...claim, key: "live" });
      service.taskWrite(a, { project, key: "live", action: "renew", lease: live.lease, expectedRevision: 2 });
      const pending = service.taskWrite(a, { ...claim, key: "waiting" });
      service.taskWrite(a, { project, key: "waiting", action: "handoff", to: bob, progress: "交接正文",
        lease: pending.lease, expectedRevision: 2 });
      service.memoryWrite(a, { ...memory, scope: "project" });
      service.memoryWrite(a, { ...memory, scope: "personal", key: "私有键" });
      service.memoryWrite(a, { ...memory, scope: "personal", key: "私有键", expectedRevision: 1, invalidate: true, reason: "原因" });
      service.sendMessage(a, { project, to: bob, content: "消息正文", requestId: "req" });
      expect(first().tasks).toEqual({ todo: 0, blocked: 2, active: 3, handoff: 1, done: 0 });

      vi.setSystemTime(new Date(until));
      service.taskWrite(b, { project, key: "done", action: "complete", expectedRevision: 4, lease: received.lease });
      const report = first();
      expect(report.tasks).toEqual({ todo: 2, blocked: 1, active: 1, handoff: 1, done: 1 });
      expect(report.flow).toEqual({ claims: 5, completions: 0, handoffs: 2 });
      expect(report.members).toHaveLength(3);
      expect(report.members).toEqual(expect.arrayContaining([
        { member: alice, active: 1, pendingHandoffs: 0, claims: 4, completions: 0, handoffs: 2 },
        { member: bob, active: 0, pendingHandoffs: 1, claims: 1, completions: 0, handoffs: 0 },
        { member: reader, active: 0, pendingHandoffs: 0, ...zero },
      ]));
      expect(report.audit.items.every(row => row.project === project && row.createdAt === new Date(from).toISOString())).toBe(true);
      expect(report.audit.items.filter(row => row.action.startsWith("memory."))).toEqual([
        expect.objectContaining({ action: "memory.write", target: memory.key }),
      ]);
      const later = service.hostReports({ project, from: until });
      expect(later.flow).toEqual({ ...zero, completions: 1 });
      expect(later.members.find(row => row.member === bob)?.completions).toBe(1);
      expect(later.audit.items.map(row => row.action)).toEqual(["task.complete"]);
      const filter = { project, from, until, actor: alice, action: "task.claim", limit: 2 };
      const page = service.hostReports(filter);
      expect(page.flow).toEqual(report.flow);
      expect(page.audit.nextBefore).toBe(page.audit.items[1].id);
      const tail = service.hostReports({ ...filter, before: page.audit.nextBefore });
      expect(tail.audit.nextBefore).toBeNull();
      expect([...page.audit.items, ...tail.audit.items].map(row => row.target)).toEqual(["waiting", "live", "short", "done"]);
      for (const secret of [lease!, a, b, claim.session, create.title, memory.content, memory.source, "私有键", "交接正文", "消息正文", "另一项目"]) {
        expect(JSON.stringify(report)).not.toContain(secret);
      }
      service.hostPermissions({ project, member: alice, action: "update", denied: ["tasks"], expectedRevision: 0 });
      expect(first().tasks.active).toBe(0);
      const permissions = service.hostReports({ project, action: "permissions.tasks_revoked" });
      expect(permissions.audit.items).toEqual([expect.objectContaining({ actor: "@host", target: alice, revision: 1 })]);
      expect(permissions.flow).toEqual({ ...report.flow, completions: 1 });
      service.ungrant(project, bob);
      expect(first().tasks.handoff).toBe(0);
      expect(first().members.find(row => row.member === bob)).toMatchObject({ claims: 1, pendingHandoffs: 0 });
      expect(service.hostReports({ project, from: "2027-01-01T00:00:00Z" }).members).toHaveLength(2);
    }, 30000);
}

it("仅管理令牌可看管理端报表，严格验证动作、游标、时间和项目，查询不写入", () => {
  service = new TeamService(dir);
  const project = "atlas", token = service.addMember("alice"), admin = service.adminRotate();
  service.addProject(project, project);
  service.adminAction(admin, { action: "grant", project, member: "alice", role: "editor", expectedGrant: null, expectedRole: null });
  const files = () => readdirSync(dir, { recursive: true }).sort();
  const before = files();
  const bytes = readFileSync(join(dir, "team.db"));
  expect(() => service.adminReports(token, {})).toThrow(expect.objectContaining({ code: "unauthorized" }));
  for (const input of [{ project: undefined }, { project: "missing" }, { project: "../" }, { actor: "@root" }, { junk: "x" },
    { action: "task.%" }, { action: "secret.rotate" }, { limit: 0 }, { limit: 201 }, { before: 1.5 }, { before: 0 },
    { before: Number.MAX_SAFE_INTEGER + 1 }, { from: until, until: from }, { from, until: "2026-12-26T00:00Z" },
    { until: "2026-02-30T00:00Z" }, { from: "2026-12-01T09:00" }, { until: "2026-01-01T00:00:00.1234Z" }]) {
    expect(() => service.adminReports(admin, { project, ...input })).toThrow(expect.objectContaining({ code: "invalid" }));
  }
  const report = service.adminReports(admin, { project, actor: "@admin" });
  expect(report.audit.items.map(row => row.action)).toEqual(["grant"]);
  expect(report.actions).toEqual(expect.arrayContaining(["permissions.update", "permissions.reset", "permissions.tasks_revoked"]));
  expect(service.hostReports({ project, actor: "@host" }).audit.items.map(row => row.action)).toEqual(["project.add"]);
  expect(files()).toEqual(before);
  expect(readFileSync(join(dir, "team.db"))).toEqual(bytes);
  service.adminRevoke();
  expect(() => service.adminReports(admin, { project })).toThrow(expect.objectContaining({ code: "unauthorized" }));
});

it("主机 reports 按项目输出 JSON，--export 流式导出所有匹配页，不新建空库", () => {
  service = new TeamService(dir);
  const project = "atlas", member = "alice", token = service.addMember(member);
  service.addProject(project, "项目");
  for (const role of ["editor", "reader", "editor"] as const) service.grant(project, member, role);
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "team", "--data-dir", dir,
    "reports", project, ...args], { encoding: "utf8", timeout: 10000, env: { ...process.env, TWIG_TEAM_HOME: join(dir, "empty") } });
  const result = cli("--limit", "1");
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.audit.items).toHaveLength(1);
  const output = cli("--export", "--limit", "1", "--actor", "@host", "--action", "grant");
  expect(output.status, output.stderr).toBe(0);
  expect(output.stdout.trim().split("\n").map(line => JSON.parse(line))).toEqual(service.hostReports({ project, action: "grant" }).audit.items);
  expect(output.stdout).not.toContain(token);
  expect(cli("--before", "1e3").status).toBe(1);
  expect(cli("--data-dir", join(dir, "empty")).status).toBe(1);
  expect(existsSync(join(dir, "empty"))).toBe(false);
}, 30000);
