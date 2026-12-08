import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { FeatureService } from "../src/services/featureService.js";
import { startWebServer, type WebServerHandle } from "../src/web/server.js";

let root: string;
let repos: Repositories;
let server: WebServerHandle;
let base: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "devguard-web-"));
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
  it("GET / 返回看板页面", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("devguard");
    expect(html).toContain("/api/overview");
  });

  it("GET /api/overview 返回项目与功能状态（含队列字段）", async () => {
    new FeatureService(repos, repos.getProjectByRoot(root)!).appendSession("feat-web", "会话", "内容", "2026-12-08T16:00:00+08:00", null);
    const data = await (await fetch(`${base}/api/overview`)).json();
    expect(data.projects).toHaveLength(1);
    const p = data.projects[0];
    expect(p.name).toBe("web-demo");
    expect(p.specVersion).toBe("1.0.0-generalized");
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

  it("未知路由 404、未知项目 404", async () => {
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/handoff/nope`, { method: "POST" })).status).toBe(404);
  });
});
