import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repositories } from "../storage/repositories.js";
import { SpecService } from "../services/specService.js";
import { FeatureService } from "../services/featureService.js";
import { HandoffService } from "../services/handoffService.js";
import { SyncService } from "../services/syncService.js";
import { ArchiveService } from "../services/archiveService.js";

/**
 * Web 可视化层：只读看板 + 三个动作接口（自检/同步/规范升级）。
 * 与 mcp 层平级的协议层，业务全部复用 service 层；只绑 127.0.0.1，零外部前端依赖。
 */

/** templates/web 目录解析：开发时取源码树，发布后取包根 templates/web。 */
function webDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "..", "..", "templates", "web"), join(here, "..", "..", "..", "templates", "web")];
  for (const c of candidates) {
    if (existsSync(join(c, "index.html"))) return c;
  }
  throw new Error("templates/web 目录未找到");
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

/** 静态资源：仅放行 templates/web 内的 css/js/html，防路径穿越。 */
function serveStatic(res: import("node:http").ServerResponse, pathname: string): boolean {
  const rel = pathname.replace(/^\/+/, "");
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(rel) || !/\.(css|js)$/.test(rel)) return false;
  const file = join(webDir(), rel);
  if (!file.startsWith(webDir() + "/")) return false;
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return false; // 未命中：不得先写响应头，避免落入后续 404 时重复 writeHead
  }
  res.writeHead(200, { "content-type": MIME[rel.slice(rel.lastIndexOf("."))] ?? "application/octet-stream" });
  res.end(content);
  return true;
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("请求体超过 2MB"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export interface WebServerHandle {
  port: number;
  host: string;
  close: () => Promise<void>;
}

export function startWebServer(repos: Repositories, port = 0, host = "127.0.0.1"): Promise<WebServerHandle> {
  const server: HttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}`);
    const route = (req.method ?? "GET") + " " + url.pathname;

    try {
      if (route === "GET /" || route === "GET /index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(join(webDir(), "index.html"), "utf8"));
        return;
      }

      if (route.startsWith("GET /") && serveStatic(res, url.pathname)) return;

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

      const upgradeMatch = url.pathname.match(/^\/api\/upgrade-spec\/(.+)$/);
      if (route.startsWith("POST ") && upgradeMatch) {
        const p = repos.getProjectByName(decodeURIComponent(upgradeMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new SpecService(repos).upgrade(p));
        return;
      }

      if (route === "POST /api/upgrade-spec") {
        json(res, 200, { results: new SpecService(repos).upgradeAll() });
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

      // 质量执行趋势：最近 run_quality 结果的通过与否与失败命令名
      const qualityHistoryMatch = url.pathname.match(/^\/api\/quality-history\/(.+)$/);
      if (route.startsWith("GET ") && qualityHistoryMatch) {
        const p = repos.getProjectByName(decodeURIComponent(qualityHistoryMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        const limit = Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 200);
        const runs = repos
          .listQualityRuns(p.id, limit)
          .reverse() // 时间正序，便于趋势图从左到右绘制
          .map((r) => {
            let failed: string[] = [];
            try {
              const parsed = JSON.parse(r.summary) as { results?: { name: string; exitCode: number | null; timedOut: boolean }[] };
              failed = (parsed.results ?? [])
                .filter((x) => x.exitCode !== 0 || x.timedOut)
                .map((x) => x.name);
            } catch {
              // 忽略历史摘要解析失败
            }
            return { ok: r.ok === 1, failed, createdAt: r.createdAt };
          });
        json(res, 200, { project: p.name, runs });
        return;
      }

      // ---- 档案文件浏览与编辑（仅 archiveRoot 内 .md，路径穿越防护在 ArchiveService） ----
      const filesMatch = url.pathname.match(/^\/api\/files\/(.+)$/);
      if (route.startsWith("GET ") && filesMatch) {
        const p = repos.getProjectByName(decodeURIComponent(filesMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, { project: p.name, files: new ArchiveService(p).listArchiveFiles() });
        return;
      }

      const fileMatch = url.pathname.match(/^\/api\/file\/(.+)$/);
      if (fileMatch) {
        const p = repos.getProjectByName(decodeURIComponent(fileMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        const archive = new ArchiveService(p);
        const rel = url.searchParams.get("path") ?? "";
        if (req.method === "GET") {
          const content = archive.readArchiveFile(rel);
          if (content === null) return json(res, 400, { error: "文件不存在或路径非法" });
          json(res, 200, { path: rel, content });
          return;
        }
        if (req.method === "PUT") {
          const body = await readBody(req);
          let payload: { path?: string; content?: string };
          try {
            payload = JSON.parse(body) as { path?: string; content?: string };
          } catch {
            return json(res, 400, { error: "请求体不是合法 JSON" });
          }
          try {
            const abs = archive.writeArchiveFile(payload.path ?? rel, payload.content ?? "");
            new SyncService(repos, p).recordFile(abs); // 经 twig 写入即刷新基线，不产生漂移
            json(res, 200, { ok: true, path: payload.path ?? rel });
          } catch (e) {
            json(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
      }

      json(res, 404, { error: "not found", route });
    } catch (e) {
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  });

  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      reject(
        err.code === "EADDRINUSE"
          ? new Error(`端口 ${port} 已被占用（请先停止已运行的 twig web/桌面端，或换 --port）`)
          : new Error(`看板服务启动失败：${err.message}`),
      );
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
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
