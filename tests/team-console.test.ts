import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { startTeamServer } from "../src/mcp/teamServer.js";

let dir: string, service: TeamService, server: Awaited<ReturnType<typeof startTeamServer>>, origin: string;
const publicUrl = "https://twig.example";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-console-"));
  service = new TeamService(dir);
  server = await startTeamServer(service, { publicUrl, port: 0 });
  origin = "http://127.0.0.1:" + server.port;
});
afterEach(async () => {
  await server.close();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

function request(token: string, data: object = {}, path = "/admin/data", from = origin) {
  return fetch(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, Origin: from },
    body: JSON.stringify(data),
  });
}

it("主机启用前无管理权限，成员和管理凭证分离，每次请求复核轮换和停用", async () => {
  expect((await request("a".repeat(43))).status).toBe(401);
  expect((await fetch(origin + "/admin/data")).status).toBe(404);
  const member = service.addMember("lin");
  const key = service.adminRotate();
  expect((await request(member)).status).toBe(401);
  expect((await request(key, {}, "/mcp")).status).toBe(401);
  expect((await request(key, {}, "/admin/data", "https://elsewhere.example")).status).toBe(403);
  expect((await request(key, { root: "/tmp" })).status).toBe(400);
  const page = await request(key);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  const json = await page.text();
  expect(json).not.toContain(key);
  expect(json).not.toContain(member);
  const remote = new TeamService(dir);
  try {
    const next = remote.adminRotate();
    expect((await request(key)).status).toBe(401);
    expect((await request(next)).status).toBe(200);
    remote.adminRevoke();
    expect((await request(next)).status).toBe(401);
    expect(service.authenticate(member)).toBe("lin");
  } finally { remote.close(); }
});

it("管理员创建项目与邀请，指定公开域名签发私密链接，授予和撤回编辑权写入审计", async () => {
  const key = service.adminRotate();
  const act = (data: object, from = origin) => request(key, data, "/admin/action", from);
  const project = "atlas", member = "mei";
  const add = { action: "project.add", project, name: "Atlas" };
  expect((await act(add, "https://other.example")).status).toBe(403);
  expect((await act(add)).status).toBe(200);
  expect((await act(add)).status).toBe(409);
  expect((await act({ action: "admin.rotate" })).status).toBe(400);
  const create = { action: "invite.create", project, member, role: "reader", ttlMinutes: 15 };
  expect((await act({ ...create, actor: "someone" })).status).toBe(400);
  const { invite } = await (await act(create)).json();
  expect(invite).not.toHaveProperty("code");
  const url = new URL(invite.url);
  expect(url.origin + url.pathname).toEqual(publicUrl + "/join");
  expect(url.search).toBe("");
  const code = url.hash.slice(1);
  const { token } = service.inviteRedeem(code);
  expect(service.start(token, { project }).role).toBe("reader");
  expect((await act({ action: "grant", member, project, role: "editor", expectedRole: "reader", expectedGrant: service.adminOverview(key, {}).grants[0].grantVersion })).status).toBe(200);
  expect(service.start(token, { project }).role).toBe("editor");
  expect((await act({ action: "ungrant", member, project, expectedRole: "editor", expectedGrant: service.adminOverview(key, {}).grants[0].grantVersion })).status).toBe(200);
  expect(service.projects(token)).toEqual([]);
  const state = await (await request(key, { project, actor: "@admin" })).json();
  expect(state.audit.items.map((item: {action: string}) => item.action)).toEqual([
    "ungrant", "grant", "invite.create", "project.add",
  ]);
  for (const secret of [key, code, token]) expect(JSON.stringify(state)).not.toContain(secret);
  expect((await act({ action: "member.revoke", member })).status).toBe(200);
  expect(service.authenticate(token)).toBeNull();
});

it("管理页的知识治理入口默认隐藏，脚本可解析且不将项目文本作为 HTML 或持久缓存", async () => {
  const page = await fetch(origin + "/admin");
  expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
  const html = await page.text();
  expect(html).toMatch(/<button id="governance" hidden>知识治理<\/button>/);
  expect(html).toContain('/team-assets/admin.js');
  const script = await (await fetch(origin + "/team-assets/admin.js")).text();
  expect(() => new Script(script)).not.toThrow();
  expect(script).toContain('post("governance"');
  expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|localStorage|sessionStorage/);
});

it("治理操作校验管理员和来源，策略按项目重新读取并拒绝过期的表单", async () => {
  const admin = service.adminRotate();
  const member = service.addMember("lin");
  for (const project of ["atlas", "bamboo"]) service.addProject(project, project);
  service.grant("atlas", "lin", "editor");
  const path = "/admin/governance";
  const list = { action: "list", project: "atlas", offset: 0 };
  const save = { action: "policy", project: "atlas", enabled: true, ttlDays: 45, expectedRevision: 0 };
  expect((await fetch(origin + path)).status).toBe(404);
  expect((await request(member, list, path)).status).toBe(401);
  expect((await request(member, save, path)).status).toBe(401);
  expect((await request(admin, save, path, "https://elsewhere.example")).status).toBe(403);
  expect((await request(admin, { action: "list" }, path)).status).toBe(400);
  expect((await request(admin, { ...save, ttlDays: 366 }, path)).status).toBe(400);
  const initial = await request(admin, list, path);
  expect(initial.headers.get("cache-control")).toBe("no-store");
  const defaults = await initial.json();
  expect(defaults).toMatchObject({ policy: { enabled: false, revision: 0 }, items: [], nextOffset: null });
  expect((await request(admin, save, path)).status).toBe(200);
  expect((await request(admin, { ...save, enabled: false }, path)).status).toBe(409);
  const updated = await (await request(admin, { ...list, status: "pending" }, path)).json();
  expect(updated.policy).toMatchObject({ enabled: true, ttlDays: 45, revision: 1 });
  expect(await (await request(admin, { ...list, project: "bamboo" }, path)).json()).toEqual(defaults);
  const files = readdirSync(join(dir, "records"));
  expect(files).toHaveLength(1);
  const record = JSON.parse(readFileSync(join(dir, "records", files[0]), "utf8"));
  expect(record).toMatchObject({ project: "atlas", revision: 1 });
  expect(JSON.parse(record.content)).toMatchObject({ enabled: true, ttlDays: 45 });
});

it("管理台旧表单不得恢复授权、覆盖重授或释放新指派", async () => {
  const admin = service.adminRotate(), member = "mei", project = "p";
  const token = service.addMember(member);
  service.addProject(project, project);
  const act = (data: object) => request(admin, { member, project, ...data }, "/admin/action");
  const grant = { action: "grant", role: "editor", expectedGrant: null, expectedRole: null };
  expect((await act(grant)).status).toBe(200);
  const [{ role, grantVersion }] = (await (await request(admin)).json()).grants;
  const old = { expectedRole: role, expectedGrant: grantVersion };
  expect((await act({ action: "ungrant", ...old })).status).toBe(200);
  expect((await act({ action: "grant", role: "reader", ...old })).status).toBe(409);
  expect((await act({ action: "grant", role: "reader" })).status).toBe(409);
  expect(service.projects(token)).toEqual([]);
  expect((await act(grant)).status).toBe(200);
  service.taskWrite(token, { project, key: "t", action: "create", title: "task", expectedRevision: 0 });
  service.taskWrite(token, { project, key: "t", action: "claim", session: "run", expectedRevision: 1 });
  const before = readdirSync(dir, { recursive: true }).sort();
  for (const action of [{ action: "ungrant" }, { action: "grant", role: "reader" }])
    expect((await act({ ...action, ...old })).status).toBe(409);
  expect(service.taskList(token, { project }).items[0]).toMatchObject({ owner: member, revision: 2 });
  expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
});
