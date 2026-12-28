import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamError, TeamService } from "../src/services/teamService.js";
import { startTeamServer } from "../src/mcp/teamServer.js";

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const project = "shop", key = "api";
const run = ["run", "--project", project, "--key", key], runs = ["runs", "--project", project];
const node = ["--", process.execPath, "-e"];

describe("本机命令通过真实 CLI 与团队 MCP 报告执行状态", () => {
  let dir: string, token: string, lease: string, team: TeamService;
  let server: Awaited<ReturnType<typeof startTeamServer>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "twig-run-cli-"));
    team = new TeamService(join(dir, "server"));
    team.addProject(project, "Shop");
    token = team.addMember("alice");
    team.grant(project, "alice", "editor");
    team.taskWrite(token, { project, key, title: "API", action: "create", expectedRevision: 0 });
    lease = team.taskWrite(token, { project, key, action: "claim", expectedRevision: 1, session: "one" }).lease!;
    server = await startTeamServer(team, { port: 0 });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    team?.close();
    rmSync(dir, { force: true, recursive: true });
  });

  async function cli(args: string[], options: { lease?: string; interrupt?: boolean; fast?: boolean } = {}) {
    // 仅在测试子进程内加快 30 秒心跳，生产命令没有自定义间隔或运行时注入接口。
    const preload = options.fast ? ["--import", "data:text/javascript," + encodeURIComponent(
      "const tick = setInterval; globalThis.setInterval = (f, ms, ...args) => tick(f, ms === 30000 ? 60 : ms, ...args);"
    )] : [];
    const child = spawn(process.execPath, ["--import", loader, ...preload, resolve("src/cli.ts"), "team", ...args], {
      cwd: dir,
      env: { ...process.env, TWIG_HOME: join(dir, "client"), TWIG_TEAM_TOKEN: token, TWIG_OTHER_SECRET: "private",
        TWIG_TEAM_LEASE: options.lease ?? lease, TWIG_TEAM_URL: "http://127.0.0.1:" + server.port + "/mcp" },
      timeout: 15_000, killSignal: "SIGKILL",
    });
    let out = "", err = "";
    child.stdin.on("error", () => {}).end("input");
    child.stdout.setEncoding("utf8").on("data", chunk => {
      out += chunk;
      if (options.interrupt && out.includes("ready")) child.kill("SIGTERM");
    });
    child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
    const code = await new Promise(resolve => child.once("close", resolve));
    for (const secret of [token, lease, options.lease].filter(Boolean)) expect(out + err).not.toContain(secret);
    return { code, out, err };
  }

  it("只上报白名单字段，命令、参数、环境、路径、输入和输出均留在本机；按最新版本再次启动", async () => {
    const original = team.runReport.bind(team);
    const reports = vi.spyOn(team, "runReport").mockImplementation((token, input) => ({
      ...original(token, input), command: "invalid-server-command", args: ["untrusted"],
    }));
    const script = `
      if (Object.keys(process.env).some(k => /^TWIG_/i.test(k))) process.exit(10);
      console.log(require("node:fs").readFileSync(0, "utf8"), JSON.stringify(process.argv.slice(1)));
      console.error("local-stderr");
    `;
    const args = ["--project", "local-only", "--", "hello world", "$(echo must-stay-literal)"];
    expect(await cli([...run, "--step", "test", ...node, script, "--", ...args]))
      .toEqual({ code: 0, out: "input " + JSON.stringify(args) + "\n", err: "local-stderr\n" });
    const page = await cli([...runs, "--key", key, "--limit", "1", "--offset", "0"], { lease: "" });
    expect(page.code, page.err).toBe(0);
    const { items: [item], nextOffset } = JSON.parse(page.out);
    expect(nextOffset).toBeNull();
    expect(item).toMatchObject({ project, key, state: "succeeded", step: "test", exitCode: 0, revision: 2 });
    expect(item).not.toHaveProperty("command");
    expect(reports.mock.calls.map(call => call[1])).toEqual([
      { project, key, lease, action: "start", expectedRevision: 0, step: "test" },
      { project, key, lease, action: "succeed", runId: item.runId, exitCode: 0 },
    ]);
    const file = join(dir, "lease");
    writeFileSync(file, lease + "\n", { mode: 0o600 });
    const failure = await cli([...run, "--lease-file", file, ...node, "process.exit(17)"], { lease: "" });
    expect(failure.code, failure.err).toBe(17);
    expect(reports.mock.calls[2][1]).toEqual({ project, key, lease, action: "start", expectedRevision: 2, step: "other" });
    expect(team.runs(token, { project }).items[0]).toMatchObject({ state: "failed", revision: 4, exitCode: 17 });
    expect(team.taskList(token, { project, key }).items[0]).toMatchObject({ revision: 2, state: "active" });
  }, 30_000);

  it("没有明确分隔符、租约无效、步骤非法或启动响应被替换时都不执行", async () => {
    const cmd = [...node, "console.log('must-not-run')"];
    const original = team.runReport.bind(team);
    const reports = vi.spyOn(team, "runReport");
    for (const args of [[...run, ...cmd.slice(1)], [...run, "extra", ...cmd], [...run, "--step", "unknown", ...cmd]]) {
      expect(await cli(args)).toMatchObject({ code: 1, out: "" });
    }
    expect(reports).not.toHaveBeenCalled();
    expect(await cli([...run, ...cmd], { lease: "b".repeat(43) })).toMatchObject({ code: 1, out: "" });
    reports.mockImplementationOnce((t, input) => ({ ...original(t, input), runId: "bad-id" }));
    expect(await cli([...run, ...cmd])).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/启动响应/) });
  }, 40_000);

  it("拒绝被父命令选项占用的分隔符，参数解析报错不回显令牌和租约", async () => {
    const cmd = [...node, "console.log('must-not-run')"];
    writeFileSync(join(dir, "local.js"), "console.log(1)");
    expect(await cli([...run, "--data-dir", "--", process.execPath, "local.js"])).toMatchObject({ code: 1, out: "" });
    expect(await cli([...run, "--lease=" + lease, ...cmd])).toMatchObject({ code: 1, out: "" });
    expect(await cli([...runs, "--token=" + token])).toMatchObject({ code: 1, out: "" });
    expect((await cli([...runs, "--token=short.invalid"])).err).not.toContain("short.invalid");
    expect(team.runs(token, { project }).items).toEqual([]);
  }, 25_000);

  it.skipIf(process.platform === "win32")("不读取非私有文件、链接或来源冲突的租约", async () => {
    const file = join(dir, "private-file");
    writeFileSync(file, lease);
    chmodSync(file, 0o644);
    symlinkSync(file, file + ".link");
    const args = (path: string) => [...run, "--lease-file", path, ...node, "console.log(1)"];
    expect(await cli(args(file), { lease: "" })).toMatchObject({ code: 1, out: "" });
    chmodSync(file, 0o600);
    expect(await cli(args(file + ".link"), { lease: "" })).toMatchObject({ code: 1, out: "" });
    expect(await cli(args(file))).toMatchObject({ code: 1, out: "" });
    expect(team.runs(token, { project }).items).toEqual([]);
  }, 25_000);

  it("启动本机命令失败仍上报，结束上报失败时警告并保留本机退出码", async () => {
    const missing = join(dir, "missing-program");
    const result = await cli([...run, "--", missing]);
    expect(result.code, result.err).toBe(127);
    expect(result.err).not.toContain(missing);
    expect(team.runs(token, { project }).items[0]).toMatchObject({ state: "failed", exitCode: 127 });
    const original = team.runReport.bind(team);
    vi.spyOn(team, "runReport").mockImplementation((t, input) => {
      if ((input as { action: string }).action === "succeed") throw new TeamError("forbidden");
      return original(t, input);
    });
    expect(await cli([...run, ...node, "console.log('done')"]))
      .toMatchObject({ code: 0, out: "done\n", err: expect.stringMatching(/结束上报未确认/) });
  }, 20_000);

  it.skipIf(process.platform === "win32")("终止信号转发给子进程并报告取消，不上报退出码", async () => {
    const reports = vi.spyOn(team, "runReport");
    const result = await cli([...run, ...node, "console.log('ready');setTimeout(() => {}, 5000)"], { interrupt: true });
    expect(result.code, result.err).toBe(143);
    expect(reports.mock.calls.at(-1)?.[1]).toEqual({ project, key, action: "cancel", lease, runId: expect.any(String) });
    expect(team.runs(token, { project }).items[0].state).toBe("cancelled");
  }, 20_000);

  const waitForBeat = `
    const timer = setInterval(() => {
      if (require("node:fs").existsSync("beat")) {
        clearInterval(timer);
        process.exitCode = 8;
      }
    }, 10);
    setTimeout(() => process.exit(99), 8000).unref();
  `;

  it("命令退出时等待仍在途的心跳，完成后仅发一次终态", async () => {
    const original = team.runReport.bind(team);
    const actions: string[] = [];
    Object.assign(team, {
      async runReport(t: string, input: { action: string }) {
        actions.push(input.action);
        if (input.action === "heartbeat") {
          writeFileSync(join(dir, "beat"), "");
          await new Promise(resolve => setTimeout(resolve, 350));
          actions.push("heartbeat-ack");
        }
        return original(t, input);
      },
    });
    const result = await cli([...run, ...node, waitForBeat], { fast: true });
    expect(result).toEqual({ code: 8, out: "", err: "" });
    expect(actions).toEqual(["start", "heartbeat", "heartbeat-ack", "fail"]);
  }, 20_000);

  it("心跳断线后重试，拒绝授权后停止心跳，仍等待命令完成并单独尝试终态", async () => {
    const original = team.runReport.bind(team);
    let beats = 0;
    const reports = vi.spyOn(team, "runReport").mockImplementation((t, input) => {
      if ((input as { action: string }).action === "heartbeat") {
        if (++beats === 1) throw new TeamError("unavailable");
        writeFileSync(join(dir, "beat"), "");
        throw new TeamError("forbidden");
      }
      return original(t, input);
    });
    const result = await cli([...run, ...node, waitForBeat + "setTimeout(() => {}, 500)"], { fast: true });
    expect(result.code, result.err).toBe(8);
    expect(result.err).toMatch(/下轮重试/);
    expect(result.err).toMatch(/心跳已停止/);
    expect(reports.mock.calls.map(([, input]) => (input as { action: string }).action))
      .toEqual(["start", "heartbeat", "heartbeat", "fail"]);
  }, 20_000);
});
