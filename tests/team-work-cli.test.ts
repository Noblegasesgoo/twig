import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { startTeamServer } from "../src/mcp/teamServer.js";

describe("真实 CLI 与团队 MCP 的编辑协作", () => {
  const project = "shop", key = "refund", scope = ["api/src"];
  const candidate = { key, expectedRevision: 1, scope };
  let dir: string, file: string, owner: string, peer: string, team: TeamService;
  let server: Awaited<ReturnType<typeof startTeamServer>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "twig-work-cli-"));
    file = join(dir, "lease");
    team = new TeamService(join(dir, "server"));
    team.addProject(project, "Shop");
    owner = team.addMember("owner");
    peer = team.addMember("peer");
    for (const member of ["owner", "peer"]) team.grant(project, member, "editor");
    team.taskWrite(owner, { project, key, title: "退款", action: "create", expectedRevision: 0 });
    server = await startTeamServer(team, { port: 0 });
  });

  afterEach(async () => {
    await server?.close();
    team?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function cli(token: string, args: string[], input = "", lease = "") {
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "team", ...args, "--project", project], {
      env: { ...process.env, TWIG_HOME: join(dir, "client"), TWIG_TEAM_TOKEN: token,
        TWIG_TEAM_LEASE: lease, TWIG_TEAM_URL: "http://127.0.0.1:" + server.port + "/mcp" },
      timeout: 15000, killSignal: "SIGKILL",
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
    child.stdin.on("error", () => {}).end(input);
    const code = await new Promise(resolve => child.once("close", resolve));
    for (const secret of [owner, peer, lease].filter(Boolean)) expect(out + err).not.toContain(secret);
    return { out, err, code };
  }

  const claim = (path: string) => ["auto-claim", "--session", "one", "--lease-file", path, "--confirm"];
  const edit = (path: string) => ["edit-check", "--session", "one", "--key", key, "--scope", path];

  it("领取必须明确确认，保存私有租约，预检可作为编辑命令的退出门禁", async () => {
    const data = JSON.stringify([candidate]);
    const no = await cli(owner, edit("api/src/test.ts"));
    expect(no.code, no.err).toBe(2);
    expect(JSON.parse(no.out)).toMatchObject({ canEdit: false, canClaim: true });
    expect((await cli(owner, claim(file).slice(0, -1), data)).code).toBe(1);
    expect((await cli(owner, [...claim(file), "false"], data)).code).toBe(1);
    expect(existsSync(file)).toBe(false);
    const ok = await cli(owner, claim(file), data);
    expect(ok.code, ok.err).toBe(0);
    const lease = readFileSync(file, "utf8").trim();
    expect(lease).toMatch(/^[\w-]{43}$/);
    expect(ok.out + ok.err).not.toContain(lease);
    expect(JSON.parse(ok.out)).toEqual({ key, state: "active", revision: 2, expiresAt: expect.any(String) });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    expect((await cli(owner, edit("api/src/test.ts"), "", lease)).code).toBe(0);
    const outside = await cli(owner, edit("api/src2/test.ts"), "", lease);
    expect(outside.code).toBe(2);
    expect(JSON.parse(outside.out).uncovered).toEqual(["api/src2/test.ts"]);
    const repeat = await cli(owner, claim(file + ".other"), data);
    expect(repeat.code).toBe(1);
    expect(existsSync(file + ".other")).toBe(false);
  }, 30000);

  it("不覆盖文件或跟随链接，解析错误和凭证误填不会写入服务端", async () => {
    writeFileSync(file, "keep");
    const data = JSON.stringify([candidate]);
    expect((await cli(owner, claim(file), data)).code).toBe(1);
    if (process.platform !== "win32") {
      symlinkSync(file, file + ".link");
      expect((await cli(owner, claim(file + ".link"), data)).code).toBe(1);
    }
    expect(readFileSync(file, "utf8")).toBe("keep");
    for (const bad of ["[", "[]", JSON.stringify([{ ...candidate, scope: ["api/" + owner] }])]) {
      expect((await cli(owner, claim(file + ".new"), bad)).code).toBe(1);
    }
    expect(existsSync(file + ".new")).toBe(false);
    expect(team.taskCheck(owner, { project, key, scope })).toMatchObject({ revision: 1, canClaim: true });
  }, 25000);

  it("候选 JSON 解码后也拒绝夹带环境租约的路径", async () => {
    const lease = "a".repeat(43);
    const data = JSON.stringify([{ ...candidate, scope: ["api/file-" + lease] }]).replace(lease, "\\u0061".repeat(43));
    const result = await cli(owner, claim(file), data, lease);
    expect(result).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/凭证/) });
    expect(existsSync(file)).toBe(false);
    expect(team.taskCheck(owner, { project, key, scope })).toMatchObject({ revision: 1, canClaim: true });
  }, 20000);

  it("等待领取时文件被替换，不向移走的文件写租约，也不删除替代文件", async () => {
    const original = team.autoClaim.bind(team);
    vi.spyOn(team, "autoClaim").mockImplementationOnce((token, input) => {
      renameSync(file, file + ".moved");
      writeFileSync(file, "keep");
      return original(token, input);
    });
    const result = await cli(owner, claim(file), JSON.stringify([candidate]));
    expect(result).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/保存租约失败/) });
    expect(readFileSync(file, "utf8")).toBe("keep");
    expect(statSync(file + ".moved").size).toBe(0);
    expect(team.taskCheck(owner, { project, key, scope })).toMatchObject({ revision: 2, canClaim: false });
  }, 20000);

  it("领取响应与候选不符或检查响应缺少拟改路径时拒绝继续", async () => {
    const original = team.autoClaim.bind(team);
    let lease = "";
    vi.spyOn(team, "autoClaim").mockImplementationOnce((token, input) => {
      const result = original(token, input);
      lease = result.lease!;
      return { ...result, key: "other" };
    });
    const result = await cli(owner, claim(file), JSON.stringify([candidate]));
    expect(result).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/领取响应异常/) });
    expect(existsSync(file)).toBe(false);
    const check = team.editCheck.bind(team);
    vi.spyOn(team, "editCheck").mockImplementationOnce((token, input) => ({ ...check(token, input), scope: [] }));
    expect(await cli(owner, edit("api/src/x"), "", lease)).toMatchObject({ code: 1, out: "" });
  }, 20000);

  it("通过标准输入申请和批准，原会话立即失权，收到交接后才能再领", async () => {
    const { lease } = team.taskWrite(owner, { ...candidate, project, action: "claim", session: "one" });
    const req = await cli(peer, ["handoff", "request", key, "--revision", "2", "--reason-stdin"], "我已完成联调");
    expect(req.code, req.err).toBe(0);
    const { id } = JSON.parse(req.out);
    expect(JSON.parse((await cli(owner, ["handoff", "list", "--key", key])).out).items[0])
      .toMatchObject({ id, status: "pending", reason: "我已完成联调" });
    const accept = ["handoff", "accept", id];
    expect((await cli(owner, accept, "草案")).code).toBe(1);
    expect((await cli(owner, accept, "凭据 " + lease, lease)).code).toBe(1);
    const done = await cli(owner, accept, "接口就绪", lease);
    expect(done.code, done.err).toBe(0);
    expect(JSON.parse(done.out)).toMatchObject({ id, status: "accepted", handoffRevision: 3 });
    expect((await cli(owner, edit("api/src/x"), "", lease)).code).toBe(2);
    expect(JSON.parse((await cli(peer, ["handoff", "list", "--sent"])).out).items[0].status).toBe("accepted");
    const next = await cli(peer, claim(file), JSON.stringify([{ ...candidate, expectedRevision: 3 }]));
    expect(next.code, next.err).toBe(0);
    expect(readFileSync(file, "utf8").trim()).not.toBe(lease);
  }, 30000);
});
