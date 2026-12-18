import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repositories } from "../storage/repositories.js";
import { QualityService } from "../services/qualityService.js";
import { SpecService } from "../services/specService.js";
import { FeatureService } from "../services/featureService.js";
import { HandoffService } from "../services/handoffService.js";
import { SyncService } from "../services/syncService.js";
import { ArchiveService } from "../services/archiveService.js";
import { BranchService } from "../services/branchService.js";
import { ProjectResolver } from "../services/projectResolver.js";

/**
 * Web 可视化层：看板 + 动作接口（自检/同步/规范升级/开工/流转）。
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

/** POST 入参校验（协议层）：只查形状/必填/长度，枚举与 git ref 校验复用 service 层，不引入注入面。 */
function fieldString(payload: Record<string, unknown>, name: string, max: number): string {
  const v = payload[name];
  if (typeof v !== "string" || v.trim() === "") throw new Error(`字段 ${name} 必填且必须为字符串`);
  const s = v.trim();
  if (s.length > max) throw new Error(`字段 ${name} 超长（上限 ${max} 字符）`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) throw new Error(`字段 ${name} 含非法控制字符`);
  return s;
}

function fieldStringOptional(payload: Record<string, unknown>, name: string, max: number): string | undefined {
  const v = payload[name];
  if (v === undefined || v === null || v === "") return undefined;
  return fieldString(payload, name, max);
}

function fieldStringArray(payload: Record<string, unknown>, name: string, maxItems: number): string[] {
  const v = payload[name];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > maxItems || v.some((x) => typeof x !== "string" || x.trim() === "")) {
    throw new Error(`字段 ${name} 必须为字符串数组（上限 ${maxItems} 项）`);
  }
  return v.map((x) => (x as string).trim());
}

/**
 * 写路由 CSRF 防护：浏览器跨站页面可用 text/plain 发合法 JSON 绕过 preflight 静默触发写操作，
 * 故所有 POST/PUT 统一校验 Origin/Referer 来源。
 * 放行规则：头缺失（curl/MCP 等非浏览器客户端）直接放行；
 * 存在则必须是本服务自身——回环主机（127.0.0.1/localhost/::1）且端口与监听端口一致，否则 403。
 */
function isWriteOriginAllowed(req: IncomingMessage, port: number): boolean {
  const raw = req.headers.origin ?? req.headers.referer;
  if (!raw) return true; // 非浏览器客户端没有 Origin，不拦
  try {
    const u = new URL(raw);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
    return loopback && u.port === String(port);
  } catch {
    return false; // Origin 存在但无法解析（如 "null"）一律拒绝
  }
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
  let actualPort = port; // listen 完成后更新为实际端口；写路由同源校验用它比对 Origin
  const server: HttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}`);
    const route = (req.method ?? "GET") + " " + url.pathname;

    try {
      // 写路由统一 CSRF 防护：恶意网页 Origin/Referer 一律 403，curl（无头）放行
      if ((req.method === "POST" || req.method === "PUT") && !isWriteOriginAllowed(req, actualPort)) {
        json(res, 403, { error: "拒绝跨站写请求：Origin/Referer 与本服务不一致" });
        return;
      }

      if (route === "GET /" || route === "GET /index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(join(webDir(), "index.html"), "utf8"));
        return;
      }

      if (route.startsWith("GET /") && serveStatic(res, url.pathname)) return;

      if (route === "GET /api/overview") {
        const resolver = new ProjectResolver(repos);
        const projects = repos.listProjects().map((p) => {
          // resolve 一次同时拿僵尸锁阈值与懒同步后的项目（含 .twig.json 手改的存储位置）
          let project = p;
          let staleLockHours: number | undefined;
          try {
            const resolved = resolver.refresh(p);
            project = resolved.project;
            staleLockHours = resolved.file.staleLockHours;
          } catch (error) {
            if (existsSync(p.rootPath)) throw error;
            // 目录不可达的按默认阈值，概览整体不因此失败
          }
          return {
            name: project.name,
            rootPath: project.rootPath,
            archiveRoot: project.archiveRoot,
            archiveLocation: project.archiveLocation,
            specVersion: new SpecService(repos).getSpec(project).version,
            specVersionCount: new SpecService(repos).listVersions(project).length,
            features: new FeatureService(repos, project, staleLockHours).listFeatures(),
          };
        });
        json(res, 200, { generatedAt: new Date().toISOString(), projects });
        return;
      }

      // ---- 开工登记：复用 branchService.startFeature（枚举/ref/锁校验全在 service 层） ----
      const startMatch = url.pathname.match(/^\/api\/start-feature\/(.+)$/);
      if (route.startsWith("POST ") && startMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(startMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
        } catch {
          return json(res, 400, { error: "请求体不是合法 JSON" });
        }
        try {
          const key = fieldString(payload, "key", 100);
          const taskType = fieldString(payload, "taskType", 20);
          const sessionId = fieldString(payload, "sessionId", 100);
          const result = new BranchService(repos, p).startFeature(
            key,
            taskType,
            sessionId,
            fieldStringOptional(payload, "title", 200),
            fieldStringArray(payload, "dependsOn", 50),
            fieldStringOptional(payload, "base", 200),
          );
          json(res, 200, result);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // 锁冲突透传为 409，其余入参/业务错误为 400，body 均为人话
          json(res, msg.includes("主处理锁被") ? 409 : 400, { error: msg });
        }
        return;
      }

      // ---- 状态流转：复用 featureService.updateStatus（枚举校验在 service 层） ----
      const updateMatch = url.pathname.match(/^\/api\/update-status\/(.+)$/);
      if (route.startsWith("POST ") && updateMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(updateMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
        } catch {
          return json(res, 400, { error: "请求体不是合法 JSON" });
        }
        try {
          const f = new FeatureService(repos, p).updateStatus(
            fieldString(payload, "key", 100),
            fieldString(payload, "status", 20),
            fieldStringOptional(payload, "mainSession", 100),
            fieldStringOptional(payload, "title", 200),
          );
          json(res, 200, f);
        } catch (e) {
          json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      const handoffMatch = url.pathname.match(/^\/api\/handoff\/(.+)$/);
      if (route.startsWith("POST ") && handoffMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(handoffMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new HandoffService(repos, p).check());
        return;
      }

      const syncMatch = url.pathname.match(/^\/api\/sync\/(.+)$/);
      if (route.startsWith("POST ") && syncMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(syncMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new SyncService(repos, p).scan());
        return;
      }

      // 规范升级可选请求体：{ "force": true } 表示放弃三方合并、直接采用模板内容覆盖（决策记录正文留痕）
      const upgradeForce = async (): Promise<boolean> => {
        const raw = await readBody(req);
        if (!raw.trim()) return false;
        try {
          return (JSON.parse(raw) as { force?: unknown }).force === true;
        } catch {
          return false;
        }
      };
      const upgradeMatch = url.pathname.match(/^\/api\/upgrade-spec\/(.+)$/);
      if (route.startsWith("POST ") && upgradeMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(upgradeMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new SpecService(repos).upgrade(p, { force: await upgradeForce() }));
        return;
      }

      if (route === "POST /api/upgrade-spec") {
        json(res, 200, { results: new SpecService(repos).upgradeAll({ force: await upgradeForce() }) });
        return;
      }

      const historyMatch = url.pathname.match(/^\/api\/handoff-history\/(.+)$/);
      if (route.startsWith("GET ") && historyMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(historyMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 200));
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
        const p = new ProjectResolver(repos).byName(decodeURIComponent(qualityHistoryMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 200));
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
        const quality = new QualityService(repos, p);
        const latest = quality.latestRun();
        json(res, 200, { project: p.name, runs, evidence: latest && quality.evidence(latest.summary) });
        return;
      }

      // ---- 档案文件浏览与编辑（仅 archiveRoot 内 .md，路径穿越防护在 ArchiveService） ----
      const filesMatch = url.pathname.match(/^\/api\/files\/(.+)$/);
      if (route.startsWith("GET ") && filesMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(filesMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, { project: p.name, files: new ArchiveService(p).listArchiveFiles() });
        return;
      }

      const fileMatch = url.pathname.match(/^\/api\/file\/(.+)$/);
      if (fileMatch) {
        const p = new ProjectResolver(repos).byName(decodeURIComponent(fileMatch[1]));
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
      actualPort = typeof address === "object" && address ? address.port : port;
      resolve({
        port: actualPort,
        host,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
