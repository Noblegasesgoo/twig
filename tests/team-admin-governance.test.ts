import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";

const project = "atlas", member = "mei";
const subject = { project, member };
const save = { ...subject, action: "update", expectedRole: "editor", expectedRevision: 0, denied: ["tasks"] };
let service: TeamService, server: Awaited<ReturnType<typeof startTeamServer>>;
let dir: string, origin: string, admin: string, token: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-web-governance-"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  token = service.addMember(member);
  service.addProject(project, "白桦");
  service.grant(project, member, "editor");
  server = await startTeamServer(service, { port: 0 });
  origin = "http://127.0.0.1:" + server.port;
});
afterEach(async () => {
  await server.close();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

function post(path: string, input: object, key = admin, from = origin) {
  return fetch(origin + "/admin/" + path, {
    method: "POST", body: JSON.stringify(input),
    headers: { Origin: from, "Content-Type": "application/json", Authorization: "Bearer " + key },
  });
}

it("权限与报表仅接受同源管理员 POST，拒绝成员令牌、已吊销令牌和网页备份请求", async () => {
  const endpoints = [["permissions", save], ["reports", { project }]] as const;
  for (const [path, input] of endpoints) {
    expect((await fetch(origin + "/admin/" + path)).status).toBe(404);
    expect((await post(path, input, token)).status).toBe(401);
    expect((await post(path, input, admin, "https://other.example")).status).toBe(403);
  }
  expect((await post("reports", { project, export: true })).status).toBe(400);
  for (const path of ["backup", "restore"]) expect((await post(path, {})).status).toBe(404);
  service.adminRevoke();
  for (const [path, input] of endpoints) expect((await post(path, input)).status).toBe(401);
  expect(service.permissions(token, { project })).toMatchObject({ revision: 0, denied: [] });
});

it("管理页按角色与版本保存和重置，报表可查对应审计，落盘记录与生效权限一致", async () => {
  const initial = await post("permissions", subject);
  expect(initial.headers.get("cache-control")).toBe("no-store");
  expect(await initial.json()).toMatchObject({ ...subject, role: "editor", revision: 0, denied: [] });
  service.grant(project, member, "reader");
  expect((await post("permissions", { ...save, denied: ["sources"] })).status).toBe(409);
  expect((await post("permissions", { ...save, expectedRole: "reader" })).status).toBe(400);
  service.grant(project, member, "editor");
  const changed = await (await post("permissions", save)).json();
  expect(changed).toMatchObject({ ...subject, denied: ["tasks"], revision: 1 });
  expect(changed.effective).toEqual(["records", "memory", "messages", "sources"]);
  expect((await post("permissions", save)).status).toBe(409);
  const reset = { ...subject, expectedRole: "editor", action: "reset", expectedRevision: 1 };
  const restored = await (await post("permissions", reset)).json();
  expect(restored).toMatchObject(service.permissions(token, { project }));
  expect(restored).toMatchObject({ revision: 2, denied: [] });
  const records = readdirSync(join(dir, "records")).map(name =>
    JSON.parse(readFileSync(join(dir, "records", name), "utf8"))).sort((a, b) => a.revision - b.revision);
  expect(records).toMatchObject([1, 2].map(revision => ({ kind: "permissions", key: member, project, revision })));
  expect(records.map(row => JSON.parse(row.content))).toEqual([{ denied: ["tasks"] }, { denied: [] }]);
  const response = await post("reports", { project, actor: "@admin", action: "permissions.tasks_revoked" });
  expect(response.headers.get("cache-control")).toBe("no-store");
  const report = await response.json();
  expect(report.audit.items).toMatchObject([{ project, actor: "@admin", target: member,
    action: "permissions.tasks_revoked", revision: 1 }]);
  for (const secret of [admin, token]) expect(JSON.stringify(report)).not.toContain(secret);
});

it("管理页旧表单不能跨越撤权重授、角色回切或同角色再授权，其他成员和项目互不影响", async () => {
  const read = async () => (await post("permissions", subject)).json();
  const original = await read();
  expect(original.grantVersion).toBeGreaterThan(0);
  expect(service.permissions(token, { project })).not.toHaveProperty("grantVersion");
  const peer = new TeamService(dir);
  try {
    peer.addProject("other", "橡树");
    peer.grant("other", member, "editor");
    peer.addMember("lin");
    peer.grant(project, "lin", "editor");
    expect(await read()).toEqual(original);
    for (const mode of ["remove", "cycle", "repeat"]) {
      const before = await read();
      if (mode === "remove") peer.ungrant(project, member);
      if (mode === "cycle") peer.grant(project, member, "reader");
      peer.grant(project, member, "editor");
      expect((await post("permissions", { ...save, expectedGrant: before.grantVersion })).status).toBe(409);
      const fresh = await read();
      expect(fresh.grantVersion).toBeGreaterThan(before.grantVersion);
      expect(fresh).toMatchObject({ revision: 0, denied: [], role: "editor" });
    }
    const { grantVersion } = await read();
    const response = await post("permissions", { ...save, expectedGrant: grantVersion });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ grantVersion, revision: 1, denied: ["tasks"] });
    expect(readdirSync(join(dir, "records"))).toHaveLength(1);
    expect(service.hostReports({ project, action: "permissions.tasks_revoked" }).audit.items).toHaveLength(1);
  } finally { peer.close(); }
});

it("通过邀请授予的项目权限同样有授权版本", async () => {
  const invite = service.inviteCreate({ project, member: "new", role: "reader", ttlMinutes: 5 });
  const { token: invited } = service.inviteRedeem(invite.code);
  const view = service.hostPermissions({ project, member: "new" });
  expect(view.grantVersion).toBe(service.hostReports({ project, action: "invite.redeem" }).audit.items[0].id);
  expect(service.permissions(invited, { project })).not.toHaveProperty("grantVersion");
});
