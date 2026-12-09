import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "devguard-mcp-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("demo", root, "doc/development", "doc/development/spec.md");
  mkdirSync(join(root, "doc/development"), { recursive: true });
  writeFileSync(join(root, "doc/development/spec.md"), "# spec\n");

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
