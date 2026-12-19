import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";

let sandbox: string, root: string, home: string;
const env = () => ({ ...process.env, TWIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
function git(...args: string[]) {
  return execFileSync("git", ["-c", "user.email=test@example.org", "-c", "user.name=Test", ...args],
    { cwd: root, env: env(), encoding: "utf8" }).trim();
}
function cli(code: number, ...args: string[]) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, "--root", root],
    { env: env(), encoding: "utf8" });
  expect(r.status, r.stderr + r.stdout).toBe(code);
  return r.stdout + r.stderr;
}
function mcp(name: string, args = {}) {
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: { root, feature_key: "api", ...args } } }) + "\n";
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], { env: env(), input, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout).result;
}
const read = (key = "api") => JSON.parse(cli(0, "resume", "--key", key, "--json"));
const give = (code = 0) => JSON.parse(cli(code, "handoff", "--key", "api", "--progress", "接口草案",
  "--session", "A", "--blockers", "等字段确认", "--next", "补回归", "--json"));
const save = (name: string, value: string) => writeFileSync(join(root, name), value);
const init = (location = "project") => cli(0, "init", "--archive-location", location, "--archive-root", "notes",
  "--spec-file", "guide.md", "--no-agents-md");
const append = () => cli(0, "append-session", "--key", "api", "--title", "设计", "--content", "旧记录", "--started-at", "2026-01-01");
function snapshot() {
  return readdirSync(sandbox, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name)).toString("base64")]);
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "twig-transfer-")));
  root = join(sandbox, "project");
  home = join(sandbox, "home");
  mkdirSync(root);
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

it("CLI A → stdio / CLI B：只读，双写，项目 Git、验收、决策与时效独立比较", () => {
  git("init", "-q", "-b", "main");
  save(".twig.json", JSON.stringify({ qualityCommands: { test: "echo PRIVATE_LOG" } }));
  init();
  append();
  save("notes/features/api/验收清单.md", "- [ ] 接口\n- [x] 数据\n");
  save("api.ts", "start");
  save("old.ts", "old");
  git("add", ".");
  git("commit", "-qm", "base");
  cli(0, "start-feature", "--key", "api", "--type", "延续", "--session", "A");
  save("api.ts", "SECRET_SOURCE");
  save("no change", "unchanged");
  cli(0, "run-quality");
  const index = readFileSync(join(root, ".git/index"));
  const result = give();
  expect(result.seq).toBe(2);
  expect(result.baseline.quality.evidence.state).toBe("current");
  expect(readFileSync(join(root, ".git/index")).equals(index)).toBe(true);
  expect(readFileSync(result.path, "utf8")).toContain("等字段确认");
  const db = new Database(join(home, "twig.db"), { readonly: true });
  const row = db.prepare("SELECT * FROM feature_handoffs").get() as any;
  expect(row.note).toContain("等字段确认");
  expect(row.facts).not.toMatch(/SECRET_SOURCE|PRIVATE_LOG/);
  db.close();
  const before = snapshot();
  const same = read();
  expect(same.changes.state).toBe("unchanged");
  expect(same.current.feature.lock.sessionId).toBe("A");
  expect(mcp("resume").structuredContent).toEqual(same);
  expect(snapshot()).toEqual(before);

  save("contract.ts", "new");
  git("add", "contract.ts");
  git("commit", "-qm", "contract");
  save("api.ts", "second");
  save("staged.ts", "staged");
  git("add", "staged.ts");
  save("staged.ts", "and unstaged");
  rmSync(join(root, "old.ts"));
  save("new file", "untracked");
  save("notes/features/api/验收清单.md", "- [x] 接口\n- [ ] 数据\n- [ ] 错误码\n");
  cli(0, "record-decision", "--key", "api", "--title", "沿用游标", "--body", "依据");
  const { changes, current, last } = read();
  expect(last.note.next).toBe("补回归");
  expect(changes.git.commits.items).toEqual([git("rev-parse", "HEAD")]);
  expect(changes.git.committed.items).toContainEqual({ path: "contract.ts", status: "A" });
  expect(changes.git.files.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "api.ts", change: "modified", unstaged: "M" }),
    expect.objectContaining({ path: "staged.ts", staged: "A", unstaged: "M" }),
    expect.objectContaining({ path: "old.ts", deleted: true }),
    expect.objectContaining({ path: "new file", untracked: true }),
  ]));
  expect(JSON.stringify(changes)).not.toMatch(/no change|会话记录|PRIVATE_LOG/);
  expect(changes.checklist.checked.items[0].text).toBe("接口");
  expect(changes.checklist.reopened.items[0].text).toBe("数据");
  expect(changes.checklist.added.items[0].text).toBe("错误码");
  expect(changes.decisions.items[0].title).toBe("沿用游标");
  expect(current.quality.evidence.state).toBe("stale");
  const output = cli(0, "resume", "--key", "api");
  expect(output).toContain("重跑 twig run-quality");
  if (process.env.TWIG_TEST_SAMPLE) console.log(output);
  expect(give(1).ok).toBe(false);
  expect(read().last.seq).toBe(2);
  git("switch", "-qc", "other");
  expect(read().changes.git.reason).toContain("分支切换");
  git("switch", "-q", "main");
  git("reset", "-q", "--soft", git("commit-tree", "HEAD^{tree}", "-m", "replacement"));
  expect(read().changes.git.reason).toContain("历史被改写");
}, 45000);

it("子目录项目接续仅统计本项目提交，忽略兄弟项目与会话记录", () => {
  git("init", "-q", "-b", "main");
  root = join(root, "apps", "web");
  mkdirSync(root, { recursive: true });
  cli(0, "init", "--archive-root", "doc/notes[1]", "--no-agents-md");
  append();
  git("add", ".");
  git("commit", "-qm", "base");
  give();
  git("add", ".");
  git("commit", "-qm", "session");
  save("../other.ts", "outside");
  git("add", "../other.ts");
  git("commit", "-qm", "other");
  expect(read().changes).toMatchObject({ state: "unchanged", git: {
    commits: { items: [], omitted: 0 }, committed: { items: [], omitted: 0 },
  } });

  save("api.ts", "inside");
  git("add", "api.ts");
  git("commit", "-qm", "change");
  expect(read().changes).toMatchObject({ state: "changed", git: {
    commits: { items: [git("rev-parse", "HEAD")], omitted: 0 },
    committed: { items: [{ path: "api.ts", status: "A" }], omitted: 0 },
  } });
}, 20000);

it("托管自定义路径，stdio 写入，普通会话与自检不替换基线，非 Git 与项目/功能隔离", () => {
  init("twig");
  append();
  expect(read().last).toBeNull();
  const args = { progress: "touch injected", next: "复核", blockers: "待确认" };
  const r = mcp("handoff", args).structuredContent;
  expect(r.path.startsWith(home)).toBe(true);
  expect(readFileSync(r.path, "utf8")).toContain("touch injected");
  append();
  cli(0, "check");
  const restored = read();
  expect(restored.last.seq).toBe(2);
  expect(restored.latestSession.seq).toBe(3);
  expect(restored.changes.git.reason).toContain("非 Git");
  expect(existsSync(join(root, "injected"))).toBe(false);
  expect(read("other").last).toBeNull();
  root = join(sandbox, "second");
  mkdirSync(root);
  init();
  append();
  expect(read().last).toBeNull();
}, 30000);

it("未建库、v6、待迁移路径均不触发写操作", () => {
  expect(cli(1, "resume", "--key", "api")).toContain("数据库不存在");
  expect(mcp("resume").isError).toBe(true);
  expect(existsSync(home)).toBe(false);
  init();
  append();
  const db = new Database(join(home, "twig.db"));
  db.exec("DROP TABLE feature_handoffs");
  db.pragma("user_version = 6");
  db.close();
  save(".twig.json", JSON.stringify({ archiveLocation: "twig" }));
  const before = snapshot();
  expect(read().warnings.join()).toMatch(/登记.*旧库/);
  expect(mcp("resume").structuredContent.last).toBeNull();
  expect(snapshot()).toEqual(before);
}, 20000);

it("历史失败和过期分开，门禁不执行命令，范围有界，普通 check 可重跑", () => {
  git("init", "-q");
  save(".twig.json", JSON.stringify({ qualityCommands: { test: "touch ran && exit 1" } }));
  init();
  append();
  git("add", ".");
  git("commit", "-qm", "base");
  const first = give();
  expect(first.ok).toBe(true);
  expect(existsSync(join(root, "ran"))).toBe(false);
  git("add", "notes/features/api/会话记录.md");
  cli(0, "check");
  expect(read().changes.state).toBe("unchanged");
  cli(1, "run-quality");
  rmSync(join(root, "ran"));
  for (let i = 0; i < 22; i++) save("file " + i, String(i));
  const failed = give(1);
  expect(failed.gate.issues.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ level: "error", check: "quality" }),
    expect.objectContaining({ level: "warn", check: "quality-evidence" }),
  ]));
  expect(mcp("handoff", { progress: "失败", next: "修复" }).isError).toBe(true);
  const r = read();
  expect(existsSync(join(root, "ran"))).toBe(false);
  expect(r.last.seq).toBe(first.seq);
  expect(r.current.quality.ok).toBe(false);
  expect(r.changes.git.files.omitted).toBe(10);
  expect(r.changes.git.files.items).toHaveLength(12);
  expect(cli(0, "resume", "--key", "api")).toContain("省略 10 项");
}, 30000);

it("写入同步哈希失败撤销追加，缺失清单不臆造删除或完成，损坏的基线可降级", () => {
  init();
  append();
  const first = give();
  const saved = readFileSync(first.path, "utf8");
  const db = new Database(join(home, "twig.db"));
  db.exec("CREATE TRIGGER fail_sync BEFORE INSERT ON file_sync BEGIN SELECT RAISE(ABORT, 'sync failed'); END");
  db.close();
  expect(cli(1, "handoff", "--key", "api", "--progress", "不落盘", "--next", "复核")).toContain("sync failed");
  expect(readFileSync(first.path, "utf8")).toBe(saved);
  rmSync(join(root, "notes/features/api/验收清单.md"));
  const r = read();
  expect(r.last.seq).toBe(first.seq);
  expect(r.changes.checklist).toBeNull();
  const damaged = new Database(join(home, "twig.db"));
  damaged.exec("UPDATE feature_handoffs SET facts = '{'");
  damaged.close();
  expect(read().warnings.join()).toContain("基线损坏");
}, 20000);
