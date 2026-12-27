import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { digest } from "../src/services/teamAdmin.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

let dir: string, service: TeamService, alice: string, bob: string, eve: string, lease: string;
const project = "demo", key = "支付🌱", session = "original", progress = "已接通，待联调";
const request = { project, key, action: "request", expectedRevision: 2, reason: "私下商定的接手原因" };
const command = () => ({ project, key, expectedRevision: 2, session, lease, optIn: true, recipients: ["bob", "eve"], progress });
const err = (code: string) => expect.objectContaining({ code });
const files = (folder: string) => readdirSync(join(dir, folder)).sort().map(name =>
  JSON.parse(readFileSync(join(dir, folder, name), "utf8")));
const snapshot = () => ["tasks", "records", "audit"].map(files);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-auto-handoff-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  service.addProject(project, project);
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  eve = service.addMember("eve");
  for (const member of ["alice", "bob", "eve"]) service.grant(project, member, "editor");
  service.taskWrite(alice, { project, key, action: "create", title: key, expectedRevision: 0 });
  lease = service.taskWrite(alice, { project, key, action: "claim", expectedRevision: 1, session }).lease!;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  service.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("按名单顺序同意首个有效申请，复用共享进度、保密原因，交接后仍需本人领取", () => {
  service.taskWrite(alice, { project, key, action: "progress", expectedRevision: 2, lease, progress });
  const pending = service.handoffRequest(bob, { ...request, expectedRevision: 3 });
  service.handoffRequest(eve, { ...request, expectedRevision: 3 });
  const input = { ...command(), expectedRevision: 3, recipients: ["missing", "bob", "eve"], progress: undefined };
  const result = service.autoHandoff(alice, input);
  const { reason, ...summary } = pending;
  expect(result).toEqual({ ...summary, status: "accepted", resolvedAt: expect.any(String), handoffRevision: 4 });
  service.close();
  service = new TeamService(dir);
  expect(service.handoffRequests(alice, { project }).items).toMatchObject([
    { requester: "eve", status: "stale" }, { ...result, reason },
  ]);
  const tasks = service.taskEvents(eve, { project }).items;
  expect(tasks.at(-1)).toMatchObject({ action: "handoff", to: "bob", revision: 4, progress });
  expect(files("tasks").sort((a, b) => a.cursor - b.cursor)).toEqual(tasks);
  const audit = files("audit").filter(entry => entry.action === "task.handoff");
  expect(audit).toMatchObject([{ actor: "alice", project, target: key, revision: 4 }]);
  const rows = files("records").filter(row => row.key === pending.id).sort((a, b) => a.revision - b.revision);
  expect(rows).toMatchObject([{ revision: 1, author: "bob" }, { revision: 2, author: "alice" }]);
  const repos = new TeamRepositories(join(dir, "team.db"));
  try {
    expect(repos.library(project, "handoff_request", { key: pending.id })).toEqual([rows[1]]);
    expect(repos.handoffRequestRows(project, "alice", { id: pending.id, box: "inbox", limit: 1 }))
      .toMatchObject([{ content: rows[0].content, resolution: rows[1].content }]);
    expect(repos.matchesLease(project, key, digest(lease))).toBe(false);
  } finally { repos.close(); }
  expect(JSON.stringify([result, tasks, audit, rows[1]])).not.toContain(request.reason);
  for (const secret of [alice, bob, lease, digest(lease), digest(alice)]) {
    expect(JSON.stringify([result, snapshot()])).not.toContain(secret);
  }
  const after = snapshot();
  expect(() => service.autoHandoff(alice, input)).toThrow(err("conflict"));
  expect(snapshot()).toEqual(after);
  expect(service.taskCheck(eve, { project, key }).canClaim).toBe(false);
  expect(service.taskCheck(bob, { project, key }).canClaim).toBe(true);
  expect(service.taskWrite(bob, { project, key, action: "claim", session: "next", expectedRevision: 4 }))
    .toMatchObject({ owner: "bob", state: "active", lease: expect.any(String) });
});

it("按项目与任务精确匹配，名单末位的有效申请即使不在收件箱首页也能选中", () => {
  const other = "other";
  service.addProject(other, other);
  for (const member of ["alice", "bob"]) service.grant(other, member, "editor");
  service.taskWrite(alice, { project: other, key, action: "create", expectedRevision: 0, title: key });
  service.taskWrite(alice, { project: other, key, action: "claim", expectedRevision: 1, session });
  const outside = service.handoffRequest(bob, { ...request, project: other });
  const eligible = service.handoffRequest(eve, request);
  for (let index = 0; index < 10; index++) {
    const name = "extra" + index;
    const token = service.addMember(name);
    service.grant(project, name, "editor");
    service.handoffRequest(token, request);
  }
  expect(service.handoffRequests(alice, { project }).items).not.toContainEqual(eligible);
  const recipients = ["bob", ...Array.from({ length: 18 }, (_, index) => "missing" + index), "eve"];
  expect(service.autoHandoff(alice, { ...command(), recipients })).toMatchObject({ id: eligible.id, status: "accepted" });
  expect(service.handoffRequests(alice, { project: other }).items).toEqual([outside]);
});

it("严格校验授权、名单、会话、租约、修订和进度，无合格申请时绝不转给名单以外的人", () => {
  const pending = service.handoffRequest(bob, request);
  service.grant(project, "eve", "reader");
  const before = snapshot();
  for (const patch of [{ optIn: false }, { optIn: undefined }, { recipients: [] }, { recipients: ["bob", "bob"] },
    { recipients: ["Bob"] }, { recipients: Array.from({ length: 21 }, (_, i) => "m" + i) },
    { session: undefined }, { lease: undefined }, { to: "bob" }, { progress: undefined }, { progress: " " },
    { progress: "x".repeat(4097) }, { progress: alice }, { progress: lease }, { progress: digest(lease) },
    { progress: "token=secret" }]) {
    expect(() => service.autoHandoff(alice, { ...command(), ...patch })).toThrow(err("invalid"));
  }
  for (const patch of [{ session: "else" }, { lease: "wrong" }, { expectedRevision: 1 }, { key: "other" },
    { recipients: ["alice", "eve"] }]) {
    expect(() => service.autoHandoff(alice, { ...command(), ...patch })).toThrow(err("conflict"));
  }
  expect(() => service.autoHandoff(bob, command())).toThrow(err("conflict"));
  expect(() => service.autoHandoff(eve, command())).toThrow(err("forbidden"));
  expect(() => service.autoHandoff("bad", command())).toThrow(err("unauthorized"));
  expect(snapshot()).toEqual(before);
  expect(service.handoffRequests(alice, { project }).items).toEqual([pending]);
});

it.each(["cancel", "decline", "reader", "revoke", "regrant"] as const)(
  "跳过已处理或失权的首位申请人（%s），即使恢复权限也不复活旧申请", action => {
    const { id } = service.handoffRequest(bob, request);
    const second = service.handoffRequest(eve, request);
    const peer = new TeamService(dir);
    try {
      if (action === "cancel" || action === "decline") peer.handoffRequest(action === "cancel" ? bob : alice, { project, id, action });
      else if (action === "reader") peer.grant(project, "bob", "reader");
      else if (action === "revoke") peer.revoke("bob");
      else {
        peer.ungrant(project, "bob");
        peer.grant(project, "bob", "editor");
      }
    } finally { peer.close(); }
    expect(service.autoHandoff(alice, command())).toMatchObject({ id: second.id, requester: "eve", status: "accepted" });
    expect(files("tasks").filter(event => event.action === "handoff")).toMatchObject([{ to: "eve", progress }]);
  });

it.each(["expire", "owner", "renew", "unsafe"] as const)("拒绝过期、失权、旧版申请和不可复用进度（%s）", action => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const pending = service.handoffRequest(bob, request);
  const input = command();
  if (action === "expire") vi.setSystemTime(new Date(pending.expiresAt));
  else if (action === "owner") {
    service.ungrant(project, "alice");
    service.grant(project, "alice", "editor");
  } else {
    service.taskWrite(alice, { project, key, expectedRevision: 2, lease, ...(action === "renew"
      ? { action: "renew" as const } : { action: "progress" as const, progress: "token=private" }) });
    input.expectedRevision = 3;
    if (action === "unsafe") service.handoffRequest(bob, { ...request, expectedRevision: 3 });
  }
  const before = snapshot();
  expect(() => service.autoHandoff(alice, { ...input, progress: action === "unsafe" ? undefined : progress }))
    .toThrow(err(action === "unsafe" ? "invalid" : "conflict"));
  expect(snapshot()).toEqual(before);
});

it("保留经验提炼门禁，文件发布后异常时任务、审计、申请和租约全部回滚", () => {
  const pending = service.handoffRequest(bob, request);
  const admin = service.adminRotate();
  service.adminGovernance(admin, { project, action: "policy", enabled: true, expectedRevision: 0, ttlDays: 1 });
  expect(() => service.autoHandoff(alice, command())).toThrow(err("capture_required"));
  service.capture(alice, { project, task: key, lease, expectedRevision: 2, skipReason: "sensitive" });
  const before = snapshot();
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function (this: StagedFiles) {
    publish.call(this);
    throw new Error("simulated failure");
  });
  expect(() => service.autoHandoff(alice, command())).toThrow(err("internal"));
  expect(snapshot()).toEqual(before);
  expect(service.handoffRequests(alice, { project }).items).toEqual([pending]);
  expect(service.taskList(alice, { project, key }).items).toMatchObject([{ owner: "alice", revision: 2 }]);
  expect(service.autoHandoff(alice, command()).status).toBe("accepted");
});

it("两个独立进程同时自动交接给不同申请人，只能有一次交接和一次同意", async () => {
  service.handoffRequest(bob, request);
  service.handoffRequest(eve, request);
  const peers = ["bob", "eve"].map(recipient => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { TeamService } from "./src/services/teamService.ts";
      const service = new TeamService(process.env.TEST_DIR);
      try {
        process.stdout.write("ready");
        for await (const chunk of process.stdin) break;
        process.stdout.write(service.autoHandoff(process.env.TEST_TOKEN, JSON.parse(process.env.TEST_INPUT)).status);
      } catch (error) { process.stdout.write(error.code); }
      finally { service.close(); }
    `], { env: { ...process.env, TEST_DIR: dir, TEST_TOKEN: alice,
      TEST_INPUT: JSON.stringify({ ...command(), recipients: [recipient] }) }, stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(child, "close");
    const ready = Promise.race([once(child.stdout, "data"), exit]).then(([value]) => String(value));
    return { child, ready, exit, recipient };
  });
  try {
    expect(await Promise.all(peers.map(peer => peer.ready))).toEqual(["ready", "ready"]);
    const results = await Promise.all(peers.map(async ({ child, exit }) => {
      let status = "";
      child.stdout.on("data", chunk => { status += chunk; });
      child.stdin.end("go");
      expect((await exit)[0]).toBe(0);
      return status;
    }));
    expect([...results].sort()).toEqual(["accepted", "conflict"]);
    const winner = peers[results.indexOf("accepted")].recipient;
    const requests = service.handoffRequests(alice, { project }).items;
    expect(requests.map(row => row.status).sort()).toEqual(["accepted", "stale"]);
    expect(requests.find(row => row.status === "accepted")?.requester).toBe(winner);
    expect(service.taskList(alice, { project, key }).items).toMatchObject([{ state: "handoff", to: winner, revision: 3 }]);
    expect(files("tasks").filter(event => event.action === "handoff")).toMatchObject([{ to: winner }]);
    expect(files("audit").filter(entry => entry.action === "task.handoff")).toHaveLength(1);
    expect(files("records").filter(row => row.revision === 2)).toHaveLength(1);
  } finally { for (const { child } of peers) if (child.exitCode === null) child.kill(); }
}, 30000);
