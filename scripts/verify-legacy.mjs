// 在完整克隆运行 node scripts/verify-legacy.mjs。历史源码和新旧库只使用临时目录。
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import assert from "node:assert/strict";

const releases = [
  ["47ea37cd96a2b3532151d3f66d3ee27f7dbd440f", 6, "project"],
  ["6099a4a71d6b533a886b2ad8b95a8c6fdd6220ad", 7, "twig"],
  ["c4c7847fce71755371c1d591fb9146ee6602084f", 7, "project"],
];

for (const [commit, schema, location] of releases) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-upgrade-")));
  try {
    const old = join(dir, "old");
    mkdirSync(old);
    const input = execFileSync("git", ["archive", commit, "package.json", "src", "templates"]);
    execFileSync("tar", ["-x", "-C", old], { input });
    symlinkSync(resolve("node_modules"), join(old, "node_modules"), "dir");
    const version = JSON.parse(readFileSync(join(old, "package.json"))).version;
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
    writeFileSync(join(root, ".twig.json"), JSON.stringify({ qualityCommands: { test: "echo OK" } }));
    legacy("init", "--archive-location", location, "--archive-root", "notes", "--spec-file", "guide.md", "--no-agents-md");
    legacy("append-session", "--key", "api", "--title", "old", "--content", "历史会话", "--started-at", "2026-12-10");
    legacy("record-decision", "--key", "api", "--title", "历史决策", "--body", "证据");
    legacy("run-quality");
    legacy("lock", "acquire", "--key", "api", "--session", "A");
    if (schema === 7) legacy("handoff", "--key", "api", "--progress", "历史交接", "--next", "复核");
    const base = location === "twig" ? join(home, "archives/1-repo") : root;
    const spec = join(base, "guide.md");
    const md = join(base, "notes/features/api/决策记录.md");
    appendFileSync(md, "\n手改正文\n");
    appendFileSync(spec, "\n<<<<<<< 本地\n旧\n=======\n新\n>>>>>>> 模板\n");
    const before = db();
    assert.equal(before.readUInt32BE(60), schema);
    const view = JSON.parse(current("collaboration", "--json"));
    assert.equal(view.features[0].lock.sessionId, "A");
    assert.equal(view.quality.ok, true);
    const resume = () => JSON.parse(current("resume", "--key", "api", "--json"));
    assert.equal(resume().last?.note.progress, schema === 7 ? "历史交接" : undefined);
    assert.match(current("decisions", "--key", "api"), /手改正文/);
    assert.match(current("upgrade-spec", "--dry-run"), /待人工裁决/);
    assert.deepEqual(db(), before);
    const pack = join(dir, "legacy.json");
    if (version === "0.9.7") legacy("backup", "--output", pack);
    for (let i = 0; i < 2; i++) {
      current("declare-scope", "--key", "api", "--session", "A", "--path", "src");
      assert.equal(db().readUInt32BE(60), 8);
      assert.equal(resume().last?.seq, schema === 7 ? 2 : undefined);
      assert.match(current("decisions", "--key", "api"), /手改正文/);
      assert.match(current("upgrade-spec", "--dry-run"), /待人工裁决/);
      assert.match(readFileSync(spec, "utf8"), /<<<<<<< 本地/);
      assert.match(readFileSync(join(base, "notes/features/api/会话记录.md"), "utf8"), /历史会话/);
      assert.equal(JSON.parse(current("collaboration", "--json")).quality.ok, true);
    }
    if (version === "0.9.7") {
      root = join(dir, "target");
      home = join(dir, "new-home");
      const restore = ["restore", "--input", pack];
      for (const options of [["--dry-run"], []]) {
        assert.match(call(process.cwd(), [...restore, ...options], 1), /不兼容/);
        assert(!existsSync(root) && !existsSync(home));
      }
      legacy(...restore, "--dry-run");
      legacy(...restore);
      assert.equal(db().readUInt32BE(60), 7);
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
