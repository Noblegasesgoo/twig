import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { Repositories } from "../src/storage/repositories.js";

it("CLI 和 stdio 只允许重新开工解除排队；依赖再次阻塞不影响已有锁", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-queued-lock-")));
  const root = join(dir, "repo");
  const home = join(dir, "home");
  const env = { ...process.env, HOME: dir, TWIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  function cli(code: number, ...args: string[]) {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, "--root", root],
      { env, encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(code);
    return code === 1 ? r.stderr : r.stdout;
  }
  function mcp(name: string, session: string, params = {}) {
    const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: { root, feature_key: "report", session_id: session, ...params } } }) + "\n";
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], { env, input, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout).result;
  }
  function snapshot() {
    const db = new Database(join(home, "twig.db"), { readonly: true });
    try {
      const repos = new Repositories(db);
      const id = repos.getProjectByRoot(root)!.id;
      return { features: repos.listFeatures(id), locks: repos.scopedLocks(id),
        branches: git("branch"), index: readFileSync(join(root, ".git/index")) };
    } finally { db.close(); }
  }
  const acquire = ["lock", "acquire", "--key", "report", "--session", "A"];
  function expectBlocked() {
    const before = snapshot();
    expect(before.locks).toEqual([]);
    expect(cli(1, ...acquire)).toContain("重新开工");
    expect(snapshot()).toEqual(before);
    const rejected = mcp("acquire_lock", "B");
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0].text).toContain("重新开工");
    expect(snapshot()).toEqual(before);
  }
  try {
    mkdirSync(root);
    git("init", "-qb", "main");
    cli(0, "init", "--no-agents-md");
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "base");

    cli(2, "start-feature", "--key", "report", "--type", "新需求", "--session", "A", "--depends-on", "api");
    expectBlocked();
    cli(0, "update-status", "--key", "api", "--status", "已完成");
    expectBlocked();
    const started = mcp("start_feature", "A", { task_type: "新需求" });
    expect(JSON.parse(started.content[0].text)).toMatchObject({ queued: false, branch: "main-report" });
    expect(git("branch", "--show-current").trim()).toBe("main-report");

    cli(0, "declare-scope", "--key", "report", "--session", "A", "--path", "src");
    cli(0, "update-status", "--key", "api", "--status", "开发中");
    const held = snapshot();
    expect(held.locks).toMatchObject([{ session: "A", paths: ["src"] }]);
    expect(JSON.parse(cli(0, ...acquire))).toEqual({ acquired: true, holder: "A" });
    expect(JSON.parse(mcp("acquire_lock", "B").content[0].text)).toEqual({ acquired: false, holder: "A" });
    expect(snapshot()).toEqual(held);

    cli(0, "lock", "release", "--key", "report", "--session", "A");
    expectBlocked(); // 本身仍是开发中，仅依赖未完成。

    const retry = cli(2, "start-feature", "--key", "report", "--type", "延续", "--session", "B");
    expect(JSON.parse(retry)).toMatchObject({ queued: true, branch: null, blockers: ["api"] });
    const queued = snapshot();
    expect(queued.features.find(f => f.key === "report")).toMatchObject({ status: "排队中", dependsOn: ["api"] });
    expect(queued.locks).toEqual([]);
    expect(queued.branches).toBe(held.branches);
    expect(queued.index).toEqual(held.index);

    cli(0, "update-status", "--key", "api", "--status", "已完成");
    const resumed = mcp("start_feature", "B", { task_type: "延续" });
    expect(JSON.parse(resumed.content[0].text)).toMatchObject({ queued: false, branch: "main-report" });
    const active = snapshot();
    expect(active.features.find(f => f.key === "report")).toMatchObject({ status: "开发中", dependsOn: ["api"] });
    expect(active.locks).toMatchObject([{ key: "report", session: "B", paths: [] }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 45000);
