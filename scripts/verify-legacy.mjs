// 在完整克隆运行 node scripts/verify-legacy.mjs。历史源码和新旧库只使用临时目录。
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { tsImport } from "tsx/esm/api";
import assert from "node:assert/strict";

// Never exercise migrations against an operator's configured team store.
for (const key of Object.keys(process.env)) if (key.startsWith("TWIG_TEAM_")) delete process.env[key];

const releases = [
  // v0.9.4 发布前已使用 archive_location 的 v5 检出。
  ["86dad04332e8a2cc0913a3e570c6fa6d3dfb0ce3", 5, "project"],
  ["47ea37cd96a2b3532151d3f66d3ee27f7dbd440f", 6, "project"],
  ["6099a4a71d6b533a886b2ad8b95a8c6fdd6220ad", 7, "twig"],
  ["c4c7847fce71755371c1d591fb9146ee6602084f", 7, "project"],
  ["9ed29eeaae39753f3321cd9b7e9840dc2eef07fe", 8, "project"],
  ["52744f691b425a140ce86da216d9a71f6b43f26c", 8, "twig"],
  ["a82929f817afb743a9c706b76b6646448357b2af", 8, "project"],
  ["a65a484d591072aecba5803550a8d15a9d8943f8", 8, "twig"],
  ["c7cf4217c076968e07fb7eea7314ae037cb5dbaf", 8, "project"],
  ["b33180f7ca88b19b1aba48f8f95ecd087d3f9509", 8, "twig"],
  ["74d1cee66348c7a21319ecdaa2aaa044984a3ec2", 8, "project"],
  ["45b7f43564e726a5dfa1ebe35373f5f4db589931", 8, "twig"],
  ["fa06004f057b3b786d0180847d0aa405459e79e4", 8, "project"],
];

// 包括项目配置、档案、SQLite 主文件及可能存在的 WAL/SHM。
function snapshot(path) {
  return readdirSync(path, { recursive: true }).sort().map(name => {
    const file = join(path, name);
    return [name, statSync(file).isDirectory() ? null : readFileSync(file)];
  });
}

// Build a genuine pre-migration team directory. Tokens live only in this process.
async function verifyTeamUpgrade(old, data, version) {
  const load = async dir => (await tsImport(join(dir, "src/services/teamService.ts"), import.meta.url)).TeamService;
  const Old = await load(old);
  const Current = await load(process.cwd());
  const legacy = new Old(data);
  const key = { project: "atlas", kind: "spec", key: "接口约定" };
  const project = { project: key.project };
  const task = { ...project, key: "api/v2.1" };
  let alice, bob, entry, active, previous;
  try {
    legacy.addProject("atlas", "Atlas");
    alice = legacy.addMember("alice");
    bob = legacy.addMember("bob");
    legacy.grant("atlas", "alice", "editor");
    legacy.grant("atlas", "bob", "reader");
    entry = legacy.publish(alice, { ...key, expectedRevision: 0, content: "v1 契约" });
    if (["1.5.0", "1.6.0", "1.7.0"].includes(version)) {
      legacy.taskWrite(alice, { ...task, action: "create", title: "接续旧任务", expectedRevision: 0 });
      active = legacy.taskWrite(alice, { ...task, action: "claim", session: "A", expectedRevision: 1 });
      legacy.memoryWrite(alice, { ...project, scope: "personal", key: "仅自己可见", content: "旧笔记",
        source: "个人备忘", expectedRevision: 0 });
      previous = legacy.start(bob, project);
    }
  } finally { legacy.close(); }
  const records = join(data, "records");
  const before = snapshot(records);
  const current = new Current(data);
  try {
    assert.deepEqual(current.context(bob, key).items, [entry]);
    const initial = current.start(bob, project);
    const after = previous?.changeCursor ?? null;
    if (["1.6.0", "1.7.0"].includes(version)) assert.ok(after);
    assert.equal(initial.changeCursor, after);
    assert.deepEqual(current.changes(bob, { ...project, after }), { items: [], nextCursor: after, hasMore: false });
    if (previous) {
      assert.equal(initial.cursor, previous.cursor);
      assert.deepEqual(initial.tasks, previous.tasks);
      assert.deepEqual(current.start(alice, project).myTasks, { items: previous.tasks.items, nextBefore: null });
      assert.equal(current.memorySearch(alice, project).items[0].content, "旧笔记");
      assert.deepEqual(current.memorySearch(bob, project).items, []);
      current.taskWrite(alice, { ...task, action: "complete", expectedRevision: active.revision, lease: active.lease });
      assert.deepEqual(current.taskEvents(bob, { ...project, after: previous.cursor }).items.map(t => t.action), ["complete"]);
    }
    const memory = { project: "atlas", scope: "project", key: key.key,
      expectedRevision: 0, content: "沿用契约", source: "spec, revision 1" };
    assert.throws(() => current.memoryWrite(bob, memory), { code: "forbidden" });
    current.memoryWrite(alice, memory);
    assert.equal(current.memorySearch(bob, { project: "atlas" }).items[0].content, memory.content);
  } finally { current.close(); }
  assert.deepEqual(snapshot(records), before);
  assert.throws(() => new Old(data), { code: "internal" });
  const reopened = new Current(data);
  try {
    assert.deepEqual(reopened.history(bob, key).items, [entry]);
    const changes = reopened.changes(bob, { ...project, after: previous?.changeCursor ?? null });
    assert.deepEqual(changes.items.map(event => event.action), previous ? ["complete", "write"] : ["write"]);
    assert.equal(changes.nextCursor, reopened.start(bob, project).changeCursor);
  }
  finally { reopened.close(); }
  console.log(`team v${version} upgrade, grant preservation and downgrade refusal OK`);
}

for (const [commit, schema, location] of releases) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-upgrade-")));
  try {
    const old = join(dir, "old");
    mkdirSync(old);
    const input = execFileSync("git", ["archive", commit, "package.json", "src", "templates"]);
    execFileSync("tar", ["-x", "-C", old], { input });
    symlinkSync(resolve("node_modules"), join(old, "node_modules"), "dir");
    const version = JSON.parse(readFileSync(join(old, "package.json"))).version;
    if (["1.1.0", "1.5.0", "1.6.0", "1.7.0"].includes(version)) await verifyTeamUpgrade(old, join(dir, "team"), version);
    const hasBackup = existsSync(join(old, "src/services/backupService.ts"));
    const scope = "src/private-v100-scope";
    let root = join(dir, "repo"), home = join(dir, "home");
    const call = (source, args, code = 0) => {
      const result = spawnSync(process.execPath, ["--import", "tsx", join(source, "src/cli.ts"), ...args, "--root", root],
        { encoding: "utf8", env: { ...process.env, HOME: dir, TWIG_HOME: home, GIT_CEILING_DIRECTORIES: dir } });
      assert.equal(result.status, code, result.stderr + result.stdout);
      return result.stdout + result.stderr;
    };
    const legacy = (...args) => call(old, args);
    const current = (...args) => call(process.cwd(), args);
    const db = () => readFileSync(join(home, "twig.db"));
    mkdirSync(root);
    if (version === "2.0.1") {
      // 旧客户端在真实 Git 仓库生成证据，新客户端应原样认出三个层次的内容。
      const git = (...args) => execFileSync("git", args, { cwd: root,
        env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      git("init", "-q");
      writeFileSync(join(root, "入口.ts"), "original");
      git("add", "入口.ts");
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
      writeFileSync(join(root, "入口.ts"), "staged");
      git("add", "入口.ts");
      writeFileSync(join(root, "入口.ts"), "edited");
      writeFileSync(join(root, "other.ts"), "draft");
    }
    writeFileSync(join(root, ".twig.json"), JSON.stringify({ qualityCommands: { test: "echo OK" } }));
    legacy("init", "--archive-location", location, "--archive-root", "notes", "--spec-file", "guide.md", "--no-agents-md");
    legacy("append-session", "--key", "api", "--title", "old", "--content", "历史会话", "--started-at", "2026-12-10");
    legacy("record-decision", "--key", "api", "--title", "历史决策", "--body", "证据");
    legacy("run-quality");
    legacy("lock", "acquire", "--key", "api", "--session", "A");
    if (schema === 8) legacy("declare-scope", "--key", "api", "--session", "A", "--path", scope);
    if (schema >= 7) legacy("handoff", "--key", "api", "--progress", "历史交接", "--next", "复核");
    const base = location === "twig" ? join(home, "archives/1-repo") : root;
    const spec = join(base, "guide.md");
    const md = join(base, "notes/features/api/决策记录.md");
    appendFileSync(md, "\n手改正文\n");
    appendFileSync(spec, "\n<<<<<<< 本地\n旧\n=======\n新\n>>>>>>> 模板\n");
    assert.equal(db().readUInt32BE(60), schema);
    if (schema === 5) {
      const saved = [snapshot(root), snapshot(home)];
      assert.match(call(process.cwd(), ["doctor"], 1), /v5.*备份.*twig init/);
      assert.deepEqual([snapshot(root), snapshot(home)], saved);
      current("init", "--no-agents-md");
      assert.equal(db().readUInt32BE(60), 8);
    }
    const before = db();
    const overview = () => JSON.parse(current("collaboration", "--json"));
    const view = overview();
    if (version === "2.0.1") {
      assert.equal(view.quality.evidence.state, "current");
      writeFileSync(join(root, "other.ts"), "other");
      assert.equal(overview().quality.evidence.state, "stale");
      writeFileSync(join(root, "other.ts"), "draft");
      assert.equal(overview().quality.evidence.state, "current");
    }
    if (schema === 8) assert.deepEqual(view.features[0].paths, [scope]);
    assert.equal(view.features[0].lock.sessionId, "A");
    assert.equal(view.quality.ok, true);
    const files = [snapshot(root), snapshot(home)];
    const { items } = JSON.parse(current("next", "--json"));
    assert.deepEqual(items.map(item => item.key), ["api"]);
    assert.match(items[0].action, /\S/);
    assert.match(items[0].revision, /\S/);
    assert.equal(items[0].revision, view.features[0].revision);
    assert.deepEqual([snapshot(root), snapshot(home)], files);
    const resume = () => JSON.parse(current("resume", "--key", "api", "--json"));
    assert.equal(resume().last?.note.progress, schema >= 7 ? "历史交接" : undefined);
    assert.match(current("decisions", "--key", "api"), /手改正文/);
    assert.match(current("upgrade-spec", "--dry-run"), /待人工裁决/);
    assert.deepEqual(db(), before);
    const pack = join(dir, "legacy.json");
    if (hasBackup) {
      legacy("backup", "--output", pack);
      if (schema === 8) {
        const raw = readFileSync(pack, "utf8");
        const { manifest } = JSON.parse(raw);
        assert.equal(manifest.version, version);
        assert.equal(manifest.schema, 8);
        // 保留交接时的锁快照，排除当前声明的工作范围。
        assert.equal(JSON.parse(manifest.records.handoffs[0].facts).feature.lock.sessionId, "A");
        assert(!raw.includes(scope));
      }
    }
    for (let i = 0; i < 2; i++) {
      if (schema === 8) current("lock", "acquire", "--key", "api", "--session", "A");
      else current("declare-scope", "--key", "api", "--session", "A", "--path", "src");
      assert.equal(db().readUInt32BE(60), 8);
      assert.equal(resume().last?.seq, schema >= 7 ? 2 : undefined);
      assert.match(current("decisions", "--key", "api"), /手改正文/);
      assert.match(current("upgrade-spec", "--dry-run"), /待人工裁决/);
      assert.match(readFileSync(spec, "utf8"), /<<<<<<< 本地/);
      assert.match(readFileSync(join(base, "notes/features/api/会话记录.md"), "utf8"), /历史会话/);
      const after = overview();
      assert.equal(after.quality.ok, true);
      assert.equal(after.features[0].lock.sessionId, "A");
      if (schema === 8) {
        assert.equal(after.features[0].lock.acquiredAt, view.features[0].lock.acquiredAt);
        assert.deepEqual(after.features[0].paths, [scope]);
      }
    }
    if (hasBackup) {
      const fresh = join(dir, "current.json");
      if (schema === 8) current("backup", "--output", fresh);
      root = join(dir, "target");
      home = join(dir, "new-home");
      const restore = ["restore", "--input", pack];
      for (const options of [["--dry-run"], []]) {
        assert.match(call(process.cwd(), [...restore, ...options], 1), /不兼容/);
        assert(!existsSync(root) && !existsSync(home));
        if (schema === 8) {
          assert.match(call(old, ["restore", "--input", fresh, ...options], 1), /不兼容/);
          assert(!existsSync(root) && !existsSync(home));
        }
      }
      legacy(...restore, "--dry-run");
      legacy(...restore);
      assert.equal(db().readUInt32BE(60), schema);
      const restored = overview().features[0];
      assert.equal(restored.lock, null);
      assert.deepEqual(restored.paths, []);
      current("lock", "acquire", "--key", "api", "--session", "B");
      // lock 命令退出时 WAL 可能仍未 checkpoint，直接读取 SQLite 提交视图。
      const live = new Database(join(home, "twig.db"), { readonly: true });
      try { assert.equal(live.pragma("user_version", { simple: true }), 8); }
      finally { live.close(); }
      assert.equal(resume().last.note.progress, "历史交接");
    }
    console.log(version, location, "OK");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
