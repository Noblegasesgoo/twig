import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { QualityService } from "../src/services/qualityService.js";
import { FeatureService } from "../src/services/featureService.js";
import { sha1 } from "../src/services/syncService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { isWriteOriginAllowed, startWebServer, type WebServerHandle } from "../src/web/server.js";

let root: string;
let realRoot: string;
let db: ReturnType<typeof openMemoryDb>;
let repos: Repositories;
let server: WebServerHandle;
let base: string;

const jsonHeaders = { "content-type": "application/json" };

function post(path: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: jsonHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function sqliteLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** git init + 空提交：startFeature 要读当前分支（HEAD），空仓库无 HEAD 会直接失败。 */
function gitInitWithCommit() {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["-C", root, "-c", "user.email=t@twig", "-c", "user.name=twig", "commit", "-q", "--allow-empty", "-m", "init"]);
}

function backdateLock(projectId: number, key: string, msAgo: number) {
  db.prepare("UPDATE session_locks SET acquired_at = ? WHERE project_id = ? AND feature_key = ?").run(
    sqliteLocal(new Date(Date.now() - msAgo)),
    projectId,
    key,
  );
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "twig-web-"));
  realRoot = realpathSync(root); // 与生产 register 行为一致：库中存 realpath，ProjectResolver 才能按 root 命中
  db = openMemoryDb();
  repos = new Repositories(db);
  repos.upsertProject("web-demo", realRoot, "doc/development", "doc/development/spec.md");
  server = await startWebServer(repos, 0);
  base = `http://${server.host}:${server.port}`;
});

afterEach(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

describe("Web 看板 API", () => {
  it("GET / 返回看板页面骨架", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("twig");
    expect(html).toContain("/css/main.css");
    expect(html).toContain('type="module"');
    expect(html).toContain("theme-toggle");
  });

  it("静态资源：css/js 模块可访问且内容正确", async () => {
    const css = await (await fetch(`${base}/css/main.css`)).text();
    expect(css).toContain("--bg");
    expect(css).toContain('[data-theme="dark"]');
    const api = await (await fetch(`${base}/js/api.js`)).text();
    expect(api).toContain("/api/overview");
    const main = await (await fetch(`${base}/js/main.js`)).text();
    expect(main).toContain("switchView");
    // 防穿越：不存在的文件与目录跳出均 404
    expect((await fetch(`${base}/js/nope.js`)).status).toBe(404);
    expect((await fetch(`${base}/../secret.js`)).status).toBe(404);
  });

  it("档案选择器只返回登记名称，跳过质量复核，概览仍检测源码过期", async () => {
    gitInitWithCommit();
    writeFileSync(join(root, ".twig.json"), JSON.stringify({ qualityCommands: { test: "true" } }));
    writeFileSync(join(root, "app.ts"), "a");
    const p = repos.getProjectByRoot(realRoot)!;
    const report = await new QualityService(repos, p).run();
    expect(report.evidence?.state).toBe("current");
    writeFileSync(join(root, "app.ts"), "b");
    for (let i = 19; i > 0; i--) {
      repos.upsertProject("缺目录 " + i, join(realRoot, String(i)), p.archiveRoot, p.specFile);
    }
    const history = vi.spyOn(repos, "listQualityRuns");
    try {
      const res = await fetch(base + "/api/projects");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      const data = await res.json();
      expect(history).not.toHaveBeenCalled();
      const board = await (await fetch(base + "/api/overview")).json();
      expect(board.projects).toHaveLength(20);
      expect(board.projects[0].quality.evidence.state).toBe("stale");
      expect(board.projects[1].error).toContain("目录不存在");
      expect(data).toEqual({ projects: board.projects.map(({ name }: { name: string }) => ({ name })) });
    } finally {
      history.mockRestore();
    }
  });

  it("概览只读规范版本，无法打开规范正文时仍显示功能列表", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    new FeatureService(repos, p).appendSession("api", "接口", "草稿", "now", null);
    repos.saveSpec(p.id, "2.0.0", "snapshot");
    symlinkSync("missing.md", join(realRoot, p.specFile));
    const data = await (await fetch(base + "/api/overview")).json();
    expect(data.projects[0]).toMatchObject({ specVersion: "2.0.0", specVersionCount: 1, features: [{ key: "api" }] });
    expect((await fetch(base + "/api/spec/web-demo")).ok).toBe(false);
  });

  it("GET /api/overview 返回项目与功能状态（含队列字段）", async () => {
    new FeatureService(repos, repos.getProjectByRoot(realRoot)!).appendSession("feat-web", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
    const data = await (await fetch(`${base}/api/overview`)).json();
    expect(data.projects).toHaveLength(1);
    const p = data.projects[0];
    expect(p.name).toBe("web-demo");
    expect(p.specVersion).toBe("1.0.1-twig");
    const f = p.features.find((x: { key: string }) => x.key === "feat-web");
    expect(f).toBeTruthy();
    expect(f.openChecklistItems.length).toBeGreaterThan(0);
  });

  it("POST /api/handoff/<name> 运行自检并返回结构化结果", async () => {
    // 未建档案也无规范文件 → 应有 error
    const r = await (await fetch(`${base}/api/handoff/${encodeURIComponent("web-demo")}`, { method: "POST" })).json();
    expect(r.ok).toBe(false);
    expect(r.errors).toBeGreaterThan(0);
  });

  it("GET /api/handoff-history 返回时间正序的历史记录", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    gitInitWithCommit();
    new HandoffService(repos, p).check(); // 缺档案 → 失败 1 次
    mkdirSync(join(root, "doc/development"), { recursive: true });
    writeFileSync(join(root, "doc/development/spec.md"), "# spec\n");
    writeFileSync(join(root, "doc/development/开发索引.md"), "# 开发索引\n");
    execFileSync("git", ["-C", root, "add", "-A"]);
    new HandoffService(repos, p).check(); // 齐套 → 通过 1 次
    const data = await (await fetch(`${base}/api/handoff-history/${encodeURIComponent("web-demo")}`)).json();
    expect(data.runs).toHaveLength(2);
    expect(data.runs[0].ok).toBe(false);
    expect(data.runs[1].ok).toBe(true);
    expect(typeof data.runs[0].errors).toBe("number");
  });

  it("GET /api/quality-history 返回时间正序的质量执行记录与失败命令名", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    repos.recordQualityRun(p.id, false, JSON.stringify({
      results: [
        { name: "lint", exitCode: 0, timedOut: false },
        { name: "test", exitCode: 1, timedOut: false },
      ],
    }));
    repos.recordQualityRun(p.id, true, JSON.stringify({ results: [{ name: "lint", exitCode: 0, timedOut: false }] }));
    const data = await (await fetch(`${base}/api/quality-history/${encodeURIComponent("web-demo")}`)).json();
    expect(data.runs).toHaveLength(2);
    expect(data.runs[0].ok).toBe(false);
    expect(data.runs[0].failed).toEqual(["test"]);
    expect(data.runs[1].ok).toBe(true);
    expect(data.runs[1].failed).toEqual([]);
    expect((await fetch(`${base}/api/quality-history/nope`)).status).toBe(404);
  });

  it("档案文件浏览与编辑：列表/读取/保存往返/路径穿越防护/基线刷新", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    const features = new FeatureService(repos, p);
    features.appendSession("feat-files", "会话", "内容", "2026-12-08T16:00:00+08:00", null);

    // 列表
    const list = await (await fetch(`${base}/api/files/${encodeURIComponent("web-demo")}`)).json();
    expect(list.files.length).toBeGreaterThan(0);
    expect(list.files.some((f: string) => f.includes("会话记录.md"))).toBe(true);

    // 读取
    const target = list.files.find((f: string) => f.includes("会话记录.md"));
    const got = await (await fetch(`${base}/api/file/${encodeURIComponent("web-demo")}?path=${encodeURIComponent(target)}`)).json();
    expect(got.content).toContain("feat-files");

    // 保存往返 + 基线刷新（不产生漂移）
    const newContent = got.content + "\n看板编辑追加行\n";
    const put = await fetch(`${base}/api/file/${encodeURIComponent("web-demo")}?path=${encodeURIComponent(target)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: target, content: newContent }),
    });
    expect(put.status).toBe(200);
    const reread = await (await fetch(`${base}/api/file/${encodeURIComponent("web-demo")}?path=${encodeURIComponent(target)}`)).json();
    expect(reread.content).toContain("看板编辑追加行");

    // 路径穿越与非 .md 拒绝
    for (const bad of ["../outside.md", "package.json", "doc/development/../开发索引.md".replace("开发索引.md", "x.txt"), "/etc/passwd"]) {
      const res = await fetch(`${base}/api/file/${encodeURIComponent("web-demo")}?path=${encodeURIComponent(bad)}`);
      expect(res.status, `应拒绝 ${bad}`).toBe(400);
    }
  });

  it("PUT 档案拒绝缺失正文或路径冲突，保留旧版单路径请求及显式清空", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    const a = "doc/development/a.md", b = "doc/development/b.md";
    mkdirSync(join(root, p.archiveRoot), { recursive: true });
    for (const file of [a, b]) {
      writeFileSync(join(root, file), "原文");
      repos.upsertFileHash(p.id, file, sha1("原文"));
    }
    const put = (body: unknown, query = "?path=" + a) =>
      fetch(base + "/api/file/web-demo" + query, { method: "PUT", headers: jsonHeaders, body: JSON.stringify(body) });
    for (const body of [{ path: a }, { content: null }, { path: b, previous: "原文", content: "错写" }]) {
      expect((await put(body)).status).toBe(400);
    }
    expect((await put({ content: "过期编辑", previous: "旧文" })).status).toBe(409);
    for (const file of [a, b]) {
      expect(readFileSync(join(root, file), "utf8")).toBe("原文");
      expect(repos.getFileHash(p.id, file)).toBe(sha1("原文"));
    }
    expect((await put({ content: "" })).status).toBe(200);
    expect((await put({ path: b, content: "新文" }, "")).status).toBe(200);
    for (const [file, content] of [[a, ""], [b, "新文"]]) {
      expect(readFileSync(join(root, file), "utf8")).toBe(content);
      expect(repos.getFileHash(p.id, file)).toBe(sha1(content));
    }
  });

  it("POST /api/upgrade-spec/<name> 升级规范；POST /api/upgrade-spec 批量；未知项目 404", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    repos.saveSpec(p.id, "1.0.0", "# old\n"); // 模拟旧版本项目
    const r = await (
      await fetch(`${base}/api/upgrade-spec/${encodeURIComponent("web-demo")}`, { method: "POST" })
    ).json();
    expect(r.upgraded).toBe(true);
    expect(r.version).toBe("1.0.1");
    expect(r.summary).toContain("章节变更");

    const all = await (await fetch(`${base}/api/upgrade-spec`, { method: "POST" })).json();
    expect(all.results).toHaveLength(1);
    expect(all.results[0].ok).toBe(true);

    expect((await fetch(`${base}/api/upgrade-spec/nope`, { method: "POST" })).status).toBe(404);
  });

  it("POST /api/upgrade-spec/<name> 三方合并：本地修改并入保留，force=true 覆盖并留痕", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    repos.saveSpec(p.id, "1.0.0", "# old\n");
    mkdirSync(join(realRoot, "doc/development"), { recursive: true });
    writeFileSync(join(realRoot, "doc/development/spec.md"), "# old\n\n本地增补\n");

    // 无 force：三方合并——本地增补保留、模板内容落入
    const merged = await (
      await fetch(`${base}/api/upgrade-spec/${encodeURIComponent("web-demo")}`, { method: "POST" })
    ).json();
    expect(merged.upgraded).toBe(true);
    expect(merged.conflictCount).toBe(0);
    const specPath = join(realRoot, "doc/development/spec.md");
    const onDisk = readFileSync(specPath, "utf8");
    expect(onDisk).toContain("本地增补");
    expect(onDisk).toContain("通用开发工作流规范");

    // 本地再修改后 force=true：放弃合并覆盖，并在决策记录正文留痕
    writeFileSync(specPath, `${onDisk}\n本地二次增补\n`);
    const forced = await (
      await fetch(`${base}/api/upgrade-spec/${encodeURIComponent("web-demo")}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ force: true }),
      })
    ).json();
    expect(forced.upgraded).toBe(true);
    expect(forced.localEditsOverridden).toBe(true);
    expect(readFileSync(specPath, "utf8")).not.toContain("本地二次增补");
    expect(repos.listDecisions(p.id, "规范升级").at(-1)!.body).toContain("--force 覆盖了对规范文件的本地修改");
  });

  it("未知路由 404、未知项目 404", async () => {
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/handoff/nope`, { method: "POST" })).status).toBe(404);
  });

  it("端口被占用时 startWebServer 拒绝 Promise 并给出可读错误", async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const port = (blocker.address() as AddressInfo).port;
    try {
      await expect(startWebServer(repos, port)).rejects.toThrow(/端口 \d+ 已被占用/);
    } finally {
      blocker.close();
    }
  });
});


describe("Web 看板操作入口（start-feature / update-status）", () => {
  it("POST start-feature 成功：登记 + 加锁，非新需求复用当前分支", async () => {
    gitInitWithCommit();
    const res = await post("/api/start-feature/web-demo", { key: "feat-start", taskType: "缺陷", sessionId: "S-1", title: "修缺陷" });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.queued).toBe(false);
    const p = repos.getProjectByRoot(realRoot)!;
    const f = repos.getFeature(p.id, "feat-start")!;
    expect(f.status).toBe("开发中");
    expect(repos.getLock(p.id, "feat-start")?.sessionId).toBe("S-1");
  });

  it("POST start-feature 非法入参 400：任务类型错字 / 缺 key / 缺 session / 非法 JSON / dependsOn 非数组", async () => {
    gitInitWithCommit();
    for (const [body, hint] of [
      [{ key: "k", taskType: "新功", sessionId: "S-1" }, "错字"],
      [{ taskType: "缺陷", sessionId: "S-1" }, "缺 key"],
      [{ key: "k", taskType: "缺陷" }, "缺 session"],
      [{ key: "k", taskType: "缺陷", sessionId: "S-1", dependsOn: "a,b" }, "dependsOn 非数组"],
    ] as const) {
      const res = await post("/api/start-feature/web-demo", body);
      expect(res.status, hint).toBe(400);
      expect((await res.json()).error).toBeTruthy();
    }
    const bad = await fetch(`${base}/api/start-feature/web-demo`, { method: "POST", headers: jsonHeaders, body: "not-json" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain("合法 JSON");
  });

  it("POST start-feature 锁冲突透传：409 + 持有者信息，且不动既有锁", async () => {
    gitInitWithCommit();
    const p = repos.getProjectByRoot(realRoot)!;
    repos.acquireLock(p.id, "feat-x", "S-other");
    const res = await post("/api/start-feature/web-demo", { key: "feat-x", taskType: "新需求", sessionId: "S-1" });
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.error).toContain("主处理锁被 S-other 持有");
    expect(repos.getLock(p.id, "feat-x")?.sessionId).toBe("S-other");
    expect(repos.getFeature(p.id, "feat-x")).toBeUndefined(); // 未登记，无副作用
  });

  it("POST update-status 成功流转；非法状态 400", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    new FeatureService(repos, p).appendSession("feat-flow", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
    const ok = await post("/api/update-status/web-demo", { key: "feat-flow", status: "验证中" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).status).toBe("验证中");
    expect(repos.getFeature(p.id, "feat-flow")?.status).toBe("验证中");

    const bad = await post("/api/update-status/web-demo", { key: "feat-flow", status: "做完" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain("非法状态值");
  });

  it("未知项目 404", async () => {
    expect((await post("/api/start-feature/nope", { key: "k", taskType: "缺陷", sessionId: "S-1" })).status).toBe(404);
    expect((await post("/api/update-status/nope", { key: "k", status: "开发中" })).status).toBe(404);
  });
});

describe("写路由 CSRF 防护（review M2）", () => {
  it("恶意 Origin/Referer 403 且零副作用；本服务 Origin 与无 Origin 放行", async () => {
    gitInitWithCommit();
    const p = repos.getProjectByRoot(realRoot)!;
    const body = { key: "csrf-feat", taskType: "缺陷", sessionId: "S-1" };
    const postWith = (headers: Record<string, string>) =>
      fetch(`${base}/api/start-feature/web-demo`, { method: "POST", headers: { "content-type": "text/plain", ...headers }, body: JSON.stringify(body) });

    // 恶意网页（text/plain 绕 preflight）→ 403，未登记、未加锁
    const evil = await postWith({ origin: "https://evil.example.com" });
    expect(evil.status).toBe(403);
    expect(repos.getFeature(p.id, "csrf-feat")).toBeUndefined();
    expect(repos.getLock(p.id, "csrf-feat")).toBeUndefined();

    // 回环主机但端口不符（本机另一服务/网页）→ 403
    const wrongPort = await postWith({ origin: `http://127.0.0.1:${server.port + 1}` });
    expect(wrongPort.status).toBe(403);

    // Origin: null（沙箱 iframe）→ 403
    expect((await postWith({ origin: "null" })).status).toBe(403);

    // 恶意 Referer（无 Origin 时 Referer 兜底校验）→ 403
    const evilReferer = await fetch(`${base}/api/update-status/web-demo`, {
      method: "POST",
      headers: { "content-type": "application/json", referer: "https://evil.example.com/page" },
      body: JSON.stringify({ key: "csrf-feat", status: "开发中" }),
    });
    expect(evilReferer.status).toBe(403);

    // 本服务 Origin 的两种等价形式（127.0.0.1 / localhost）→ 放行
    for (const origin of [`http://127.0.0.1:${server.port}`, `http://localhost:${server.port}`]) {
      const res = await postWith({ origin });
      expect(res.status, origin).toBe(200);
      expect(repos.getLock(p.id, "csrf-feat")?.sessionId).toBe("S-1");
      repos.releaseLock(p.id, "csrf-feat", "S-1");
    }

    // 无 Origin/Referer（curl/MCP 场景）→ 放行
    expect((await postWith({})).status).toBe(200);
  });

  it("PUT /api/file 与 upgrade-spec 同样受 Origin 校验保护", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    new FeatureService(repos, p).appendSession("feat-csrf", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
    const list = await (await fetch(`${base}/api/files/${encodeURIComponent("web-demo")}`)).json();
    const target = list.files.find((f: string) => f.includes("会话记录.md"));
    const evil = await fetch(`${base}/api/file/${encodeURIComponent("web-demo")}?path=${encodeURIComponent(target)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: "https://evil.example.com" },
      body: JSON.stringify({ path: target, content: "被篡改" }),
    });
    expect(evil.status).toBe(403);
    const got = await (await fetch(`${base}/api/file/${encodeURIComponent("web-demo")}?path=${encodeURIComponent(target)}`)).json();
    expect(got.content).toContain("feat-csrf");
    expect((await fetch(`${base}/api/upgrade-spec/${encodeURIComponent("web-demo")}`, { method: "POST", headers: { origin: "https://evil.example.com" } })).status).toBe(403);
  });
});

describe("编辑器保存与请求边界", () => {
  const path = "doc/development/note.md";
  const url = () => base + "/api/file/web-demo?path=" + path;
  const read = async () => {
    const result = await (await fetch(url())).json();
    expect(result.target).toEqual(expect.any(String));
    return { previous: result.content, target: result.target };
  };
  const save = (input: object) => fetch(url(), { method: "PUT", body: JSON.stringify(input) });
  beforeEach(() => {
    mkdirSync(join(root, "doc/development"), { recursive: true });
    writeFileSync(join(root, path), "old");
    repos.upsertFileHash(repos.getProjectByRoot(realRoot)!.id, path, sha1("old"));
  });

  it("同一快照只允许一次保存，Git 回执与基线均可核对", async () => {
    gitInitWithCommit();
    const opened = await read();
    const results = await Promise.all(["a", "b"].map(content => save({ ...opened, content })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = results.findIndex(r => r.status === 200);
    expect(await results[winner].json()).toMatchObject({ staged: true });
    const text = ["a","b"][winner];
    expect(readFileSync(join(root, path), "utf8")).toBe(text);
    expect(repos.getFileHash(repos.getProjectByRoot(realRoot)!.id, path)).toBe(sha1(text));
    expect(execFileSync("git", ["show", ":" + path], { cwd: root, encoding: "utf8" })).toBe(text);
  });

  it("写入基线失败，磁盘与暂存区保持原样", async () => {
    gitInitWithCommit();
    const opened = await read();
    const index = () => execFileSync("git", ["ls-files","--stage"], { cwd: root, encoding: "utf8" });
    const before = index();
    vi.spyOn(repos, "upsertFileHash").mockImplementationOnce(() => { throw new Error("io failure"); });
    expect((await save({ ...opened, content: "lost" })).status).toBe(400);
    expect(readFileSync(join(root, path), "utf8")).toBe("old");
    expect(repos.getFileHash(repos.getProjectByRoot(realRoot)!.id, path)).toBe(sha1("old"));
    expect(index()).toBe(before);
  });

  it("打开后配置或项目身份变化时不迁移、不写入", async () => {
    const opened = await read();
    writeFileSync(join(root, ".twig.json"), '{"archiveLocation":"twig"}');
    expect((await save({ ...opened, content: "changed" })).status).toBe(409);
    expect(repos.getProjectByRoot(realRoot)!.archiveLocation).toBe("project");
    rmSync(join(root, ".twig.json"));
    repos.upsertProject("renamed", realRoot, "doc/development", "doc/development/spec.md");
    const second = join(realRoot, "other");
    mkdirSync(join(second, "doc/development"), { recursive: true });
    writeFileSync(join(second, path), "old");
    repos.upsertProject("web-demo", second, "doc/development", "doc/development/spec.md");
    expect((await save({ ...opened, content: "changed" })).status).toBe(409);
    for (const dir of [root,second]) expect(readFileSync(join(dir, path), "utf8")).toBe("old");
  });

  it("两份 JSON 转义后超过 2 MiB 的正文仍可往返，超限返回 413", async () => {
    const content = "\n".repeat(1024 * 1024);
    writeFileSync(join(root, path), content);
    const opened = await read();
    const saved = await save({ ...opened, content });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ staged: false });
    expect((await save({ ...opened, content: content + "a" })).status).toBe(413);
    expect(readFileSync(join(root, path), "utf8")).toBe(content);
  });

  it("拒绝有损解码档案", async () => {
    const bad = Buffer.from([0xff,0xc0]);
    writeFileSync(join(root, path), bad);
    expect((await fetch(url())).status).toBe(400);
    expect((await save({ content: "overwrite" })).status).toBe(400);
    expect(readFileSync(join(root, path))).toEqual(bad);
  });

  it("单项与全量升级均拒绝损坏请求，不能播种或迁移", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    writeFileSync(join(root, ".twig.json"), '{"archiveLocation":"twig"}');
    for (const suffix of ["/web-demo",""]) for (const body of ["{","null","[]",'{"force":"false"}']) {
      expect((await fetch(base + "/api/upgrade-spec" + suffix, { method: "POST", body })).status).toBe(400);
    }
    expect(repos.latestSpec(p.id)).toBeUndefined();
    expect(repos.getProjectByRoot(realRoot)).toEqual(p);
    expect(readFileSync(join(root, path), "utf8")).toBe("old");
  });

  it("IPv6 首页、资源和读请求可用，默认端口规范化", async () => {
    const ipv6 = await startWebServer(repos, 0, "::1");
    try {
      for (const route of ["/","/js/main.js","/api/projects"]) {
        expect((await fetch("http://[::1]:" + ipv6.port + route)).status).toBe(200);
      }
    } finally { await ipv6.close(); }
    const allowed = (origin: string) => isWriteOriginAllowed({ headers:{ origin } } as import("node:http").IncomingMessage, 80);
    expect(allowed("http://localhost")).toBe(true);
    expect(allowed("http://127.0.0.1:80")).toBe(true);
    expect(allowed("http://localhost:81")).toBe(false);
  });
});

describe("history limit 夹取（review L4）", () => {
  it("quality-history：负数不再变成不限条数，0 回退默认，超大奖上限 200", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    for (let i = 0; i < 3; i++) repos.recordQualityRun(p.id, true, JSON.stringify({ results: [] }));
    const count = async (limit: string) =>
      (await (await fetch(`${base}/api/quality-history/${encodeURIComponent("web-demo")}?limit=${limit}`)).json()).runs.length;
    expect(await count("-1")).toBe(1); // 夹到 1；修复前 LIMIT -1 = 不限，返回 3
    expect(await count("-999")).toBe(1);
    expect(await count("1.5")).toBe(1);
    expect(await count("2.8e0")).toBe(2);
    expect(await count("0")).toBe(3); // 0 回退默认 50，库内 3 条全返
    expect(await count("2")).toBe(2);
    expect(await count("99999")).toBe(3); // 上限 200，库内 3 条全返
  });

  it("handoff-history：负数同样夹到 1", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    gitInitWithCommit();
    mkdirSync(join(root, "doc/development"), { recursive: true });
    writeFileSync(join(root, "doc/development/spec.md"), "# spec\n");
    writeFileSync(join(root, "doc/development/开发索引.md"), "# 开发索引\n");
    new HandoffService(repos, p).check();
    new HandoffService(repos, p).check();
    const data = await (await fetch(`${base}/api/handoff-history/${encodeURIComponent("web-demo")}?limit=-1`)).json();
    expect(data.runs).toHaveLength(1);
  });
});

describe("Web 看板僵尸锁标记", () => {
  it("overview 对超阈值锁给 stale 标记与持有时长，未超时锁无标记", async () => {
    const p = repos.getProjectByRoot(realRoot)!;
    const features = new FeatureService(repos, p);
    features.appendSession("feat-stale", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
    features.appendSession("feat-fresh", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
    repos.acquireLock(p.id, "feat-stale", "S-old");
    repos.acquireLock(p.id, "feat-fresh", "S-new");
    backdateLock(p.id, "feat-stale", 25 * 3600 * 1000); // 25 小时 > 默认 24h

    const data = await (await fetch(`${base}/api/overview`)).json();
    const feats = data.projects[0].features;
    const stale = feats.find((x: { key: string }) => x.key === "feat-stale");
    const fresh = feats.find((x: { key: string }) => x.key === "feat-fresh");
    expect(stale.lock.stale).toBe(true);
    expect(stale.lock.heldMs).toBeGreaterThan(24 * 3600 * 1000);
    expect(fresh.lock.stale).toBe(false);
  });

  it(".twig.json 的 staleLockHours 覆盖默认阈值（项目级配置生效）", async () => {
    writeFileSync(join(root, ".twig.json"), JSON.stringify({ name: "web-demo", archiveRoot: "doc/development", specFile: "doc/development/spec.md", staleLockHours: 1 }));
    const p = repos.getProjectByRoot(realRoot)!;
    const features = new FeatureService(repos, p);
    features.appendSession("feat-1h", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
    repos.acquireLock(p.id, "feat-1h", "S-old");
    backdateLock(p.id, "feat-1h", 2 * 3600 * 1000); // 2 小时 > 配置 1h，但 < 默认 24h

    const data = await (await fetch(`${base}/api/overview`)).json();
    const f = data.projects[0].features.find((x: { key: string }) => x.key === "feat-1h");
    expect(f.lock.stale).toBe(true); // 配置覆盖生效；若无覆盖应为 false
  });
});

it("手改存储位置后直接调用 Web 升级，不依赖概览预热", async () => {
  const home = mkdtempSync(join(tmpdir(), "twig-web-home-"));
  vi.stubEnv("TWIG_HOME", home);
  try {
    const p = repos.getProjectByRoot(realRoot)!;
    repos.saveSpec(p.id, "1.0.0", "old\n");
    mkdirSync(join(root, p.archiveRoot), { recursive: true });
    writeFileSync(join(root, p.specFile), "old\n");
    writeFileSync(join(root, ".twig.json"), JSON.stringify({ archiveLocation: "twig" }));
    const result = await post("/api/upgrade-spec/web-demo", {});
    expect(result.status).toBe(200);
    expect(repos.getProjectByRoot(realRoot)?.archiveLocation).toBe("twig");
    expect(readFileSync(join(root, p.specFile), "utf8")).toBe("old\n");
    expect(readFileSync(join(home, "archives", "1-web-demo", p.specFile), "utf8")).toBe(repos.latestSpec(p.id)?.content);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("Web 升级动作显示冲突与跳过物化", async () => {
  const { runUpgradeSpecAction } = await import("../templates/web/js/board.js");
  const element = { style: {}, textContent: "", innerHTML: "" };
  vi.stubGlobal("document", { getElementById: () => element });
  try {
    for (const [fields, message] of [
      [{ upgraded: true, conflictCount: 2 }, "2 处冲突"],
      [{ upgraded: false, conflictCount: 1 }, "需人工裁决"],
      [{ upgraded: true, deadFileSkipped: true }, "跳过物化"],
    ] as const) {
      vi.stubGlobal("fetch", async () => Response.json({ version: "1.0.2", decisionPath: "decision.md", ...fields }));
      await runUpgradeSpecAction("web-demo");
      expect(element.textContent).toContain(message);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
