// Run after npm run build. --docker exercises the shipped Compose file with a fresh, private volume.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const container = process.argv.includes("--docker");
// An inherited deployment URL must never turn a local smoke test into an admin
// operation on a real team. SQL runs require a dedicated, empty test database.
const sqlIndex = process.argv.indexOf("--sql");
const backend = sqlIndex < 0 ? undefined : process.argv[sqlIndex + 1];
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !name.startsWith("TWIG_TEAM_") && !name.startsWith("TWIG_TEST_")));
if (sqlIndex >= 0) {
  if (container || !["mysql", "postgresql"].includes(backend)) throw new Error("Use --sql mysql or --sql postgresql without --docker");
  const variable = backend === "mysql" ? "TWIG_TEST_MYSQL_URL" : "TWIG_TEST_POSTGRESQL_URL";
  const value = process.env[variable];
  const protocol = backend === "mysql" ? /^mysql:\/\// : /^postgres(ql)?:\/\//;
  if (!value || !protocol.test(value)) throw new Error("Set " + variable + " to a dedicated empty test database");
  clean.TWIG_TEAM_DATABASE_URL = value;
}
const dir = mkdtempSync(join(tmpdir(), "twig-team-"));
const env = {
  ...clean, TWIG_HOME: join(dir, "personal"), TWIG_TEAM_HOME: join(dir, "team"),
  TWIG_TEAM_HOST: "127.0.0.1", TWIG_TEAM_PORT: "0", TWIG_TEAM_PUBLIC_URL: "",
};
const project = "twig-test-" + randomUUID();
const compose = (...args) => execFileSync("docker", ["compose", "-f", "compose.yaml", "-p", project, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env });
function admin(...args) {
  const cli = ["dist/cli.js", "team", ...args];
  return (container ? compose("exec", "-T", "twig-team", "node", ...cli)
    : execFileSync(process.execPath, cli, { encoding: "utf8", env })).trim();
}

let child;
let base;
async function start(restart = false) {
  if (container) {
    compose("up", "-d", "--wait", "--wait-timeout", "90", restart ? "--force-recreate" : "--build");
    base = "http://127.0.0.1:8578";
  } else {
    if (restart) await stop();
    child = spawn(process.execPath, ["dist/cli.js", "team", "serve"], { env, stdio: ["ignore", "ignore", "pipe"] });
    const lines = createInterface({ input: child.stderr });
    const timer = setTimeout(() => child.kill(), 15000);
    try {
      base = undefined;
      for await (const line of lines) {
        const port = line.match(/port (\d+)/)?.[1];
        if (port) { base = "http://127.0.0.1:" + port; break; }
        console.error(line);
      }
      assert.ok(base, "team serve did not start");
    } finally {
      clearTimeout(timer);
    }
  }
  // Compose replaces the process on the same port. Don't reuse a connection to the old container.
  const health = await fetch(base + "/healthz", { headers: { Connection: "close" } });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
}

async function stop() {
  if (container) compose("down", "-v", "--rmi", "local");
  else if (child && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    assert.deepEqual(await exit, [0, null]);
  }
}

async function connect(token) {
  const client = new Client({ name: "team-check", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), {
    requestInit: { headers: { Authorization: "Bearer " + token, Connection: "close" } },
  }));
  return client;
}

async function invoke(client, name, args) {
  const response = await client.callTool({ name, arguments: args });
  assert.ok(!response.isError, name + " failed");
  return JSON.parse(response.content[0].text);
}

try {
  if (backend) admin("db", "init");
  await start();
  admin("project", "add", "atlas", "--name", "Atlas");
  const alice = admin("member", "add", "alice");
  const bob = admin("member", "add", "bob");
  admin("grant", "atlas", "alice", "editor");
  admin("grant", "atlas", "bob", "reader");
  const adminKey = admin("admin", "rotate");
  const access = admin("access");
  assert.equal(JSON.parse(access).grants.length, 2);
  assert.ok(!access.includes(alice) && !access.includes(bob));

  const feature = "checkout/v2.1 退款";
  const record = { project: "atlas", kind: "handoff", key: feature };
  const poll = (client, after, limit = 10) => invoke(client, "team_changes", { project: "atlas", after, limit });
  const writer = await connect(alice);
  const initial = await invoke(writer, "team_start", { project: "atlas" });
  assert.equal(initial.changeCursor, null);
  // Use the same consumer and server address across both reads. Keep raw diagnostics local.
  const measure = () => {
    const result = spawnSync(process.execPath, ["dist/cli.js", "team", "watch", "--url", base + "/mcp",
      "--project", "atlas", "--agent", "pilot", "--once", "--metrics"], {
      env: { ...env, TWIG_HOME: join(dir, "watch-client"), TWIG_TEAM_TOKEN: bob },
      encoding: "utf8", timeout: 20_000,
    });
    assert.equal(result.status, 0);
    return result.stderr;
  };
  const idle = measure();
  const publish = await writer.callTool({ name: "team_publish", arguments: {
    ...record, content: "已联调，下一步补退款用例", expectedRevision: 0,
  } });
  assert.ok(!publish.isError);
  const memory = { project: "atlas", scope: "feature", feature, key: "退款时限" };
  const remember = (scope, fields = {}) => writer.callTool({ name: "team_memory_write", arguments: {
    project: "atlas", scope, key: "退款时限", content: "七个工作日", source: "政策 P-7", expectedRevision: 0, ...fields,
  } });
  assert.ok(!(await remember("feature", memory)).isError);
  assert.ok(!(await remember("personal")).isError);
  const task = { project: "atlas", key: feature };
  const create = { ...task, action: "create", title: "核对退款", expectedRevision: 0 };
  await invoke(writer, "team_task_write", create);
  await invoke(writer, "team_task_write", { ...create, key: "release", title: "部署", dependsOn: [feature] });
  const claim = { ...task, action: "claim", session: "first", expectedRevision: 1 };
  const first = await invoke(writer, "team_task_write", claim);
  assert.ok(first.lease);
  const page = await poll(writer, initial.changeCursor, 2);
  assert.deepEqual(page.items.map(c => [c.type, c.key]), [["record", feature], ["memory", memory.key]]);
  assert.equal(page.items[1].scope, "feature");
  assert.equal(page.hasMore, true);
  assert.equal(page.nextCursor, page.items[1].cursor);
  assert.match(page.nextCursor, /^[a-f0-9]{32}$/);
  const catchup = measure();
  const summary = (input, ...args) => spawnSync(process.execPath, ["scripts/watch-summary.mjs", ...args],
    { input, encoding: "utf8", env });
  const diagnostics = idle + "private diagnostic\n" + catchup + idle + catchup;
  const cleanRows = summary(diagnostics, "--extract");
  assert.equal(cleanRows.status, 0);
  assert.ok(!cleanRows.stdout.includes("private"));
  const report = JSON.parse(summary(cleanRows.stdout).stdout);
  assert.equal(report.sessions, 4);
  const [empty, busy] = report.groups;
  assert.equal(empty.firstChangeMs, null);
  assert.equal(empty.totals.emptyPages, 2);
  assert.equal(busy.totals.changesEmitted, 10);
  assert.equal(busy.totals.cursorSaves, 10);
  assert.ok(busy.firstChangeMs.p95 >= 0);
  for (const invalid of [diagnostics, JSON.stringify({ ...JSON.parse(cleanRows.stdout.split("\n")[0]), extra: "private" })]) {
    const rejected = summary(invalid);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "");
    assert.ok(!rejected.stderr.includes("private"));
  }
  // Exercise the packaged templates and the mounted volume across a container replacement.
  const archive = await invoke(writer, "team_archive_write", {
    ...task, title: create.title, lease: first.lease, expectedRevision: 0,
    documents: { checklist: "- [ ] 退款已验证" },
  });
  assert.equal(Object.keys(archive.documents).length, 6);
  const startRun = { ...task, action: "start", step: "test", expectedRevision: 0 };
  const running = await invoke(writer, "team_run_report", { ...startRun, lease: first.lease });
  const finished = await invoke(writer, "team_run_report", { ...task, action: "succeed", exitCode: 0,
    lease: first.lease, runId: running.runId });
  assert.equal(finished.state, "succeeded");
  assert.equal(finished.revision, 2);
  await writer.close();

  await start(true);
  const reader = await connect(bob);
  const resumed = await poll(reader, page.nextCursor);
  assert.deepEqual(resumed.items.slice(0, -1).map(c => [c.action, c.taskCursor]), [["create", 1], ["create", 2], ["claim", 3]]);
  assert.equal(resumed.items.at(-1).kind, "archive");
  assert.deepEqual(await invoke(reader, "team_archive_read", task), archive);
  const context = await invoke(reader, "team_feature_context", task);
  assert.deepEqual(context.archive, archive);
  assert.deepEqual(context.run, finished);
  assert.deepEqual((await invoke(reader, "team_runs", task)).items, [finished]);
  assert.deepEqual(context.write, { mode: "read_only", expectedRevision: 1 });
  assert.equal(context.featureMemories.items[0].content, "七个工作日");
  assert.equal(context.handoff.content, "已联调，下一步补退款用例");
  assert.equal(context.changeCursor, resumed.nextCursor);
  assert.equal(resumed.hasMore, false);
  assert.equal((await invoke(reader, "team_start", { project: "atlas" })).changeCursor, resumed.nextCursor);
  const read = () => reader.callTool({ name: "team_context", arguments: record });
  const { items } = JSON.parse((await read()).content[0].text);
  assert.equal(items.length, 1);
  assert.equal(items[0].author, "alice");
  assert.equal(items[0].content, "已联调，下一步补退款用例");
  const search = () => reader.callTool({ name: "team_memory_search", arguments: { project: "atlas", query: "P-7" } });
  const matches = JSON.parse((await search()).content[0].text).items;
  assert.equal(matches.length, 1);
  assert.equal(matches[0].feature, feature);
  assert.equal(matches[0].content, "七个工作日");
  assert.equal(matches[0].status, "active");
  const list = () => invoke(reader, "team_task_list", { project: "atlas" });
  const { items: tasks } = await list();
  assert.equal(tasks.find(t => t.key === task.key).owner, "alice");
  assert.deepEqual(tasks.find(t => t.key === "release").blockedBy, [feature]);
  assert.ok(!JSON.stringify(tasks).includes(first.lease));
  admin("grant", "atlas", "bob", "editor");
  const returning = await connect(alice);
  const transfer = await invoke(returning, "team_task_write", { ...task, expectedRevision: first.revision,
    action: "handoff", to: "bob", progress: "差最后一个用例", lease: first.lease });
  const pending = await invoke(reader, "team_start", { project: "atlas", feature: "release" });
  assert.deepEqual(pending.myTasks, { items: [transfer], nextBefore: null });
  assert.deepEqual(await invoke(reader, "team_task_list", { project: "atlas", mine: true }), pending.myTasks);
  const second = await invoke(reader, "team_task_write", { ...claim, session: "second", expectedRevision: transfer.revision });
  const { write } = await invoke(reader, "team_feature_context", task);
  assert.equal(write.mode, "lease_required");
  const oldReport = await reader.callTool({ name: "team_run_report", arguments: {
    ...task, action: "heartbeat", lease: second.lease, runId: running.runId,
  } });
  assert.equal(oldReport.isError, true);
  assert.equal(JSON.parse(oldReport.content[0].text).code, "conflict");
  const next = await invoke(reader, "team_archive_patch", { ...task, lease: second.lease,
    expectedRevision: write.expectedRevision, operations: [
      { op: "check", label: "退款已验证", checked: true },
      { op: "append", document: "sessions", text: "已按政策验证退款时限。" },
    ] });
  assert.equal(next.documents.checklist, "- [x] 退款已验证");
  assert.ok(next.documents.sessions.includes("已按政策验证退款时限。"));
  const history = await invoke(returning, "team_archive_history", { ...task, limit: 1 });
  assert.deepEqual(history.items[0].changed, ["checklist", "sessions"]);
  assert.equal(history.nextBefore, 2);
  assert.equal(next.revision, 2);
  assert.equal(next.author, "bob");
  assert.deepEqual(await invoke(returning, "team_archive_read", task), next);
  const complete = { ...task, action: "complete", expectedRevision: second.revision };
  const stale = await returning.callTool({ name: "team_task_write", arguments: { ...complete, lease: first.lease } });
  assert.ok(stale.isError);
  await returning.close();
  await invoke(reader, "team_task_write", { ...complete, lease: second.lease });
  const events = await invoke(reader, "team_task_events", { project: "atlas" });
  assert.deepEqual(events.items.at(-1).unblocked, ["release"]);
  assert.ok(!JSON.stringify(events).includes(second.lease));
  assert.equal((await list()).items.find(t => t.key === "release").state, "todo");
  const updates = await poll(reader, resumed.nextCursor);
  assert.deepEqual(updates.items.map(c => c.action ?? c.kind), ["handoff", "claim", "archive", "complete"]);
  assert.equal(updates.items[0].to, "bob");
  assert.equal(updates.items[0].cursor, pending.changeCursor);
  assert.deepEqual(updates.items.at(-1).unblocked, ["release"]);
  const feed = JSON.stringify([page, resumed, updates]);
  assert.ok(![first.lease, second.lease, "七个工作日", "政策 P-7", "差最后一个用例", "已联调"].some(s => feed.includes(s)));
  const invite = JSON.parse(admin("invite", "create", "atlas", "carol", "--public-url", base));
  const url = new URL(invite.url);
  const code = url.hash.slice(1);
  assert.ok(!admin("invite", "list").includes(code));
  assert.equal((await fetch(url)).status, 200);
  for (const asset of ["join.js", "team.css"]) {
    assert.equal((await fetch(base + "/team-assets/" + asset)).status, 200);
  }
  const redeem = () => fetch(base + "/join/redeem", { method: "POST", headers: {
    "Content-Type": "application/json", Origin: base,
  }, body: JSON.stringify({ code }) });
  const accepted = await redeem();
  assert.equal(accepted.status, 200);
  const joined = await connect((await accepted.json()).token);
  assert.equal((await redeem()).status, 400);
  const loaded = await invoke(joined, "team_start", { project: "atlas", feature });
  assert.equal(loaded.member, "carol");
  assert.equal(loaded.role, "reader");
  assert.equal(loaded.tasks.items[0].state, "done");
  assert.equal(loaded.handoffs.items[0].author, "alice");
  assert.equal(loaded.archives.items[0].revision, 2);
  assert.deepEqual(await invoke(joined, "team_archive_read", { ...task, revision: 1 }), archive);
  assert.equal(loaded.featureMemories.items[0].source, "政策 P-7");
  assert.equal(loaded.cursor, events.nextCursor);
  assert.equal(loaded.changeCursor, updates.nextCursor);
  assert.deepEqual(await poll(joined, loaded.changeCursor), { items: [], nextCursor: loaded.changeCursor, hasMore: false });
  const consoleView = token => fetch(base + "/admin/data", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ project: "atlas" }),
  });
  for (const asset of ["/admin", "/team-assets/admin.js", "/team-assets/admin.css"]) {
    assert.equal((await fetch(base + asset)).status, 200);
  }
  assert.equal((await consoleView(alice)).status, 401);
  const dashboard = await consoleView(adminKey);
  assert.equal(dashboard.status, 200);
  const overview = await dashboard.json();
  assert.equal(overview.projects[0].memberCount, 3);
  assert.equal(overview.projects[0].memoryCount, 1);
  assert.equal(overview.projects[0].tasks.done, 1);
  assert.equal(overview.projects[0].tasks.todo, 1);
  assert.ok(overview.audit.items.some(row => row.actor === "bob" && row.action === "task.complete"));
  assert.ok(![adminKey, alice, bob, code, first.lease, second.lease].some(secret => JSON.stringify(overview).includes(secret)));
  admin("admin", "revoke");
  assert.equal((await consoleView(adminKey)).status, 401);

  // Carol polls from her last snapshot while a separate CLI process removes Bob's grant.
  const deployment = await invoke(reader, "team_task_write", { ...claim, key: "release", session: "deploy" });
  const before = await invoke(joined, "team_start", { project: "atlas", feature: "release" });
  assert.equal(before.tasks.items[0].owner, "bob");
  admin("ungrant", "atlas", "bob");
  const changes = await invoke(joined, "team_task_events", { project: "atlas", after: before.cursor });
  assert.equal(changes.items.length, 1);
  const [released] = changes.items;
  assert.equal(released.key, "release");
  assert.equal(released.action, "release");
  assert.equal(released.state, "todo");
  assert.equal(released.revision, deployment.revision + 1);
  assert.equal(changes.nextCursor, before.cursor + 1);
  assert.ok(!JSON.stringify(changes).includes(deployment.lease));
  const automatic = await poll(joined, before.changeCursor);
  assert.deepEqual(automatic.items, [{
    type: "task", action: "release", author: "@host", key: released.key, revision: released.revision,
    createdAt: released.createdAt, cursor: automatic.nextCursor, taskCursor: released.cursor, unblocked: [],
  }]);
  await joined.close();
  assert.equal((await read()).isError, true);
  assert.equal((await search()).isError, true);
  assert.equal((await reader.callTool({ name: "team_archive_read", arguments: task })).isError, true);
  assert.equal((await reader.callTool({ name: "team_feature_context", arguments: task })).isError, true);
  assert.equal((await reader.callTool({ name: "team_runs", arguments: task })).isError, true);
  const denied = await reader.callTool({ name: "team_changes", arguments: { project: "atlas", after: before.changeCursor } });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).code, "forbidden");
  admin("member", "revoke", "bob");
  await assert.rejects(reader.listTools(), /401|unauthorized/i);
  await reader.close();
  assert.ok(!existsSync(env.TWIG_HOME));
  console.log("Team records, memory, tasks, runs, changes, onboarding, console, audit and live revocation passed:", container ? "Compose" : backend ?? "CLI");
} finally {
  try { await stop(); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
