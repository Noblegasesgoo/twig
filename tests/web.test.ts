import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { FeatureService } from "../src/services/featureService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { startWebServer, type WebServerHandle } from "../src/web/server.js";

let root: string;
let repos: Repositories;
let server: WebServerHandle;
let base: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "twig-web-"));
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("web-demo", root, "doc/development", "doc/development/spec.md");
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

  it("GET /api/overview 返回项目与功能状态（含队列字段）", async () => {
    new FeatureService(repos, repos.getProjectByRoot(root)!).appendSession("feat-web", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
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
    const p = repos.getProjectByRoot(root)!;
    execFileSync("git", ["init", "-q"], { cwd: root });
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
    const p = repos.getProjectByRoot(root)!;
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
    const p = repos.getProjectByRoot(root)!;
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

  it("POST /api/upgrade-spec/<name> 升级规范；POST /api/upgrade-spec 批量；未知项目 404", async () => {
    const p = repos.getProjectByRoot(root)!;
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
