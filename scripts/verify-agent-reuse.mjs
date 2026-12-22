// After npm run build: node scripts/verify-agent-reuse.mjs [dist-directory] [rounds]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dist = resolve(process.argv[2] ?? join(import.meta.dirname, "../dist"));
const rounds = Number(process.argv[3] ?? 1);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
const home = realpathSync(mkdtempSync(join(tmpdir(), "twig-agent-")));
const env = { PATH: process.env.PATH, HOME: home, TWIG_HOME: join(home, ".twig"), GIT_CONFIG_NOSYSTEM: "1" };
const cli = join(dist, "cli.js");
const entry = join(dist, "index.js");
const alpha = join(home, "alpha");
const beta = join(home, "beta");
const query = { root: alpha, session_id: "A", feature_key: "api", paths: ["src/api", "tests/api.ts"] };
const meter = join(home, "usage.cjs");
const log = join(home, "usage.jsonl");

function run(args, status = 0, measured = false) {
  const child = spawnSync(process.execPath, [...(measured ? ["--require", meter] : []), cli, ...args],
    { env, cwd: home, encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, status, child.error?.message ?? child.stderr);
  return (status ? child.stderr : child.stdout).trim();
}

function next({ root, session_id, feature_key, paths }, status = 0, measured = false) {
  return run(["next", "--root", root, "--json", ...(session_id ? ["--session", session_id] : []),
    "--key", feature_key, ...paths.flatMap(p => ["--path", p])], status, measured);
}

async function connected(args, fn) {
  const client = new Client({ name: "twig-verify", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd: home, env });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const name of ["next_actions", "get_spec", "get_feature_state", "collaboration", "resume"]) {
      assert.ok(tools.some(t => t.name === name), name);
    }
    await fn(client, transport);
  } finally {
    await client.close();
  }
}

async function read(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
}

async function verify() {
  for (const [root, name, session] of [[alpha, "alpha", "A"], [beta, "beta", "B"]]) {
    mkdirSync(root);
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    run(["init", "--root", root, "--name", name]);
    run(["update-status", "--root", root, "--key", "api", "--status", "开发中", "--session", session]);
    run(["lock", "acquire", "--root", root, "--key", "api", "--session", session]);
  }
  const config = join(alpha, ".twig.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config)), qualityCommands: { test: "true" } }));
  const source = join(alpha, "source.txt");
  writeFileSync(source, "one");
  run(["run-quality", "--root", alpha]);

  const expected = JSON.parse(next(query));
  for (const args of [[cli], [cli, "serve"]]) {
    await connected(args, async client => assert.deepEqual(await read(client, "next_actions", query), expected));
  }

  await connected([entry], async (client, transport) => {
    async function compare(args, project, holder, action) {
      const view = await read(client, "next_actions", args);
      assert.deepEqual(view, JSON.parse(next(args)));
      assert.deepEqual([view.project, view.session, view.items[0].holder, view.items[0].action],
        [project, args.session_id ?? null, holder, action]);
      return view.items[0].revision;
    }
    const revision = await compare(query, "alpha", "A", "continue");
    await compare({ ...query, root: beta }, "beta", "B", "held");
    await compare({ ...query, session_id: "B" }, "alpha", "A", "held");
    await compare({ ...query, session_id: undefined }, "alpha", "A", "held");
    for (const args of [{ ...query, root: home }, { ...query, feature_key: "missing" }, { ...query, paths: ["../x"] }]) {
      const result = await client.callTool({ name: "next_actions", arguments: args });
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, "twig 错误：" + next(args, 1));
    }

    run(["lock", "release", "--root", alpha, "--key", "api", "--session", "A", "--revision", revision]);
    assert.notEqual(await compare(query, "alpha", null, "review"), revision);
    run(["lock", "acquire", "--root", alpha, "--key", "api", "--session", "B"]);
    await compare(query, "alpha", "B", "held");

    for (const state of ["current", "stale"]) {
      if (state === "stale") writeFileSync(source, "two");
      const summary = await read(client, "collaboration", { root: alpha });
      assert.equal(summary.rootPath, alpha);
      assert.equal(summary.quality.evidence.state, state);
      const resume = await read(client, "resume", { root: alpha, feature_key: "api" });
      assert.deepEqual(resume, JSON.parse(run(["resume", "--root", alpha, "--key", "api", "--json"])));
      assert.equal(resume.current.quality.evidence.state, state);
    }

    const closed = new Promise(resolve => { client.onclose = resolve; });
    assert.ok(transport.pid > 0);
    process.kill(transport.pid, "SIGKILL");
    await closed;
    await assert.rejects(client.callTool({ name: "next_actions", arguments: query }), /not connected/i);
  });
  run(["lock", "release", "--root", alpha, "--key", "api", "--session", "B"]);
  run(["lock", "acquire", "--root", alpha, "--key", "api", "--session", "A"]);
  const fresh = JSON.parse(next(query));
  await connected([entry], async client => assert.deepEqual(await read(client, "next_actions", query), fresh));
  return fresh;
}

async function measure(mode, count, expected) {
  writeFileSync(log, "");
  const start = performance.now();
  let ready, done;
  if (mode === "stdio") {
    await connected(["--require", meter, entry], async client => {
      ready = performance.now();
      for (let i = 0; i < count; ++i) assert.deepEqual(await read(client, "next_actions", query), expected);
      done = performance.now();
    });
  } else {
    for (let i = 0; i < count; ++i) assert.deepEqual(JSON.parse(next(query, 0, true)), expected);
  }
  const end = performance.now();
  const usage = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(usage.length, mode === "stdio" ? 1 : count);
  return { mode, count, elapsedMs: end - start, ...(mode === "stdio" && {
    handshakeAndListMs: ready - start, callsMs: done - ready, closeMs: end - done,
  }), childCpuMs: usage.reduce((sum, u) => sum + u.userCPUTime + u.systemCPUTime, 0) / 1000,
  peakChildRssKiB: Math.max(...usage.map(u => u.maxRSS)) };
}

try {
  const expected = await verify();
  // Collect per-child metrics at exit on both paths. No SDK driver or Git subprocess CPU in these figures.
  writeFileSync(meter, `process.on("exit", () => require("node:fs").appendFileSync(
    ${JSON.stringify(log)}, JSON.stringify(process.resourceUsage()) + "\\n"));`);
  const samples = [];
  for (let round = 1; round <= rounds; ++round) {
    for (const count of [1, 10, 100]) {
      for (const mode of round % 2 ? ["cli", "stdio"] : ["stdio", "cli"]) {
        samples.push({ round, ...await measure(mode, count, expected) });
      }
    }
  }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
    entries: ["index.js", "cli.js", "cli.js serve"], checks: ["project switch", "session switch", "observer",
      "lock transfer", "errors", "current and stale evidence", "disconnect and reconnect"], samples }, null, 2));
} finally {
  rmSync(home, { recursive: true, force: true });
}
