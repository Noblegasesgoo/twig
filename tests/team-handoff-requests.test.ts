import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { digest } from "../src/services/teamAdmin.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

let dir: string, service: TeamService, alice: string, bob: string, eve: string, lease: string;
const project = "demo", key = "支付🌱";
const request = { project, key, action: "request", expectedRevision: 2, reason: "我可以继续联调" };
const accept = (id: string) => ({ project, id, action: "accept", lease, progress: "支付已接通，待联调" });
const err = (code: string) => expect.objectContaining({ code });
const files = (folder: string) => readdirSync(join(dir, folder)).sort().map(name =>
  JSON.parse(readFileSync(join(dir, folder, name), "utf8")));

function prepare(task: string) {
  service.taskWrite(alice, { project, key: task, action: "create", title: task, expectedRevision: 0 });
  return service.taskWrite(alice, {
    project, key: task, action: "claim", expectedRevision: 1, session: "original", ttlSeconds: 60,
  }).lease!;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-handoff-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  service.addProject(project, project);
  alice = service.addMember("alice");
  bob = service.addMember("bob");
  eve = service.addMember("eve");
  for (const member of ["alice", "bob", "eve"]) service.grant(project, member, "editor");
  lease = prepare(key);
});

afterEach(() => {
  vi.useRealTimers();
  service.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("请求仅双方可见，同意后只有定向交接公开，重启和重试不重复写入", () => {
  const admin = service.adminRotate();
  const before = service.start(eve, { project });
  const audit = files("audit");
  const pending = service.handoffRequest(bob, request);
  const { id, createdAt, expiresAt } = pending;
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  expect(pending).toEqual({ project, key, id, requester: "bob", owner: "alice", taskRevision: 2,
    status: "pending", reason: request.reason, createdAt, expiresAt });
  expect(service.handoffRequests(alice, { project }).items).toEqual([pending]);
  expect(service.handoffRequests(bob, { project, box: "sent" }).items).toEqual([pending]);
  expect(service.handoffRequest(bob, request)).toEqual(pending);
  expect(() => service.handoffRequest(bob, { ...request, reason: "替换" })).toThrow(err("conflict"));
  expect(service.start(eve, { project })).toEqual({ ...before, asOf: expect.any(String) });
  expect(service.context(eve, { project }).items).toEqual([]);
  expect(service.changes(eve, { project, after: before.changeCursor }).items).toEqual([]);
  expect(files("audit")).toEqual(audit);
  expect(files("records")).toHaveLength(1);
  expect(files("tasks")).toHaveLength(2);
  const accepted = service.handoffRequest(alice, accept(id));
  expect(accepted).toEqual({ ...pending, status: "accepted", resolvedAt: expect.any(String), handoffRevision: 3 });
  service.close();
  service = new TeamService(dir);
  expect(service.handoffRequest(bob, request)).toEqual(accepted);
  expect(service.handoffRequest(alice, accept(id))).toEqual(accepted);
  for (const change of [{ progress: "篡改" }, { lease: "wrong" }]) {
    expect(() => service.handoffRequest(alice, { ...accept(id), ...change })).toThrow(err("conflict"));
  }
  const changes = service.changes(eve, { project, after: before.changeCursor });
  expect(changes.items).toMatchObject([{ type: "task", action: "handoff", key, revision: 3, to: "bob" }]);
  const tasks = service.taskEvents(eve, { project }).items;
  expect(tasks.at(-1)).toMatchObject({ action: "handoff", to: "bob", progress: accept(id).progress });
  expect(files("tasks").sort((a, b) => a.cursor - b.cursor)).toEqual(tasks);
  expect(service.adminOverview(admin, { project }).audit.items[0])
    .toMatchObject({ actor: "alice", action: "task.handoff", target: key, revision: 3 });
  expect(files("audit")).toHaveLength(audit.length + 1);
  const publicData = JSON.stringify([changes, files("audit"), tasks, service.adminOverview(admin, { project })]);
  for (const value of [request.reason, id]) expect(publicData).not.toContain(value);
  const rows = files("records").sort((a, b) => a.revision - b.revision);
  expect(rows).toMatchObject([
    { key: id, kind: "handoff_request", revision: 1, author: "bob", createdAt },
    { key: id, kind: "handoff_request", revision: 2, author: "alice", createdAt: accepted.resolvedAt },
  ]);
  const repo = new TeamRepositories(join(dir, "team.db"));
  try {
    expect(repo.library(project, "handoff_request", { key: id })).toEqual([rows[1]]);
    const [stored] = repo.handoffRequestRows(project, "alice", { box: "inbox", limit: 1 })!;
    expect(stored).toMatchObject({ content: rows[0].content, resolution: rows[1].content });
  } finally { repo.close(); }
  for (const value of [lease, digest(lease), alice, bob]) {
    expect(JSON.stringify([publicData, rows, accepted])).not.toContain(value);
  }
  expect(service.taskCheck(bob, { project, key }).canClaim).toBe(true);
  expect(service.taskCheck(eve, { project, key }).canClaim).toBe(false);
  const claim = service.taskWrite(bob, { project, key, action: "claim", session: "new", expectedRevision: 3 });
  expect(claim.lease).toBeTruthy();
  expect(claim.lease).not.toBe(lease);
  expect(service.handoffRequest(alice, accept(id))).toEqual(accepted);
  expect(service.taskList(eve, { project, key }).items).toMatchObject([{ state: "active", revision: 4, owner: "bob" }]);
});

it("校验身份、任务版本、私有正文和每个动作的字段，拒绝时不留请求或交接", () => {
  service.grant(project, "eve", "reader");
  expect(() => service.handoffRequest(eve, request)).toThrow(err("forbidden"));
  expect(() => service.handoffRequests(eve, { project })).toThrow(err("forbidden"));
  expect(() => service.handoffRequest(alice, request)).toThrow(err("invalid"));
  for (const fields of [{ key: "missing" }, { expectedRevision: 1 }]) {
    expect(() => service.handoffRequest(bob, { ...request, ...fields })).toThrow(err("conflict"));
  }
  for (const fields of [{ reason: "🌱".repeat(513) }, { key: bob }, { reason: digest(bob) }, { reason: lease },
    { reason: "token=abc" }, { owner: "eve" }, { to: "eve" }, { lease }, { expectedRevision: 0 }, { key: undefined }]) {
    expect(() => service.handoffRequest(bob, { ...request, ...fields })).toThrow(err("invalid"));
  }
  expect(existsSync(join(dir, "records"))).toBe(false);
  const { id } = service.handoffRequest(bob, request);
  for (const fields of [{ progress: undefined }, { key }, { reason: "多余" }, { lease: undefined },
    { progress: " " }, { progress: lease }, { progress: digest(lease) }, { progress: alice }, { action: "cancel" }]) {
    expect(() => service.handoffRequest(alice, { ...accept(id), ...fields })).toThrow(err("invalid"));
  }
  expect(() => service.handoffRequest(alice, { ...accept(id), lease: "wrong" })).toThrow(err("conflict"));
  expect(files("records")).toHaveLength(1);
  expect(files("tasks")).toHaveLength(2);
});

it("取消和拒绝只处理各自方向的待办，伪造正文、跨项目和第三方均无法访问", () => {
  const pending = service.handoffRequest(bob, { ...request, reason: '{"owner":"eve","key":"other"}' });
  const { id } = pending;
  const cancel = { project, id, action: "cancel" };
  const decline = { project, id, action: "decline" };
  expect(service.handoffRequests(eve, { project }).items).toEqual([]);
  expect(service.handoffRequests(alice, { project, key: "other" }).items).toEqual([]);
  for (const command of [cancel, decline, accept(id)]) {
    expect(() => service.handoffRequest(eve, command)).toThrow(err("forbidden"));
  }
  expect(() => service.handoffRequest(bob, decline)).toThrow(err("forbidden"));
  expect(() => service.handoffRequest(bob, accept(id))).toThrow(err("forbidden"));
  expect(() => service.handoffRequest(alice, cancel)).toThrow(err("forbidden"));
  service.addProject("other", "other");
  service.grant("other", "alice", "editor");
  expect(() => service.handoffRequest(alice, { ...accept(id), project: "other" })).toThrow(err("forbidden"));
  expect(() => service.handoffRequests(alice, { project: "other", before: id })).toThrow(err("invalid"));
  const cancelled = service.handoffRequest(bob, cancel);
  expect(cancelled).toEqual({ ...pending, status: "cancelled", resolvedAt: expect.any(String) });
  expect(service.handoffRequest(bob, cancel)).toEqual(cancelled);
  expect(() => service.handoffRequest(alice, accept(id))).toThrow(err("conflict"));
  const other = service.handoffRequest(eve, request);
  const refuse = { ...decline, id: other.id };
  const declined = service.handoffRequest(alice, refuse);
  expect(declined).toEqual({ ...other, status: "declined", resolvedAt: expect.any(String) });
  expect(service.handoffRequest(alice, refuse)).toEqual(declined);
  expect(() => service.handoffRequest(eve, { ...cancel, id: other.id })).toThrow(err("conflict"));
  expect(() => service.handoffRequest(alice, accept(other.id))).toThrow(err("conflict"));
  expect(service.taskList(alice, { project, key }).items).toMatchObject([{ owner: "alice", revision: 2 }]);
  expect(files("records")).toHaveLength(4);
  expect(files("tasks")).toHaveLength(2);
});

it("同毫秒分页锚点属于当前方向和任务，后续写入与处理不挤掉早期请求", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const first = service.handoffRequest(bob, request);
  const second = service.handoffRequest(eve, request);
  const page = { project, key, limit: 1 };
  expect(service.handoffRequests(alice, page)).toEqual({ items: [second], nextBefore: second.id });
  service.handoffRequest(eve, { project, id: second.id, action: "cancel" });
  prepare("other");
  service.handoffRequest(bob, { ...request, key: "other" });
  const next = { ...page, before: second.id };
  expect(service.handoffRequests(alice, next)).toEqual({ items: [first], nextBefore: null });
  expect(() => service.handoffRequests(bob, next)).toThrow(err("invalid"));
  for (const change of [{ key: "other" }, { box: "sent" }, { limit: 21 }, { limit: 0 }, { before: "bad" }]) {
    expect(() => service.handoffRequests(alice, { ...next, ...change })).toThrow(err("invalid"));
  }
});

it.each(["renew", "progress", "release", "expire", "ungrant", "reader", "revoke", "owner"] as const)(
  "任务变更、到期或任一方失权后原请求保持失效（%s）", action => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const pending = service.handoffRequest(bob, request);
    const peer = new TeamService(dir);
    try {
      if (action === "expire") vi.setSystemTime(new Date(pending.expiresAt));
      else if (action === "ungrant" || action === "reader" || action === "owner") {
        const member = action === "owner" ? "alice" : "bob";
        if (action === "reader") peer.grant(project, member, "reader");
        else peer.ungrant(project, member);
        expect(() => service.handoffRequests(member === "alice" ? alice : bob, { project })).toThrow(err("forbidden"));
        peer.grant(project, member, "editor");
      } else if (action === "revoke") {
        peer.revoke("bob");
        expect(() => service.handoffRequests(bob, { project })).toThrow(err("unauthorized"));
        bob = peer.rotate("bob");
      } else {
        peer.taskWrite(alice, { project, key, action, lease, expectedRevision: 2,
          ...(action === "progress" && { progress: "已更新" }) });
      }
    } finally { peer.close(); }
    const stale = { ...pending, status: "stale" };
    expect(service.handoffRequests(alice, { project }).items).toEqual([stale]);
    expect(service.handoffRequest(bob, request)).toEqual(stale);
    expect(() => service.handoffRequest(alice, accept(pending.id))).toThrow(err("conflict"));
    expect(() => service.handoffRequest(alice, { project, id: pending.id, action: "decline" })).toThrow(err("conflict"));
    expect(() => service.handoffRequest(bob, { project, id: pending.id, action: "cancel" })).toThrow(err("conflict"));
    expect(files("records")).toHaveLength(1);
    expect(files("tasks").some(event => event.action === "handoff")).toBe(false);
  });

it("其他项目撤权、其他成员降权或双方轮换令牌不影响当前请求", () => {
  const pending = service.handoffRequest(bob, request);
  service.addProject("other", "其他项目");
  service.grant("other", "bob", "editor");
  service.ungrant("other", "bob");
  service.grant(project, "eve", "reader");
  alice = service.rotate("alice");
  bob = service.rotate("bob");
  expect(service.handoffRequests(alice, { project }).items).toEqual([pending]);
  expect(service.handoffRequests(bob, { project, box: "sent" }).items).toEqual([pending]);
  const accepted = service.handoffRequest(alice, accept(pending.id));
  expect(accepted.status).toBe("accepted");
  expect(files("records")).toHaveLength(2);
  expect(files("tasks").filter(event => event.action === "handoff")).toMatchObject([{ key, to: "bob" }]);
  expect(service.taskCheck(bob, { project, key }).canClaim).toBe(true);
});

it("同意使用原任务交接的经验提炼门禁，不满足时请求和租约仍可用", () => {
  const admin = service.adminRotate();
  const pending = service.handoffRequest(bob, request);
  service.adminGovernance(admin, { project, action: "policy", enabled: true, expectedRevision: 0, ttlDays: 1 });
  expect(() => service.handoffRequest(alice, accept(pending.id))).toThrow(err("capture_required"));
  expect(service.handoffRequests(alice, { project }).items).toEqual([pending]);
  expect(files("tasks")).toHaveLength(2);
  service.capture(alice, { project, task: key, lease, expectedRevision: 2, skipReason: "sensitive" });
  expect(service.handoffRequest(alice, accept(pending.id)).status).toBe("accepted");
});

it("独立进程并发同意两人对同一任务的请求，只有一个交接和一条审计", async () => {
  const requests = [bob, eve].map(token => service.handoffRequest(token, request));
  const peers = requests.map(({ id }) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { TeamService } from "./src/services/teamService.ts";
      const service = new TeamService(process.env.TEST_DIR);
      try {
        process.stdout.write("ready");
        for await (const chunk of process.stdin) break;
        process.stdout.write(service.handoffRequest(process.env.TEST_TOKEN, JSON.parse(process.env.TEST_COMMAND)).status);
      } catch (error) { process.stdout.write(error.code); }
      finally { service.close(); }
    `], { env: { ...process.env, TEST_DIR: dir, TEST_TOKEN: alice, TEST_COMMAND: JSON.stringify(accept(id)) },
      stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(child, "close");
    const ready = Promise.race([once(child.stdout, "data"), exit]).then(([value]) => String(value));
    return { child, ready, exit };
  });
  try {
    expect(await Promise.all(peers.map(peer => peer.ready))).toEqual(["ready", "ready"]);
    const results = await Promise.all(peers.map(async ({ child, exit }) => {
      let output = "";
      child.stdout.on("data", data => { output += data; });
      child.stdin.end("go");
      expect((await exit)[0]).toBe(0);
      return output;
    }));
    expect([...results].sort()).toEqual(["accepted", "conflict"]);
    const winner = requests[results.indexOf("accepted")];
    const latest = service.handoffRequests(alice, { project }).items;
    expect(latest.find(item => item.id === winner.id)?.status).toBe("accepted");
    expect(latest.find(item => item.id !== winner.id)?.status).toBe("stale");
    expect(service.taskEvents(alice, { project }).items.at(-1)).toMatchObject({ action: "handoff", to: winner.requester });
    expect(files("tasks")).toHaveLength(3);
    expect(files("records")).toHaveLength(3);
    expect(files("audit").filter(entry => entry.action === "task.handoff")).toHaveLength(1);
  } finally { for (const { child } of peers) if (child.exitCode === null) child.kill(); }
}, 30000);
