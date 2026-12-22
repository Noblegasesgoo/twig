// Run after npm run build. --docker exercises the shipped Compose file with a fresh, private volume.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const container = process.argv.includes("--docker");
const dir = mkdtempSync(join(tmpdir(), "twig-team-"));
const env = {
  ...process.env, TWIG_HOME: join(dir, "personal"), TWIG_TEAM_HOME: join(dir, "team"),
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

try {
  await start();
  admin("project", "add", "atlas", "--name", "Atlas");
  const alice = admin("member", "add", "alice");
  const bob = admin("member", "add", "bob");
  admin("grant", "atlas", "alice", "editor");
  admin("grant", "atlas", "bob", "reader");
  const access = admin("access");
  assert.equal(JSON.parse(access).grants.length, 2);
  assert.ok(!access.includes(alice) && !access.includes(bob));

  const record = { project: "atlas", kind: "handoff", key: "checkout" };
  const writer = await connect(alice);
  const publish = await writer.callTool({ name: "team_publish", arguments: {
    ...record, content: "已联调，下一步补退款用例", expectedRevision: 0,
  } });
  assert.ok(!publish.isError);
  await writer.close();

  await start(true);
  const reader = await connect(bob);
  const read = () => reader.callTool({ name: "team_context", arguments: record });
  const { items } = JSON.parse((await read()).content[0].text);
  assert.equal(items.length, 1);
  assert.equal(items[0].author, "alice");
  assert.equal(items[0].content, "已联调，下一步补退款用例");
  admin("ungrant", "atlas", "bob");
  assert.equal((await read()).isError, true);
  admin("member", "revoke", "bob");
  await assert.rejects(reader.listTools(), /401|unauthorized/i);
  await reader.close();
  assert.ok(!existsSync(env.TWIG_HOME));
  console.log("Team handoff, persistence and live access changes passed:", container ? "Compose" : "CLI");
} finally {
  try { await stop(); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
