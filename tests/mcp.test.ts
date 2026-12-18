import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { createMcpServer } from "../src/mcp/server.js";

let root: string;
let repos: Repositories;
let client: Client;

beforeEach(async () => {
  // macOS tmpdir 带 /var → /private/var 符号链接，resolver 内部 realpath，这里登记时先 realpath 对齐
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-mcp-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("demo", root, "doc/development", "doc/development/spec.md");
  mkdirSync(join(root, "doc/development"), { recursive: true });
  writeFileSync(join(root, "doc/development/spec.md"), "# old\n"); // 与库内旧版本一致（已物化，无本地修改）

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(repos);
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  rmSync(root, { recursive: true, force: true });
});

function project() {
  return repos.getProjectByRoot(root)!;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0].text;
  return JSON.parse(text) as Record<string, unknown>;
}

describe("MCP upgrade_spec（规范升级助手）", () => {
  it("单项目升级：版本递增 + 决策记录；重复调用幂等返回已是最新", async () => {
    repos.saveSpec(project().id, "1.0.0", "# old\n"); // 模拟旧版本项目
    const r = (await callTool("upgrade_spec", { root })) as { upgraded: boolean; fromVersion: string; version: string };
    expect(r.upgraded).toBe(true);
    expect(r.fromVersion).toBe("1.0.0");
    expect(r.version).toBe("1.0.1");
    expect(repos.latestSpec(project().id)!.version).toBe("1.0.1");

    const again = (await callTool("upgrade_spec", { root })) as { upgraded: boolean; status: string };
    expect(again.upgraded).toBe(false);
    expect(again.status).toBe("已是最新");
    expect(repos.listSpecVersions(project().id)).toHaveLength(2);
  });

  it("all=true 批量：跨项目执行且不依赖 root", async () => {
    repos.saveSpec(project().id, "1.0.0", "# old\n");
    const r = (await callTool("upgrade_spec", { all: true })) as {
      results: { name: string; ok: boolean; result?: { upgraded: boolean } }[];
    };
    expect(r.results).toHaveLength(1);
    expect(r.results[0].name).toBe("demo");
    expect(r.results[0].ok).toBe(true);
    expect(r.results[0].result!.upgraded).toBe(true);
  });

  it("tools 列表包含 upgrade_spec", async () => {
    const tools = await client.listTools();
    expect(tools.tools.some((t) => t.name === "upgrade_spec")).toBe(true);
  });

  it("M4 演进：本地有修改时三方合并保留增量，force=true 覆盖并在决策记录留痕", async () => {
    repos.saveSpec(project().id, "1.0.0", "# old\n");
    const specPath = join(root, "doc/development/spec.md");
    writeFileSync(specPath, "# old\n\n本地增补\n");

    // 无 force：三方合并——本地增补保留、模板内容落入
    const merged = (await callTool("upgrade_spec", { root })) as { upgraded: boolean; conflictCount: number };
    expect(merged.upgraded).toBe(true);
    expect(merged.conflictCount).toBe(0);
    expect(readFileSync(specPath, "utf8")).toContain("本地增补");
    expect(readFileSync(specPath, "utf8")).toContain("通用开发工作流规范");

    // 本地再修改后 force=true：放弃合并覆盖，并在决策记录正文留痕
    writeFileSync(specPath, `${readFileSync(specPath, "utf8")}\n本地二次增补\n`);
    const forced = (await callTool("upgrade_spec", { root, force: true })) as { upgraded: boolean; localEditsOverridden: boolean };
    expect(forced.upgraded).toBe(true);
    expect(forced.localEditsOverridden).toBe(true);
    expect(readFileSync(specPath, "utf8")).not.toContain("本地二次增补");
    expect(repos.listDecisions(project().id, "规范升级").at(-1)!.body).toContain("--force 覆盖了对规范文件的本地修改");
  });

  it("L2：to_version 降级被拒（报错信息透传）", async () => {
    repos.saveSpec(project().id, "1.0.0", "# old\n");
    const r = await client.callTool({ name: "upgrade_spec", arguments: { root, to_version: "0.0.1" } });
    const text = (r.content as { type: string; text: string }[])[0].text;
    expect(r.isError).toBe(true);
    expect(text).toContain("必须大于当前版本");
  });
});

describe("MCP release_lock（中-1 回归：force 布尔/字符串/缺省三态）", () => {
  it("持有者普通释放：force 缺省，released=true forced=false，锁已清除", async () => {
    repos.acquireLock(project().id, "feat-a", "S-1");
    const r = await callTool("release_lock", { root, feature_key: "feat-a", session_id: "S-1" });
    expect(r).toEqual({ released: true, forced: false });
    expect(repos.getLock(project().id, "feat-a")).toBeUndefined();
  });

  it("force 传 JSON 布尔 true（合规客户端路径）：非持有者也强制释放", async () => {
    repos.acquireLock(project().id, "feat-a", "S-1");
    const r = await callTool("release_lock", { root, feature_key: "feat-a", session_id: "S-2", force: true });
    expect(r).toEqual({ released: true, forced: true });
    expect(repos.getLock(project().id, "feat-a")).toBeUndefined();
  });

  it("force 传字符串 \"true\"：宽容兼容，同样强制释放", async () => {
    repos.acquireLock(project().id, "feat-a", "S-1");
    const r = await callTool("release_lock", { root, feature_key: "feat-a", session_id: "S-2", force: "true" });
    expect(r).toEqual({ released: true, forced: true });
    expect(repos.getLock(project().id, "feat-a")).toBeUndefined();
  });

  it("非持有者且 force=false：released=false，锁保留给原持有者", async () => {
    repos.acquireLock(project().id, "feat-a", "S-1");
    const r = await callTool("release_lock", { root, feature_key: "feat-a", session_id: "S-2", force: false });
    expect(r).toEqual({ released: false, forced: false });
    expect(repos.getLock(project().id, "feat-a")!.sessionId).toBe("S-1");
  });
});

describe("MCP update_checklist / run_quality", () => {
  it("update_checklist：勾选穿透写文件并刷新基线", async () => {
    const r = (await callTool("update_checklist", {
      root,
      feature_key: "feat-list",
      check: ["1"],
      append: ["MCP 追加项"],
    })) as { updated: number; appended: number; items: { text: string; checked: boolean }[] };
    expect(r.updated).toBe(1);
    expect(r.appended).toBe(1);
    expect(r.items[0].checked).toBe(true);
    expect(r.items.at(-1)?.text).toBe("MCP 追加项");
  });

  it("update_checklist：模糊匹配歧义报错（isError）", async () => {
    await callTool("update_checklist", { root, feature_key: "feat-list", append: ["含测试的条目甲", "含测试的条目乙"] });
    const res = await client.callTool({ name: "update_checklist", arguments: { root, feature_key: "feat-list", check: ["含测试"] } });
    expect(res.isError).toBe(true);
    const text = (res.content as { type: string; text: string }[])[0].text;
    expect(text).toContain("匹配到多个验收项");
  });

  it("run_quality：未配置 qualityCommands 返回 configured=false 不报错", async () => {
    const r = (await callTool("run_quality", { root })) as { configured: boolean; ok: boolean; results: unknown[] };
    expect(r.configured).toBe(false);
    expect(r.ok).toBe(true);
    expect(r.results).toEqual([]);
  });

  it("run_quality：执行成功入库，check_handoff 质量项通过", async () => {
    writeFileSync(join(root, ".twig.json"), JSON.stringify({
      name: "demo",
      archiveRoot: "doc/development",
      specFile: "doc/development/spec.md",
      qualityCommands: { test: "node -e \"\"" },
    }));
    const r = (await callTool("run_quality", { root })) as { configured: boolean; ok: boolean };
    expect(r).toMatchObject({ configured: true, ok: true });
    const report = (await callTool("check_handoff", { root })) as { issues: { check: string }[] };
    expect(report.issues.filter((i) => i.check === "quality")).toHaveLength(0);
    expect(report).toMatchObject({ evidence: { state: "current" } });
    writeFileSync(join(root, "new.js"), "new");
    expect(await callTool("check_handoff", { root })).toMatchObject({ evidence: { state: "stale" } });
  });
});

it("upgrade_spec dry_run 单项目和批量均不播种、不写入，计划过期保护本地修改", async () => {
  const path = join(root, "doc/development/spec.md");
  const dry = await callTool("upgrade_spec", { root, dry_run: true });
  expect(dry).toMatchObject({ dryRun: true, wouldSeed: true, upgraded: false });
  expect(repos.latestSpec(project().id)).toBeUndefined();
  repos.saveSpec(project().id, "1.0.0", "# old\n");
  const args = { all: true, force: true, to_version: "2.0.0" };
  const batch = await callTool("upgrade_spec", { ...args, dry_run: true });
  expect(batch).toMatchObject({ summary: { changes: 1 }, results: [{ result: { version: "2.0.0", wouldUpgrade: true } }] });
  expect(repos.listSpecVersions(project().id)).toHaveLength(1);
  expect(readFileSync(path, "utf8")).toBe("# old\n");
  writeFileSync(path, "late edit");
  const applied = await callTool("upgrade_spec", { ...args, plan: batch.plan });
  expect(applied).toMatchObject({ summary: { changes: 0, skipped: 1 } });
  expect(readFileSync(path, "utf8")).toBe("late edit");
  expect(repos.listSpecVersions(project().id)).toHaveLength(1);
});
