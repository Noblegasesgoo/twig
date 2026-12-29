import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { briefGraph } from "../src/services/briefGraph.js";
import { localBrief } from "../src/services/localBrief.js";
import { archiveBase } from "../src/services/archivePaths.js";
import { openDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";

let sandbox: string, home: string, root: string;
const args = () => ({ root, feature_key: "order" });
beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "twig-brief-")));
  home = join(sandbox, "home");
  root = join(sandbox, "app");
  mkdirSync(root);
  vi.stubEnv("TWIG_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

function setup(location: "project" | "twig" = "project", legacy = false) {
  const db = openDb();
  try {
    const repos = new Repositories(db);
    const p = repos.upsertProject("shop", root, "notes", "workflow.md", location);
    repos.upsertFeature(p.id, "order", { title: "退款 refundOrder", status: "开发中", dependsOn: ["inventory"] });
    repos.saveSpec(p.id, "1", "过时的旧规则");
    repos.appendDecision(p.id, "other", "无关决策", "其他功能");
    repos.appendDecision(p.id, "order", "旧决策标题", "旧决策正文");
    const entry = repos.appendSession(p.id, "order", "功能交接", "旧会话", "2026-05-06", null);
    repos.saveHandoff(entry.id, JSON.stringify({ progress: "已对账", next: "复核退款", blockers: "等上游" }), "private-baseline");
    repos.appendSession(p.id, "order", "总结", "最新普通会话", "2026-05-07", null);
    if (legacy) db.pragma("user_version = 6");
    const base = archiveBase(p);
    const folder = join(base, "notes/features/order");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(base, "workflow.md"), "必须使用定点金额");
    writeFileSync(join(base, "notes/项目约定.md"), "复用审计组件");
    writeFileSync(join(folder, "功能契约.md"), "禁止修改结算模块");
    writeFileSync(join(folder, "当前进度.md"), "退款已联调\napi_key=do-not-echo");
    writeFileSync(join(folder, "验收清单.md"), "- [X] 已通过项\n- [ ] 补并发验证");
    writeFileSync(join(folder, "决策记录.md"), "## D-1：保留流水\n采用幂等键");
    writeFileSync(join(root, "pay.ts"), 'function reserve(){return "raw-literal"}\nexport function refundOrder() {\n return reserve()\n}');
    return base;
  } finally { db.close(); }
}

function snapshot() {
  return readdirSync(sandbox, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isFile() && readFileSync(path).toString("base64")];
  });
}

it.each(["project", "twig"] as const)("reads %s archives and handoff without touching the DB or scanning by default", location => {
  setup(location);
  const before = snapshot();
  expect(() => localBrief({ ...args(), feature_key: "missing" })).toThrow(/未登记/);
  const result = localBrief(args());
  const out = JSON.stringify(result);
  for (const term of ["必须使用定点金额", "workflow.md", "复用审计组件", "禁止修改结算模块", "退款已联调",
    "inventory", "补并发验证", "验收清单.md:2", "保留流水", "决策记录.md:1", "复核退款", "等上游", "最新普通会话"]) {
    expect(out).toContain(term);
  }
  expect(out).not.toMatch(/旧决策|过时|其他功能|已通过项|do-not-echo|pay\.ts|private-baseline/);
  expect(out).not.toContain(sandbox);
  expect(result.incompleteRules).toBe(false);
  expect(result.used).toBe(Buffer.byteLength(out));
  expect(localBrief(args())).toEqual(result);
  const graph = JSON.stringify(localBrief({ ...args(), repos: ["app=" + root], indexed: true }));
  expect(graph).toContain("app/pay.ts:3");
  expect(graph).toContain("app/pay.ts:1#reserve");
  expect(graph).not.toContain("raw-literal");
  expect(snapshot()).toEqual(before);
});

it("opens a legacy snapshot without migrations, or an existing transaction", () => {
  setup("project", true);
  const before = snapshot();
  const result = localBrief(args());
  expect(JSON.stringify(result)).not.toContain("复核退款");
  expect(snapshot()).toEqual(before);
  const db = openDb(":memory:");
  try {
    const repos = new Repositories(db);
    repos.upsertProject("memory", root, "notes", "workflow.md");
    expect(JSON.stringify(localBrief(args(), repos))).toContain("memory");
  } finally { db.close(); }
});

it("marks missing, unsafe and partial rules without substituting old snapshots", () => {
  const base = setup();
  const spec = join(base, "workflow.md");
  rmSync(spec);
  expect(JSON.stringify(localBrief(args()))).toContain("缺失");
  writeFileSync(join(sandbox, "outside.md"), "do-not-read");
  symlinkSync(join(sandbox, "outside.md"), spec);
  const out = JSON.stringify(localBrief(args()));
  expect(out).not.toMatch(/过时|do-not-read/);
  expect(out).toContain("无法读取");
  rmSync(spec);
  writeFileSync(spec, "一般条款\n".repeat(100) + "特定事项必须留凭据");
  const partial = localBrief({ ...args(), query: "特定事项", budget: 1024 });
  expect(Buffer.byteLength(JSON.stringify(partial))).toBeLessThanOrEqual(1024);
  expect(JSON.stringify(partial)).toContain("特定事项");
  expect(partial).toMatchObject({ truncated: true, incompleteRules: true });
});

it("rejects invalid or implicit scans before trying to open a database", () => {
  for (const bad of [{ feature_key: "../x" }, { feature_key: "规范升级" }, { query: " " }, { root: "" },
    { budget: 1023 }, { budget: 32769 }, { budget: 1.2 }, { send: true }, { repos: [] }, { full: true },
    { symbol: "load" }, { indexed: true }, { repos: ["app=" + root], indexed: "true" }]) {
    expect(() => localBrief({ ...args(), ...bad })).toThrow(/功能/);
  }
  expect(() => localBrief(args())).toThrow(/数据库不存在/);
  expect(existsSync(home)).toBe(false);
});

it("honors explicit graph symbols and reports misses and truncation", () => {
  const repos = ["app=" + root];
  writeFileSync(join(root, "view.ts"), Array.from({ length: 30 }, (_, n) => `export function load${n}() {}`).join("\n"));
  const miss = briefGraph({ repos, symbol: "absent" }, ["load"]);
  expect(miss.items[0]).toMatchObject({ kind: "warning", text: expect.stringContaining("未匹配") });
  const page = briefGraph({ repos, full: true }, ["load"]);
  expect(page.truncated).toBe(true);
  expect(page.items.some(i => i.kind === "warning" && i.text.includes("截断"))).toBe(true);
  expect(page.items.some(i => i.source === "app/view.ts:1")).toBe(true);
  expect(existsSync(home)).toBe(false);
});

it("uses the latest progress and a newer archive-only session; missing feature files require follow-up", () => {
  const folder = join(setup(), "notes/features/order");
  writeFileSync(join(folder, "当前进度.md"), "验收旧进度\n".repeat(40) + "本次刚联调通过");
  writeFileSync(join(folder, "会话记录.md"), "## S-1：过期记录\n## S-3：档案新增\n补了回归案例");
  const result = localBrief(args());
  expect(result.items.find(i => i.kind === "progress")?.text).toContain("本次刚联调通过");
  expect(result.items.find(i => i.kind === "session")?.text).toContain("补了回归案例");
  rmSync(folder, { recursive: true });
  expect(localBrief(args()).incompleteRules).toBe(true);
});

it("CLI and stdio task_context return the same local snapshot with read-only graph evidence", () => {
  setup();
  const before = snapshot();
  const options = { ...args(), repos: ["app=" + root], symbol: "refundOrder", budget: 4096, indexed: true };
  const expected = localBrief(options);
  const cli = execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "brief", "--root", root,
    "--key", options.feature_key, "--repos", ...options.repos, "--symbol", options.symbol,
    "--budget", String(options.budget), "--indexed"], { encoding: "utf8" });
  expect(JSON.parse(cli)).toEqual(expected);
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "task_context", arguments: options } }) + "\n";
  const reply = execFileSync(process.execPath, ["--import", "tsx", "src/index.ts"], { encoding: "utf8", input });
  const result = JSON.parse(reply).result;
  expect(result.structuredContent).toEqual(expected);
  expect(JSON.parse(result.content[0].text)).toEqual(expected);
  expect(snapshot()).toEqual(before);
}, 20000);

it("flags stale archive settings without moving archives or reading the unregistered spec", () => {
  setup();
  writeFileSync(join(root, ".twig.json"), JSON.stringify({ archiveLocation: "twig", specFile: "other.md" }));
  writeFileSync(join(root, "other.md"), "outside-registration");
  const before = snapshot();
  const result = localBrief(args());
  expect(result.incompleteRules).toBe(true);
  expect(JSON.stringify(result)).toContain("按登记位置读取");
  expect(JSON.stringify(result)).not.toContain("outside-registration");
  expect(snapshot()).toEqual(before);
});

it("only accepts the feature directory column of the development index", () => {
  const base = setup();
  writeFileSync(join(base, "notes/开发索引.md"), "| existing | features/existing/ | 已完成 | 关联 features/other/ |\n");
  expect(() => localBrief({ ...args(), feature_key: "other" })).toThrow(/未登记/);
});

it("prefers current session text over a stale row and ignores examples in Markdown fences", () => {
  const folder = join(setup(), "notes/features/order");
  writeFileSync(join(folder, "会话记录.md"), "  ## S-2：修订会话\n改用批量退款\n~~~md\n## S-999：示例会话\n~~~");
  writeFileSync(join(folder, "验收清单.md"), "~~~md\n- [ ] 示例项\n~~~\n- [ ] 复核批次");
  const result = localBrief(args());
  expect(result.items.find(i => i.kind === "session")).toMatchObject({
    key: "S-2", text: expect.stringContaining("批量退款"), source: expect.stringContaining("会话记录.md:1"),
  });
  expect(result.items.find(i => i.kind === "checklist")?.source).toContain("验收清单.md:4");
  expect(JSON.stringify(result)).not.toMatch(/示例会话|最新普通会话|示例项/);
});

it("warns about a linked feature directory without traversing it or disclosing its path", () => {
  const folder = join(setup(), "notes/features");
  rmSync(folder, { recursive: true });
  symlinkSync(sandbox, folder);
  const result = localBrief(args());
  expect(result.incompleteRules).toBe(true);
  expect(JSON.stringify(result)).not.toContain(sandbox);
});

it("does not expose the inner lines of a credential block in an otherwise readable note", () => {
  const folder = join(setup(), "notes/features/order");
  writeFileSync(join(folder, "当前进度.md"), "核对汇率\n-----BEGIN PRIVATE KEY-----\nnever-display-this\n-----END PRIVATE KEY-----\n结算通过");
  const out = JSON.stringify(localBrief(args()));
  expect(out).toContain("结算通过");
  expect(out).not.toContain("never-display-this");
});

it("checks raw query and symbol before trimming, while allowing valid non-BMP text", () => {
  setup();
  const repos = ["app=" + root];
  for (const value of ["\nquery", "query\r", "\u007fquery", "\u0085query", "\u009fquery", "\u2028query",
    "query\u2029", "\ud801", "\udc80", " " + "字".repeat(256), " ".repeat(10)]) {
    expect(() => localBrief({ ...args(), query: value })).toThrow(/功能/);
    expect(() => localBrief({ ...args(), repos, symbol: value })).toThrow(/功能/);
  }
  expect(localBrief({ ...args(), query: "🌿".repeat(128) }).task).toBe("order");
});

it("retains status and blocking dependencies even if the title is unsuitable for an excerpt", () => {
  setup();
  const db = openDb();
  try {
    const repos = new Repositories(db);
    const p = repos.getProjectByRoot(root)!;
    repos.upsertFeature(p.id, "order", { title: "password: invalid\n" + "验收必须复核\n".repeat(10) });
    const feature = localBrief(args(), repos).items.find(i => i.kind === "feature");
    expect(feature?.text).toContain("排队中");
    expect(feature?.text).toContain("inventory");
    expect(feature?.text).not.toContain("invalid");
  } finally { db.close(); }
});

it("skips long encoded runs without dropping a relevant long line", () => {
  const folder = join(setup(), "notes/features/order");
  writeFileSync(join(folder, "当前进度.md"), "+".repeat(16000) + "\n" + "已完成。".repeat(500) + "复核账单");
  const brief = localBrief({ ...args(), query: "复核账单", budget: 4096 });
  const progress = brief.items.find(i => i.kind === "progress");
  expect(progress?.text).toContain("复核账单");
  expect(progress?.excerpt).toBe(true);
});

it("skips both sides of an unresolved short spec even at maximum budget", () => {
  const base = setup();
  writeFileSync(join(base, "workflow.md"), "<<<<<<< disk\n必须开放\n=======\n禁止开放\n>>>>>>> template");
  const result = localBrief({ ...args(), budget: 32768 });
  expect(result).toMatchObject({ incompleteRules: true, truncated: true });
  expect(JSON.stringify(result)).toContain("未裁决冲突");
  expect(JSON.stringify(result)).not.toMatch(/必须开放|禁止开放/);
});

it("uses the legacy index title and status and excludes fenced and commented examples from citations", () => {
  const base = setup();
  const folder = join(base, "notes/features/legacy");
  mkdirSync(folder);
  writeFileSync(join(base, "notes/开发索引.md"), [
    "<!--", "| legacy（作废） | features/legacy/ | 阻塞 |", "-->",
    "~~~", "| legacy（示例） | features/legacy/ | 阻塞 |", "~~~",
    "| legacy（核对） | `features/legacy/` | 已完成 | 无 |",
  ].join("\n"));
  writeFileSync(join(folder, "会话记录.md"), "\n## S-1：复核\n已验收<!-- 作废 -->\n<!--\n## S-99：作废\n-->");
  writeFileSync(join(folder, "验收清单.md"), "<!--\n- [ ] 作废\n-->\n- [ ] 复核");
  const result = localBrief({ ...args(), feature_key: "legacy" });
  expect(result.items.find(i => i.kind === "feature")).toMatchObject({ text: "已完成\n核对", source: "notes/开发索引.md:7" });
  expect(result.items.find(i => i.kind === "session")).toMatchObject({ key: "S-1", text: expect.stringContaining("已验收"),
    source: expect.stringContaining("会话记录.md:2") });
  expect(result.items.find(i => i.kind === "checklist")?.source).toContain("验收清单.md:4");
  expect(JSON.stringify(result)).not.toMatch(/作废|示例/);
});
