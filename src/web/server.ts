import { createServer, type Server as HttpServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repositories } from "../storage/repositories.js";
import { SpecService } from "../services/specService.js";
import { FeatureService } from "../services/featureService.js";
import { HandoffService } from "../services/handoffService.js";
import { SyncService } from "../services/syncService.js";

/**
 * Web 可视化层：只读看板 + 两个动作接口（自检/同步）。
 * 与 mcp 层平级的协议层，业务全部复用 service 层；只绑 127.0.0.1，零外部前端依赖。
 */

function dashboardHtml(): string {
  const candidates = [
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "templates", "web", "index.html"),
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "templates", "web", "index.html"),
  ];
  for (const c of candidates) {
    try {
      return readFileSync(c, "utf8");
    } catch {
      // try next
    }
  }
  throw new Error("templates/web/index.html 未找到");
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export interface WebServerHandle {
  port: number;
  host: string;
  close: () => Promise<void>;
}

export function startWebServer(repos: Repositories, port = 0, host = "127.0.0.1"): Promise<WebServerHandle> {
  const server: HttpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}`);
    const route = (req.method ?? "GET") + " " + url.pathname;

    try {
      if (route === "GET /" || route === "GET /index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(dashboardHtml());
        return;
      }

      if (route === "GET /api/overview") {
        const projects = repos.listProjects().map((p) => ({
          name: p.name,
          rootPath: p.rootPath,
          archiveRoot: p.archiveRoot,
          specVersion: new SpecService(repos).getSpec(p).version,
          specVersionCount: new SpecService(repos).listVersions(p).length,
          features: new FeatureService(repos, p).listFeatures(),
        }));
        json(res, 200, { generatedAt: new Date().toISOString(), projects });
        return;
      }

      const handoffMatch = url.pathname.match(/^\/api\/handoff\/(.+)$/);
      if (route.startsWith("POST ") && handoffMatch) {
        const p = repos.getProjectByName(decodeURIComponent(handoffMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new HandoffService(repos, p).check());
        return;
      }

      const syncMatch = url.pathname.match(/^\/api\/sync\/(.+)$/);
      if (route.startsWith("POST ") && syncMatch) {
        const p = repos.getProjectByName(decodeURIComponent(syncMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new SyncService(repos, p).scan());
        return;
      }

      const historyMatch = url.pathname.match(/^\/api\/handoff-history\/(.+)$/);
      if (route.startsWith("GET ") && historyMatch) {
        const p = repos.getProjectByName(decodeURIComponent(historyMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        const limit = Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 200);
        const runs = repos
          .listHandoffRuns(p.id, limit)
          .reverse() // 时间正序，便于趋势图从左到右绘制
          .map((r) => {
            let errors = 0;
            let warnings = 0;
            try {
              const parsed = JSON.parse(r.report) as { errors?: number; warnings?: number };
              errors = parsed.errors ?? 0;
              warnings = parsed.warnings ?? 0;
            } catch {
              // 忽略历史报告解析失败
            }
            return { ok: r.ok === 1, errors, warnings, createdAt: r.createdAt };
          });
        json(res, 200, { project: p.name, runs });
        return;
      }

      json(res, 404, { error: "not found", route });
    } catch (e) {
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      resolve({
        port: actualPort,
        host,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
