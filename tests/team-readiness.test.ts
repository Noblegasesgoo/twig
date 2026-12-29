import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-readiness-")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function deployed(run: (service: TeamService, url: string, home: string) => Promise<void>) {
  const home = join(root, "home");
  const service = new TeamService(home);
  try {
    const server = await startTeamServer(service, { port: 0 });
    try { await run(service, "http://127.0.0.1:" + server.port, home); }
    finally { await server.close(); }
  } finally { service.close(); }
}

async function ready(url: string, ok: boolean) {
  const result = await fetch(url + "/readyz");
  expect(result.status).toBe(ok ? 200 : 503);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({ ok });
  expect(await (await fetch(url + "/healthz")).json()).toEqual({ ok: true });
}

it("空库可用，断表和数据卷丢失返回脱敏 503，恢复后原进程重新就绪", () =>
  deployed(async (service, url, home) => {
    await ready(url, true);
    expect(readdirSync(home)).toEqual(["team.db"]);
    expect((await fetch(url + "/readyz", { headers: { Origin: "https://invalid.example" } })).status).toBe(403);
    expect((await fetch(url + "/readyz", { method: "POST" })).status).toBe(404);
    const db = new Database(join(home, "team.db"), { fileMustExist: true });
    try {
      db.exec("ALTER TABLE team_records RENAME TO private_records");
      await ready(url, false);
      expect(service.readiness().checks[0].status).toBe("fail");
      db.exec("ALTER TABLE private_records RENAME TO team_records");
    } finally { db.close(); }
    await ready(url, true);
    renameSync(home, home + "-offline");
    await ready(url, false);
    expect(existsSync(home)).toBe(false);
    renameSync(home + "-offline", home);
    await ready(url, true);
  }));

it("替换同名有效库或重新挂载空目录时拒绝旧连接报就绪，恢复原路径后通过", () =>
  deployed(async (service, url, home) => {
    const db = join(home, "team.db");
    renameSync(db, db + ".old");
    copyFileSync(db + ".old", db);
    await ready(url, false);
    expect(service.readiness().checks[0].status).toBe("fail");
    unlinkSync(db);
    renameSync(db + ".old", db);
    await ready(url, true);
    renameSync(home, home + "-old");
    const replacement = new TeamService(home);
    replacement.close();
    await ready(url, false);
    expect(service.readiness().checks[1].status).toBe("fail");
    renameSync(home, home + "-new");
    renameSync(home + "-old", home);
    await ready(url, true);
  }));

it("仅在任管理员可查看脱敏建议，拒绝符号链接及档案目录同名文件，探针不追加记录", () =>
  deployed(async (service, url, home) => {
    const admin = service.adminRotate(), member = service.addMember("sensitive-member");
    const post = (token: string, body = {}) => fetch(url + "/admin/readiness", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body),
    });
    expect((await post(member)).status).toBe(401);
    expect((await post(admin, { path: home })).status).toBe(400);
    const before = readFileSync(join(home, "team.db"));
    const audit = readdirSync(join(home, "audit"));
    const tasks = join(home, "tasks");
    symlinkSync(root, tasks, "dir");
    await ready(url, false);
    const response = await post(admin);
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const secret of [root, admin, member, "sensitive-member", "team.db"]) expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toMatchObject({
      backend: "sqlite", ready: false, checkedAt: expect.any(String),
      checks: [{ status: "pass" }, { status: "pass" }, { id: "archives", status: "fail", advice: expect.stringMatching(/权限/) }],
    });
    unlinkSync(tasks);
    writeFileSync(tasks, "secret");
    await ready(url, false);
    expect(readFileSync(tasks, "utf8")).toBe("secret");
    unlinkSync(tasks);
    await ready(url, true);
    expect((await (await post(admin)).json()).ready).toBe(true);
    expect(readdirSync(join(home, "audit"))).toEqual(audit);
    expect(before.equals(readFileSync(join(home, "team.db")))).toBe(true);
    service.adminRevoke();
    expect((await post(admin)).status).toBe(401);
  }));

for (const backend of ["mysql", "postgresql"]) {
  const url = process.env["TWIG_TEST_" + backend.toUpperCase() + "_URL"];
  it.skipIf(!url || process.env.TWIG_TEST_DISPOSABLE !== "1")(backend + " 探测真实团队表，无本地 SQLite 回退", async () => {
    vi.stubEnv("TWIG_TEAM_DATABASE_URL", url);
    await deployed(async (service, base, home) => {
      await ready(base, true);
      expect(service.readiness().backend).toBe(backend);
      expect(readdirSync(home)).toEqual([]);
    });
  });
}

const token = "q".repeat(43);
async function doctor(url: string) {
  const env = { PATH: process.env.PATH, HOME: root, TWIG_TEAM_HOME: join(root, "no-server"),
    TWIG_TEAM_TOKEN: token, TWIG_TEAM_DATABASE_URL: "invalid", TWIG_TEAM_URL: url };
  const result = await promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts", "team", "doctor"], { env })
    .then(data => ({ ...data, code: 0 }), err => err);
  expect(result.stdout + result.stderr).not.toContain(token);
  expect(existsSync(env.TWIG_TEAM_HOME)).toBe(false);
  return result;
}

it("doctor 只向已部署地址作匿名 GET，拒绝跳转、凭据和伪装的错误页，不读本地库配置", async () => {
  const seen: string[] = [];
  let redirect = false;
  const server = createServer((req, res) => {
    seen.push([req.method, req.url, req.headers.authorization, req.headers.cookie].join(" "));
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/healthz") return res.end('{"ok":true}');
    if (redirect) res.writeHead(302, { Location: "/" + token });
    res.end(JSON.stringify({ ok: true, error: token.repeat(50) }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const base = "http://127.0.0.1:" + address.port;
    for (redirect of [false, true]) {
      const result = await doctor(base + "/mcp");
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, live: true, ready: false });
      expect(seen.splice(0).sort()).toEqual(["GET /healthz  ", "GET /readyz  "]);
    }
    const invalid = await doctor(base + "/mcp?token=" + token);
    expect(invalid.code).toBe(1);
    expect(seen).toEqual([]);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}, 30000);

it("替换同名目录后，公有与私有写事务不写入替代卷或旧库", () =>
  deployed(async (service, _url, home) => {
    const project = "demo", token = service.addMember("alice");
    service.addProject(project, project);
    service.addMember("bob");
    service.grant(project, "alice", "editor");
    service.grant(project, "bob", "editor");
    const original = home + "-offline";
    renameSync(home, original);
    mkdirSync(home);
    const before = readdirSync(original, { recursive: true }).sort();
    expect(() => service.publish(token, { project, key: "a", kind: "spec", content: "test", expectedRevision: 0 }))
      .toThrow(expect.objectContaining({ code: "internal" }));
    expect(() => service.sendMessage(token, { project, to: "bob", content: "hello", requestId: "id" }))
      .toThrow(expect.objectContaining({ code: "internal" }));
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(original, { recursive: true }).sort()).toEqual(before);
    rmSync(home, { recursive: true });
    renameSync(original, home);
    expect(service.context(token, { project }).items).toEqual([]);
    expect(service.messages(token, { project, box: "sent" }).items).toEqual([]);
  }));
