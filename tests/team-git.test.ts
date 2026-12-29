import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gitPosition, gitSummary, pendingCommits } from "../src/services/teamGit.js";
import { endpoint } from "../src/services/teamGitClient.js";
import { registerTeamGit } from "../src/teamGitCli.js";
import { TeamService } from "../src/services/teamService.js";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { execFileSync } from "node:child_process";

function repository(dir: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-qb", "main", "--template=");
  git("remote", "add", "origin", "git@codeup.aliyun.com:private-org/hidden.git");
  const advance = (name: string) => {
    // 仅构造隔离测试库的 Git 对象，绝不触碰待测项目的索引。
    const input = (args: string[], body: string) => execFileSync("git", ["-C", dir, ...args], {
      input: body, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "private-user", GIT_AUTHOR_EMAIL: "private@localhost",
        GIT_COMMITTER_NAME: "private-user", GIT_COMMITTER_EMAIL: "private@localhost" },
    }).trim();
    const blob = input(["hash-object", "-w", "--stdin"], "private-content");
    const tree = input(["mktree"], "100644 blob " + blob + "\t" + name + "\n");
    const parent = git("branch", "--list", "main") ? ["-p", "HEAD"] : [];
    const id = input(["commit-tree", tree, ...parent], "private-message");
    git("update-ref", "HEAD", id);
    return id;
  };
  return { git, advance, head: advance("private-filename") };
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "twig-git-")); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("只返回公开字段，安全识别 Codeup/GitHub，忽略凭证 URL、外部差异程序及危险参数", () => {
  const { git, head, advance } = repository(dir);
  const first = gitPosition(dir);
  expect(gitSummary(dir)).toEqual({ provider: "codeup", commit: head, added: 1, modified: 0, deleted: 0 });
  git("remote", "set-url", "origin", "https://github.com/private-org/hidden");
  git("config", "diff.external", "touch unsafe");
  git("config", "core.fsmonitor", "touch unsafe");
  const second = advance("new-file");
  expect(gitSummary(dir)).toEqual({ provider: "github", commit: second, added: 1, modified: 0, deleted: 1 });
  expect(() => gitSummary(dir, "--help")).toThrow();
  expect(() => gitSummary(dir, head, "app", ["app/src"])).toThrow(/范围/);
  expect(gitSummary(dir, head, "app", ["app/private-filename"])).toMatchObject({ repository: "app" });
  expect(existsSync(join(dir, "unsafe"))).toBe(false);
  expect(pendingCommits(dir, first, gitPosition(dir))).toEqual([second]);
  expect(() => pendingCommits(dir, gitPosition(dir), first)).toThrow(/历史/);
  git("remote", "set-url", "origin", "https://github.com@attacker.invalid/private");
  expect(gitSummary(dir).provider).toBe("git");
  for (const url of ["http://team.example/mcp", "https://user:secret@team.example", "https://safe/mcp?x=y"]) {
    expect(() => endpoint(url)).toThrow();
  }
});

it("CLI 经 HTTP MCP 显式关联一次，保留人工进度，双写归档，拒绝错误租约和撤权", async () => {
  const { head, advance } = repository(dir);
  const data = join(dir, "server");
  const service = new TeamService(data);
  const server = await startTeamServer(service, { port: 0 });
  try {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const invoke = (...args: string[]) => {
      const team = new Command().exitOverride().configureOutput({ writeErr() {} });
      registerTeamGit(team);
      return team.parseAsync(["git", "--repo", dir, ...args], { from: "user" });
    };
    await invoke();
    expect(log.mock.calls[0][0]).toContain(head);
    service.addProject("demo", "test");
    const token = service.addMember("a");
    service.grant("demo", "a", "editor");
    const task = { project: "demo", key: "job" };
    service.taskWrite(token, { ...task, action: "create", title: "test", expectedRevision: 0 });
    const { lease } = service.taskWrite(token, { ...task, action: "claim", session: "s", expectedRevision: 1 });
    service.taskWrite(token, { ...task, action: "progress", progress: "manual", lease, expectedRevision: 2 });
    vi.stubEnv("TWIG_TEAM_TOKEN", token);
    vi.stubEnv("TWIG_TEAM_LEASE", lease);
    vi.stubEnv("TWIG_TEAM_URL", "http://127.0.0.1:" + server.port + "/mcp");
    const sync = () => invoke("--sync", "--project", task.project, "--task", task.key);
    await sync();
    await sync();
    const result = service.taskList(token, task).items[0];
    expect(result.revision).toBe(4);
    expect(result.progress).toMatch(/^manual\n\[twig\/git\]/);
    expect(result.progress).toContain(head);
    const path = join(data, "tasks");
    const files = readdirSync(path).map(file => readFileSync(join(path, file), "utf8"));
    expect(files).toHaveLength(4);
    expect(files.some(file => JSON.parse(file).progress === result.progress)).toBe(true);
    const output = JSON.stringify([files, log.mock.calls]);
    for (const value of [token, lease!, "private", "hidden", dir]) expect(output).not.toContain(value);
    advance("next");
    const sub = join(dir, "uninitialized");
    mkdirSync(sub);
    expect(() => gitPosition(sub)).toThrow(/仓库根/);
    const args = ["--sync", "--project", task.project, "--task", task.key];
    await expect(invoke(...args, "--repo", sub)).rejects.toThrow(/仓库根/);
    await expect(invoke(...args, head)).rejects.toThrow(/too many arguments/);
    expect(service.taskList(token, task).items[0]).toEqual(result);
    expect(readdirSync(path)).toHaveLength(files.length);
    vi.stubEnv("TWIG_TEAM_LEASE", "x".repeat(43));
    await expect(sync()).rejects.toThrow(/租约/);
    service.revoke("a");
    await expect(sync()).rejects.toThrow(/授权/);
  } finally {
    await server.close();
    service.close();
  }
}, 15000);

it("watch 逐个关联同分支新提交，经租约续期和中断重试后不重复写，切换分支停止", async () => {
  const { watchTeam } = await import("../src/services/teamWatch.js");
  const { head, advance, git } = repository(dir);
  const data = join(dir, "server");
  const service = new TeamService(data);
  const server = await startTeamServer(service, { port: 0 });
  try {
    const project = "demo", key = "job";
    service.addProject(project, "test");
    const token = service.addMember("a");
    service.grant(project, "a", "editor");
    service.taskWrite(token, { project, key, action: "create", title: "test", expectedRevision: 0 });
    const { lease } = service.taskWrite(token, { project, key, action: "claim", expectedRevision: 1,
      ttlSeconds: 30, session: "s", scope: ["app/private-filename", "app/next", "app/last"] });
    vi.stubEnv("TWIG_TEAM_TOKEN", token);
    vi.stubEnv("TWIG_TEAM_LEASE", lease);
    vi.stubEnv("TWIG_HOME", join(dir, "client"));
    const output: object[] = [];
    let fail = false, switchBranch = false;
    const watch = () => watchTeam({ url: "http://127.0.0.1:" + server.port, project, agent: "desktop",
      feature: key, once: true, renew: true, syncGit: true, repo: dir, repoId: "app" }, async msg => {
      if (fail && "type" in msg && msg.type === "git-linked") throw new Error("中断");
      if (switchBranch && "type" in msg && msg.type === "git-linked") {
        git("symbolic-ref", "HEAD", "refs/heads/other");
      }
      output.push(msg);
    }, new AbortController().signal);
    await watch();
    expect(output).toContainEqual({ type: "git-baseline", commit: head });
    const second = advance("next"), last = advance("last");
    const stale = service.taskList(token, { project, key }).items[0];
    const folder = join(dir, "client", "team-watch");
    const saved = () => JSON.parse(readFileSync(join(folder, readdirSync(folder)[0]), "utf8")).git.commit;
    const taskWrite = vi.spyOn(service, "taskWrite");
    for (const response of [stale, { ...stale, revision: stale.revision + 1, progress: "unrelated" }]) {
      taskWrite.mockReturnValueOnce(response);
      await expect(watch()).rejects.toThrow(/回执/);
      expect(saved()).toBe(head);
      expect(output).not.toContainEqual(expect.objectContaining({ type: "git-linked" }));
    }
    taskWrite.mockRestore();
    fail = true;
    await expect(watch()).rejects.toThrow("中断");
    fail = false;
    git("branch", "other");
    switchBranch = true;
    await expect(watch()).rejects.toThrow(/切换/);
    expect(service.taskList(token, { project, key }).items[0].revision).toBe(4);
    switchBranch = false;
    git("symbolic-ref", "HEAD", "refs/heads/main");
    await watch();
    await watch();
    const final = service.taskList(token, { project, key }).items[0];
    expect(final.revision).toBe(5);
    expect(final.progress).toContain(second);
    expect(final.progress).toContain(last);
    expect(final.progress).not.toContain(head);
    git("symbolic-ref", "HEAD", "refs/heads/other");
    await expect(watch()).rejects.toThrow(/切换/);
    const path = join(data, "tasks");
    const events = readdirSync(path).map(file => JSON.parse(readFileSync(join(path, file), "utf8")))
      .sort((a, b) => a.cursor - b.cursor);
    expect(events).toEqual(service.taskEvents(token, { project }).items);
    expect(events.map(e => e.action)).toEqual(["create", "claim", "renew", "progress", "progress"]);
    service.taskWrite(token, { project, key, action: "renew", expectedRevision: 5, lease, ttlSeconds: 30 });
    await expect(watch()).rejects.toThrow(/切换/);
    expect(service.taskList(token, { project, key }).items[0].revision).toBe(6);
    expect(readdirSync(path)).toHaveLength(6);
    const state = join(dir, "client", "team-watch");
    const local = readFileSync(join(state, readdirSync(state)[0]), "utf8");
    for (const secret of [token, lease!, dir, "private-content", "private-message"]) {
      expect(JSON.stringify(output) + local).not.toContain(secret);
    }
  } finally {
    await server.close();
    service.close();
  }
}, 15000);

it("非本地分支的符号引用不能建立同步基线", () => {
  const { git, head } = repository(dir);
  git("update-ref", "refs/tags/release", head);
  git("symbolic-ref", "HEAD", "refs/tags/release");
  expect(() => gitPosition(dir)).toThrow(/本地分支/);
});
