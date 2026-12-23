import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { inviteOrigin } from "../src/services/teamLinks.js";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { handleTeamPage } from "../src/web/team.js";

let root: string, service: TeamService, server: Awaited<ReturnType<typeof startTeamServer>>, base: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "twig-join-"));
  service = new TeamService(root);
  service.addProject("api", "接口");
  server = await startTeamServer(service, { port: 0 });
  base = "http://127.0.0.1:" + server.port;
});
afterEach(async () => {
  await server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
});

const post = (action: string, args: unknown, origin = base, type = "application/json") =>
  fetch(base + "/join/" + action, { method: "POST", headers: { Origin: origin, "Content-Type": type },
    body: JSON.stringify(args) });
const create = () => service.inviteCreate({ project: "api", member: "new", role: "reader", ttlMinutes: 10 });

it("自定义非回环监听地址不能用于未配置 HTTPS 的邀请或管理入口", async () => {
  for (const url of ["/join", "/join/preview", "/join/redeem", "/admin", "/admin/data", "/admin/action"]) {
    const headers = { host: "192.0.2.1:8578" };
    const req = { url, headers, method: url.endsWith("join") || url.endsWith("admin") ? "GET" : "POST" };
    const codes: number[] = [];
    const res = { setHeader() {}, writeHead(status: number) { codes.push(status); }, end() {} };
    await handleTeamPage(req as IncomingMessage, res as unknown as ServerResponse, service);
    expect(codes).toEqual([403]);
  }
});

it("只允许 HTTPS 源或本机开发地址，页面只发放清单中的资源", async () => {
  for (const invalid of [undefined, "http://twig.example", "https://user@twig.example", "https://twig.example/join",
    "https://twig.example#frag", "https://twig.example?a", "http://127.0.0.1.evil.test"]) {
    expect(() => inviteOrigin(invalid)).toThrow();
  }
  expect(inviteOrigin(base)).toBe(base);
  expect(inviteOrigin("https://twig.example:443/")).toBe("https://twig.example");
  const { code } = create();
  const page = await fetch(base + "/join#" + code);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  const text = await page.text();
  expect(text).not.toContain(code);
  expect(text).toContain("/team-assets/join.js");
  const script = await (await fetch(base + "/team-assets/join.js")).text();
  for (const tool of ["team_edit_check", "team_auto_claim", "team_handoff_requests"]) expect(script).toContain(tool);
  for (const path of ["/join/redeem", "/join?code=x", "/team-assets/team.db", "/team-assets/%2e%2e%2fpackage.json"]) {
    expect((await fetch(base + path)).status).toBe(404);
  }
});

it("预览不领取，拒绝跨域和身份篡改，并发同一邀请只能签发一个成员令牌", async () => {
  const { code, id } = create();
  const input = { code };
  expect((await post("redeem", input, "https://elsewhere.example")).status).toBe(403);
  expect((await post("redeem", input, base, "text/plain")).status).toBe(400);
  expect((await post("redeem", { code: "x".repeat(2048) })).status).toBe(400);
  for (const extra of [{ role: "editor" }, { member: "alice" }, { project: "finance" }]) {
    expect((await post("redeem", { code, ...extra })).status).toBe(400);
  }
  const preview = await (await post("preview", input)).json();
  expect(preview).toEqual({ id, project: "api", member: "new", role: "reader", expiresAt: expect.any(String) });
  expect(service.access().members).toHaveLength(0);
  const replies = await Promise.all([post("redeem", input), post("redeem", input)]);
  expect(replies.map(r => r.status).sort()).toEqual([200, 400]);
  const accepted = replies.find(r => r.ok)!;
  expect(accepted.headers.get("cache-control")).toBe("no-store");
  const { token } = await accepted.json();
  expect(service.start(token, { project: "api" })).toMatchObject({ member: "new", role: "reader" });
  const error = await (await post("preview", input)).json();
  expect(error).toEqual({ code: "unavailable" });
  expect(await (await post("preview", { code: "f".repeat(43) })).json()).toEqual(error);
  expect(service.access().members).toEqual([{ member: "new", active: true }]);
});
