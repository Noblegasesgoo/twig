import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { startTeamServer } from "../src/mcp/teamServer.js";

const project = "demo", key = "release", session = "one";
const root = { project, key }, draft = { ...root, title: "发布", scope: ["api/src"] };
const schedule = ["schedule", "--key", key, "--session", session];
let dir: string, file: string, owner: string, peer: string, team: TeamService;
let server: Awaited<ReturnType<typeof startTeamServer>>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-plan-cli-"));
  file = join(dir, "lease");
  team = new TeamService(join(dir, "server"));
  team.addProject(project, project);
  owner = team.addMember("owner");
  peer = team.addMember("peer");
  for (const id of ["owner", "peer"]) team.grant(project, id, "editor");
  server = await startTeamServer(team, { port: 0 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
  team.close();
  rmSync(dir, { recursive: true, force: true });
});

async function cli(args: string[], input = "", lease = "") {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "team", ...args, "--project", project], {
    env: { ...process.env, TWIG_HOME: join(dir, "client"), TWIG_TEAM_TOKEN: owner, TWIG_TEAM_LEASE: lease,
      TWIG_TEAM_URL: "http://127.0.0.1:" + server.port + "/mcp" },
    timeout: 15000, killSignal: "SIGKILL",
  });
  let out = "", err = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
  child.stdin.on("error", () => {}).end(input);
  const code = await new Promise(resolve => child.once("close", resolve));
  for (const secret of [owner, peer, lease].filter(Boolean)) expect(out + err).not.toContain(secret);
  return { code, out, err };
}

const claim = () => cli([...schedule, "--claim", "--lease-file", file]);
function apply() {
  team.applyPlan(owner, { ...draft, planHash: team.plan(owner, draft).planHash, optIn: true });
}

it("调度候选与计划任务不一致时不发起领取", async () => {
  apply();
  const response = team.schedule(owner, root);
  const spy = vi.spyOn(team, "schedule");
  const write = vi.spyOn(team, "autoClaim");
  for (const patch of [{ scope: ["api/other"] }, { key: "unrelated" }, { expectedRevision: 2 }]) {
    spy.mockReturnValueOnce({ ...response, candidates: [{ ...response.candidates[0], ...patch }] });
    expect(await claim()).toMatchObject({ code: 1, out: "" });
    expect(write).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  }
}, 30000);

it.each(["rulesChanged", "hasUnscopedLeases"] as const)("遇到 %s 保留调度警告并暂停自动领取", async flag => {
  apply();
  if (flag === "rulesChanged") team.publish(owner, { project, key: "rules", kind: "spec", expectedRevision: 0, content: "新规范" });
  else {
    team.taskWrite(peer, { project, key: "old", title: "未声明范围", expectedRevision: 0, action: "create" });
    team.taskWrite(peer, { project, key: "old", session: "other", expectedRevision: 1, action: "claim" });
  }
  expect(JSON.parse((await cli(schedule)).out)[flag]).toBe(true);
  expect(await claim()).toMatchObject({ code: 1, out: "", err: expect.stringContaining(flag) });
  expect(existsSync(file)).toBe(false);
  expect(team.schedule(owner, root).candidates[0].expectedRevision).toBe(1);
}, 20000);

it("真实 CLI 从预览到交接，租约只入新文件，申请理由与多余响应字段不输出", async () => {
  const plan = ["plan", "--key", key, "--title", draft.title, "--steps-stdin"];
  const task = "backend", steps = JSON.stringify([{ key: task, title: "接口", scope: draft.scope }]);
  const preview = await cli(plan, steps);
  expect(preview.code, preview.err).toBe(0);
  const { planHash } = JSON.parse(preview.out);
  expect(team.taskList(owner, { project }).items).toEqual([]);
  expect(await cli([...plan, "--apply", planHash], steps)).toMatchObject({ code: 0 });
  const active = await claim();
  expect(active.code, active.err).toBe(0);
  expect(JSON.parse(active.out)).toEqual({ key: task, revision: 2, state: "active", expiresAt: expect.any(String) });
  const lease = readFileSync(file, "utf8").trim();
  expect(lease).toMatch(/^[\w-]{43}$/);
  expect(active.out + active.err).not.toContain(lease);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  const reason = "私下约定";
  const { id } = team.handoffRequest(peer, { project, key: task, action: "request", expectedRevision: 2, reason });
  const args = ["auto-handoff", "--key", task, "--session", session, "--revision", "2", "--recipients", "peer",
    "--progress-stdin"];
  expect(await cli(args, "已联调", lease)).toMatchObject({ code: 1, out: "" });
  const accept = team.autoHandoff.bind(team);
  vi.spyOn(team, "autoHandoff").mockImplementationOnce((token, input) => ({ ...accept(token, input), reason, extra: reason }));
  const accepted = await cli([...args, "--opt-in"], "已联调", lease);
  expect(accepted.code, accepted.err).toBe(0);
  expect(JSON.parse(accepted.out)).toMatchObject({ id, key: task, status: "accepted", requester: "peer", handoffRevision: 3 });
  expect(accepted.out + accepted.err).not.toContain(reason);
  expect(team.taskList(peer, { project, key: task }).items).toMatchObject([
    { state: "handoff", to: "peer", progress: "已联调", revision: 3 },
  ]);
  expect(team.schedule(owner, root).candidates).toEqual([]);
}, 30000);

it("交接响应成员不在名单时拒绝报成功，提示查询真实任务状态", async () => {
  apply();
  const task = key + "-api";
  const { lease } = team.taskWrite(owner, { project, key: task, expectedRevision: 1, session, action: "claim" });
  team.handoffRequest(peer, { project, key: task, action: "request", expectedRevision: 2 });
  const accept = team.autoHandoff.bind(team);
  vi.spyOn(team, "autoHandoff").mockImplementationOnce((token, input) => ({ ...accept(token, input), requester: "other" }));
  const result = await cli(["auto-handoff", "--key", task, "--session", session, "--revision", "2",
    "--recipients", "peer", "--opt-in", "--progress-stdin"], "已完成", lease);
  expect(result).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/交接响应异常/) });
  expect(team.taskList(owner, { project, key: task }).items).toMatchObject([{ state: "handoff", to: "peer" }]);
}, 20000);

it.each(["rulesChanged", "hasUnscopedLeases"])("调度后领取前出现 %s 时写锁内暂停，显式领取仍可用", async flag => {
  apply();
  const schedule = team.schedule(owner, root);
  const original = team.autoClaim.bind(team);
  vi.spyOn(team, "autoClaim").mockImplementationOnce((token, input) => {
    if (flag === "rulesChanged") team.publish(peer, { project, key: "new", content: "更新", kind: "spec", expectedRevision: 0 });
    else {
      team.taskWrite(peer, { project, key: "other", action: "create", title: "其他", expectedRevision: 0 });
      team.taskWrite(peer, { project, key: "other", action: "claim", session: "peer", expectedRevision: 1 });
    }
    return original(token, input);
  });
  expect(await claim()).toMatchObject({ code: 1, out: "" });
  expect(existsSync(file)).toBe(false);
  expect(team.schedule(owner, root)[flag]).toBe(true);
  const { candidates } = schedule;
  expect(team.taskEvents(owner, { project }).items.filter(row => row.key === candidates[0].key)).toHaveLength(1);
  expect(team.autoClaim(owner, { project, candidates, optIn: true, session }).revision).toBe(2);
}, 20000);
