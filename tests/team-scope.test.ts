import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";

let dir: string, service: TeamService, a: string, b: string;
const project = "team";
const scope = ["app/src"];
const task = { project, key: "ui" };
const create = { ...task, title: "界面", action: "create", expectedRevision: 0 } as const;
const claim = { ...task, action: "claim", session: "machine", expectedRevision: 1, scope } as const;
const check = { project, key: "test", scope: ["app/SRC/view.ts"] };
const other = { ...claim, ...check };
const error = (code: string) => expect.objectContaining({ name: "TeamError", code });

function archives() {
  return readdirSync(join(dir, "tasks")).map(name =>
    JSON.parse(readFileSync(join(dir, "tasks", name), "utf8"))).sort((x, y) => x.cursor - y.cursor);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-scopes-")));
  vi.stubEnv("TWIG_HOME", join(dir, "local"));
  service = new TeamService(dir);
  service.addProject(project, "示例");
  a = service.addMember("a");
  b = service.addMember("b");
  service.grant(project, "a", "editor");
  service.grant(project, "b", "editor");
  service.taskWrite(a, create);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  service.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("四成员在独立进程中同时预检并竞争四个不同任务的同一范围，仅一个成功", async () => {
  const tokens = [a, b, service.addMember("c"), service.addMember("d")];
  for (const member of ["c", "d"]) service.grant(project, member, "editor");
  const children = tokens.map((token, index) => {
    const key = "task-" + index;
    service.taskWrite(a, { ...create, key });
    // 预检完成后阻塞至四个进程都准备就绪，确保四方都拿到可领取快照。
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { TeamService } from "./src/services/teamService.ts";
      const service = new TeamService(process.env.TEST_DIR);
      const { token, key, project, scope } = JSON.parse(process.env.TEST_DATA);
      try {
        const check = service.taskCheck(token, { project, key, scope });
        process.stdout.write(String(check.canClaim));
        for await (const chunk of process.stdin) break;
        const result = service.taskWrite(token, { project, key, scope, session: key,
          action: "claim", expectedRevision: check.revision });
        process.stdout.write(result.state);
      } catch (error) {
        process.stdout.write(error.code);
      } finally { service.close(); }
    `], { env: { ...process.env, TEST_DIR: dir, TEST_DATA: JSON.stringify({ token, key, project, scope }) },
      stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(child, "exit");
    const ready = Promise.race([once(child.stdout, "data"), exit]).then(([data]) => String(data));
    return { child, exit, ready };
  });
  try {
    expect(await Promise.all(children.map(c => c.ready))).toEqual(Array(4).fill("true"));
    const results = await Promise.all(children.map(async ({ child, exit }) => {
      const result = once(child.stdout, "data");
      child.stdin.end("go");
      const [data] = await Promise.race([result, exit]);
      expect((await exit)[0]).toBe(0);
      return String(data);
    }));
    expect(results.sort()).toEqual(["active", "conflict", "conflict", "conflict"]);
    expect(service.taskList(a, { project }).items.filter(t => t.scope)).toHaveLength(1);
    expect(archives()).toHaveLength(6);
    expect(archives()).toEqual(service.taskEvents(a, { project }).items);
  } finally {
    for (const { child } of children) if (child.exitCode === null) child.kill();
  }
}, 30_000);

it("MCP 预警列出冲突和依赖，完成后原子释放，读者不可认领", async () => {
  service.taskWrite(a, { ...create, key: check.key, dependsOn: [task.key] });
  const { lease, expiresAt } = service.taskWrite(a, claim);
  const server = await startTeamServer(service, { port: 0 });
  const client = new Client({ name: "scope-test", version: "1" });
  const call = async (name: string, args: Record<string, unknown>, isError = false) => {
    const response = await client.callTool({ name, arguments: args });
    expect(!!response.isError).toBe(isError);
    return JSON.parse((response.content as { text: string }[])[0].text);
  };
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`),
      { requestInit: { headers: { Authorization: "Bearer " + b } } }));
    const preview = await call("team_task_check", check);
    expect(preview).toMatchObject({ canClaim: false, revision: 1, state: "blocked", blockedBy: [task.key],
      hasMoreConflicts: false, scope: check.scope });
    expect(preview.conflicts).toEqual([{ key: task.key, owner: "a", expiresAt, path: scope[0] }]);
    expect(await call("team_task_write", other, true)).toMatchObject({ code: "conflict" });
    expect(await call("team_task_check", { ...check, project: "unknown" }, true)).toMatchObject({ code: "forbidden" });
    expect(archives()).toHaveLength(3);
    service.taskWrite(a, { ...task, expectedRevision: 2, action: "complete", lease });
    service.grant(project, "b", "reader");
    expect(await call("team_task_check", check)).toMatchObject({ canClaim: false, conflicts: [], blockedBy: [] });
    service.grant(project, "b", "editor");
    expect(await call("team_task_check", check)).toMatchObject({ canClaim: true, revision: 1 });
    expect(await call("team_task_write", other)).toMatchObject({ scope: check.scope, owner: "b" });
    expect(archives()).toEqual(service.taskEvents(a, { project }).items);
  } finally {
    await client.close();
    await server.close();
  }
});

it("跨重启续租和进度保留范围，交接和释放后重新检查，预检不占锁", () => {
  service.taskWrite(b, { ...create, key: check.key });
  expect(service.taskCheck(b, check).canClaim).toBe(true);
  const { lease } = service.taskWrite(a, claim);
  service.close();
  service = new TeamService(dir);
  const renew = { ...task, action: "renew", lease, expectedRevision: 2 } as const;
  expect(() => service.taskWrite(a, { ...renew, scope: check.scope })).toThrow(error("invalid"));
  expect(service.taskWrite(a, renew).scope).toEqual(scope);
  const progress = { ...renew, action: "progress", progress: "就绪", expectedRevision: 3 } as const;
  expect(service.taskWrite(a, progress).scope).toEqual(scope);
  expect(service.start(a, { project }).myTasks.items[0].scope).toEqual(scope);
  expect(() => service.taskWrite(b, other)).toThrow(error("conflict"));
  const handoff = service.taskWrite(a, { ...progress, action: "handoff", expectedRevision: 4, to: "b" });
  expect(handoff).not.toHaveProperty("scope");
  expect(service.taskCheck(a, { ...task, scope }).canClaim).toBe(false);
  expect(service.taskCheck(b, { ...task, scope }).canClaim).toBe(true);
  const active = service.taskWrite(a, other);
  const reclaim = { ...claim, expectedRevision: handoff.revision };
  expect(() => service.taskWrite(b, reclaim)).toThrow(error("conflict"));
  service.taskWrite(a, { project, key: check.key, action: "release", expectedRevision: 2, lease: active.lease });
  expect(service.taskWrite(b, reclaim).scope).toEqual(scope);
  expect(archives()).toEqual(service.taskEvents(a, { project }).items);
  expect(JSON.stringify(service.changes(a, { project }))).not.toContain(scope[0]);
});

it.each(["expire", "revoke", "ungrant", "reader"])("%s 后范围失效，历史事件保留", change => {
  vi.useFakeTimers({ toFake: ["Date"] });
  service.taskWrite(b, { ...create, key: check.key });
  const { expiresAt } = service.taskWrite(a, { ...claim, ttlSeconds: 30 });
  vi.setSystemTime(Date.parse(expiresAt!) - 1);
  expect(service.taskCheck(b, check).canClaim).toBe(false);
  if (change === "expire") vi.setSystemTime(Date.parse(expiresAt!));
  if (change === "revoke") service.revoke("a");
  if (change === "ungrant") service.ungrant(project, "a");
  if (change === "reader") service.grant(project, "a", "reader");
  expect(service.taskList(b, task).items[0]).not.toHaveProperty("scope");
  expect(service.taskCheck(b, check).canClaim).toBe(true);
  expect(service.taskWrite(b, other).scope).toEqual(check.scope);
  expect(archives()[2].scope).toEqual(scope);
  expect(archives()).toEqual(service.taskEvents(b, { project }).items);
});

it("拒绝越界、路径歧义、重复声明和错误动作，支持旧版无范围领取", () => {
  const invalid = ["", ".", "app", "/app/a", "app/", "app//a", "app/./a", "app/a/../b", "app/a.",
    "app/a ", "app/ a", "app/a/b/", "APP/src", "app/src\\view", "app/%2e%2e", "app/C:/file",
    "app/\u0000", "app/\u001f", "app/\ud800", "app/\u202e", "app/*", "app/" + "a".repeat(509)];
  for (const scope of [[], ...invalid.map(p => [p]), Array.from({ length: 33 }, (_, i) => "app/" + i),
    ["app/src", "app/SRC"], ["app/café", "app/cafe\u0301"]]) {
    expect(() => service.taskWrite(a, { ...claim, scope })).toThrow(error("invalid"));
    expect(() => service.taskCheck(a, { ...task, scope })).toThrow(error("invalid"));
  }
  expect(() => service.taskWrite(a, { ...create, key: "new", scope })).toThrow(error("invalid"));
  expect(archives()).toHaveLength(1);
  expect(service.taskWrite(a, { ...claim, scope: undefined })).not.toHaveProperty("scope");
  expect(archives()).toEqual(service.taskEvents(a, { project }).items);
});

it("按分段双向匹配、忽略大小写与 Unicode 组合差异，仓库和项目互不干扰", () => {
  service.taskWrite(a, { ...create, key: check.key });
  const active = service.taskWrite(a, { ...claim, scope: ["app/src/cafe\u0301.ts", "docs/手册"] });
  expect(active.scope).toEqual(["app/src/café.ts", "docs/手册"]);
  for (const scope of [["app/src"], ["app/SRC/CAFÉ.ts"], ["app/other", "docs/手册/目录.md"]]) {
    expect(service.taskCheck(a, { ...check, scope }).canClaim).toBe(false);
    expect(() => service.taskWrite(a, { ...other, scope })).toThrow(error("conflict"));
  }
  service.addProject("elsewhere", "其他");
  service.grant("elsewhere", "a", "editor");
  service.taskWrite(a, { ...create, project: "elsewhere" });
  expect(service.taskWrite(a, { ...claim, project: "elsewhere" }).scope).toEqual(scope);
  expect(service.taskWrite(b, { ...other, scope: ["app/src2", "app/src/café.tsx", "other/src"] }).state).toBe("active");
  expect(archives().filter(t => t.project === project)).toEqual(service.taskEvents(a, { project }).items);
});

it("超过一批活跃范围仍能查到最后一项，预警有界，写入不漏检", () => {
  for (let i = 0; i < 65; i++) {
    const key = "n" + i;
    service.taskWrite(a, { ...create, key });
    service.taskWrite(a, { ...claim, key, scope: ["app/src/" + key] });
  }
  const last = ["app/src/n64/view.ts"];
  expect(service.taskCheck(b, { ...task, scope: last }).conflicts.map(c => c.key)).toEqual(["n64"]);
  expect(() => service.taskWrite(b, { ...claim, scope: last })).toThrow(error("conflict"));
  const broad = service.taskCheck(b, { ...task, scope });
  expect(broad.hasMoreConflicts).toBe(true);
  expect(broad.conflicts).toHaveLength(20);
  expect(archives().at(-1)).toEqual(service.taskEvents(b, { project, after: 130 }).items[0]);
});

it("文件发布失败时回滚占用，另一任务可立即领取", () => {
  service.taskWrite(a, { ...create, key: check.key });
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
    publish.call(this);
    throw new Error("write failed");
  });
  expect(() => service.taskWrite(a, claim)).toThrow(error("internal"));
  expect(service.taskCheck(b, check).canClaim).toBe(true);
  expect(service.taskWrite(b, other).state).toBe("active");
  expect(archives()).toHaveLength(3);
  expect(archives()).toEqual(service.taskEvents(a, { project }).items);
});

it("预检进行中的任务不与自己冲突，仍报告其他任务持有的范围", () => {
  service.taskWrite(a, claim);
  service.taskWrite(a, { ...create, key: check.key });
  service.taskWrite(b, { ...other, scope: ["app/test"] });
  expect(service.taskCheck(a, task)).toMatchObject({ conflicts: [], canClaim: false });
  expect(service.taskCheck(a, { ...task, scope: [...scope, "app/test"] }).conflicts.map(c => c.key)).toEqual([check.key]);
});
