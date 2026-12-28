import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";

let dir: string, origin: string, admin: string, member: string;
let service: TeamService, server: Awaited<ReturnType<typeof startTeamServer>>;
const project = "atlas", key = "stock", task = { project, key };
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-team-workbench-"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  member = service.addMember("lin");
  service.addProject(project, "库存");
  service.grant(project, "lin", "editor");
  server = await startTeamServer(service, { port: 0 });
  origin = "http://127.0.0.1:" + server.port;
});
afterEach(async () => {
  await server.close();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

function request(path: string, data: object, token = admin, from = origin) {
  return fetch(origin + "/admin/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, Origin: from },
    body: JSON.stringify(data),
  });
}

async function post(path: string, data: object) {
  const response = await request(path, data);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}

it("工作台脚本在同源策略内加载，成员、异源和已撤销的管理员不能查看管理信息", async () => {
  const page = await fetch(origin + "/admin");
  const html = await page.text();
  expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
  expect(html).toContain('<template id="project-workbench">');
  expect(html).toContain('id="task-search"');
  expect(html).toContain('id="run-toggle"');
  expect(html).toContain('id="readiness"');
  const script = await (await fetch(origin + "/team-assets/admin.js")).text();
  expect(() => new Script(script)).not.toThrow();
  expect(script).not.toMatch(/innerHTML|insertAdjacentHTML|localStorage|sessionStorage/);
  const endpoints = [["workbench", { project }], ["runs", { project, keys: [key] }], ["delivery", task], ["readiness", {}]] as const;
  for (const [path, input] of endpoints) {
    expect(script).toContain(path === "runs" ? 'fetch("/admin/runs"' : `post("${path}"`);
    expect((await fetch(origin + "/admin/" + path)).status).toBe(404);
    expect((await request(path, input, member)).status).toBe(401);
    expect((await request(path, input, admin, "https://other.example")).status).toBe(403);
  }
  expect(await post("readiness", {})).toMatchObject({ ready: true, backend: "sqlite" });
  service.adminRevoke();
  for (const [path, input] of endpoints) expect((await request(path, input)).status).toBe(401);
});

it("工作台按本页的任务查询运行摘要，不返回会话、运行 ID 和租约", async () => {
  const input = { project, keys: [key] };
  expect(await post("runs", input)).toMatchObject({ project, items: [] });
  for (const keys of [[], Array(21).fill(key), [" "]]) {
    expect((await request("runs", { project, keys })).status).toBe(400);
  }
  const session = "session-not-in-admin";
  service.taskWrite(member, { ...task, action: "create", title: "库存", expectedRevision: 0 });
  const { lease } = service.taskWrite(member, { ...task, action: "claim", session, expectedRevision: 1 });
  const started = service.runReport(member, { ...task, action: "start", expectedRevision: 0, step: "test", lease });
  const board = await post("workbench", { project });
  const latest = await post("runs", input);
  expect(latest.items).toEqual([board.items[0].run]);
  expect(latest.items[0]).toMatchObject({ state: "running", member: "lin", revision: 1 });
  for (const hidden of [session, started.runId, lease!]) expect(JSON.stringify([board, latest])).not.toContain(hidden);
  expect((await post("runs", { project, keys: ["unrelated"] })).items).toEqual([]);
  service.runReport(member, { ...task, lease, runId: started.runId, action: "fail", exitCode: 17 });
  expect((await post("runs", input)).items).toMatchObject([{ state: "failed", exitCode: 17, revision: 2 }]);
  expect((await post("workbench", { project })).items[0]).toMatchObject({ revision: 2, stage: "active" });
});

it("管理员从工作台核验当前任务，再按最新快照确认和撤销交付，历史与审计一致", async () => {
  await post("library", { action: "policy", project, repositories: ["app"], standard: "须回归", overrides: [],
    requireScope: true, requireReview: true, expectedRevision: 0 });
  service.taskWrite(member, { ...task, action: "create", title: "更新库存", expectedRevision: 0 });
  const { lease } = service.taskWrite(member, { ...task, action: "claim", session: "private-session",
    scope: ["app/stock"], expectedRevision: 1 });
  service.taskWrite(member, { ...task, action: "progress", lease, progress: "测试通过", expectedRevision: 2 });
  const board = await post("workbench", { project, stage: "review", q: "库存", offset: 0 });
  expect(board).toMatchObject({ total: 1, items: [{ key, stage: "review", scopeAllowed: true }] });
  expect(JSON.stringify(board)).not.toContain(lease!);
  const [item] = board.items;
  await post("library", { project, action: "gate", key, expectedRevision: item.gate.revision,
    taskRevision: item.revision, policyRevision: board.policyRevision, specStamp: board.specStamp,
    approve: true, evidence: "核对测试记录" });
  service.taskWrite(member, { ...task, action: "complete", lease, expectedRevision: item.revision });
  expect(await post("workbench", { project, stage: "ready" })).toMatchObject({ total: 1, items: [{ key }] });
  const ready = await post("delivery", task);
  expect(ready).toMatchObject({ canConfirm: true, tasks: [{ review: "approved", evidence: "核对测试记录" }] });
  const confirm = { ...task, action: "confirm", expectedRevision: ready.revision, snapshot: ready.snapshot, note: "复核交付" };
  const confirmed = await post("delivery", confirm);
  expect(confirmed.canRevoke).toBe(true);
  expect((await request("delivery", confirm)).status).toBe(409);
  const revoked = await post("delivery", { ...task, action: "revoke", expectedRevision: confirmed.revision,
    snapshot: confirmed.snapshot, note: "补齐报告后再确认" });
  expect(revoked.history).toMatchObject([{ action: "revoke" }, { action: "confirm" }]);
  expect(await post("workbench", { project, stage: "revoked" })).toMatchObject({ total: 1, items: [{ key }] });
  const report = await post("reports", { project, action: "delivery.revoke" });
  expect(report.audit.items).toMatchObject([{ target: key, actor: "@admin", revision: 2 }]);
  const read = (folder: string) => readdirSync(join(dir, folder)).map(name =>
    JSON.parse(readFileSync(join(dir, folder, name), "utf8")));
  expect(read("records").filter(row => row.kind === "delivery").map(row => row.revision).sort()).toEqual([1, 2]);
  expect(read("audit")).toContainEqual(expect.objectContaining({ action: "delivery.revoke", target: key, revision: 2 }));
});

it("详情转到验收时精确定位任务，较新的同名和相似任务不挤占目标", async () => {
  const create = { project, action: "create", expectedRevision: 0, title: "stock" } as const;
  service.taskWrite(member, { ...create, key });
  service.taskWrite(member, { ...task, action: "claim", expectedRevision: 1, session: "s" });
  for (let i = 0; i < 20; i++) service.taskWrite(member, { ...create, key: i ? "stock-" + i : "STOCK" });
  const search = await post("workbench", { project, q: key });
  expect(search).toMatchObject({ total: 21, nextOffset: 20 });
  expect(search.items.map((item: { key: string }) => item.key)).not.toContain(key);
  const detail = await post("delivery", task);
  expect(await post("workbench", { project, key: detail.tasks[0].key })).toMatchObject({
    total: 1, nextOffset: null, counts: { active: 1, todo: 20 }, items: [{ key, stage: "active", gate: { revision: 0 } }],
  });
  expect((await request("workbench", { ...task, q: "stock" })).status).toBe(400);
});
