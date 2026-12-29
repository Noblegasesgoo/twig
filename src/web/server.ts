import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { Project } from "../domain/types.js";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Collaboration } from "../services/collaboration.js";
import { IncompatibleSchemaError, openSnapshot, openDb, schemaVersion } from "../storage/db.js";
import { doctor } from "../services/doctorService.js";
import { traceDecisions } from "../services/decisionService.js";
import { handoff, resume } from "../services/transferService.js";
import { formatChanges, formatResume } from "../transferFormat.js";
import { Repositories } from "../storage/repositories.js";
import { QualityService } from "../services/qualityService.js";
import { INITIAL_SPEC_VERSION, SpecService } from "../services/specService.js";
import { ArchiveConflictError, FeatureService } from "../services/featureService.js";
import { HandoffService } from "../services/handoffService.js";
import { SyncService } from "../services/syncService.js";
import { ArchiveService } from "../services/archiveService.js";
import { BranchService } from "../services/branchService.js";
import { ProjectResolver, readProjectFile } from "../services/projectResolver.js";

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
  if (!file.startsWith(webDir() + sep)) return false;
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

const minReadVersion = 6;

function schemaConflict(version: number) {
  const reason = `个人数据库 v${version} 不兼容，当前看板可读取 v${minReadVersion}–v${schemaVersion}。本次未迁移数据库。`;
  const steps = [
    "请先关闭所有 twig 进程，核对 TWIG_HOME（默认 ~/.twig），完整备份数据目录（含数据库及日志）、项目和档案，确认备份可恢复。",
    version > schemaVersion
      ? "请更新 twig 至支持该库的版本，再在原项目根目录运行 twig doctor。请勿用旧版写入。"
      : `在原项目根目录运行 twig doctor。确认数据库完整且配置、路径正确后，运行 twig init 升级到 v${schemaVersion}，再运行 twig doctor 并重新打开看板。`,
    "如需回退，先停用 twig，移走升级后的目录，整套恢复备份并使用原版本。",
  ];
  return { code: "INCOMPATIBLE_SCHEMA", version, error: [reason, ...steps].join("\n") };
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
export function isWriteOriginAllowed(req: IncomingMessage, port: number): boolean {
  const raw = req.headers.origin ?? req.headers.referer;
  if (!raw) return true; // 非浏览器客户端没有 Origin，不拦
  try {
    const u = new URL(raw);
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
    return loopback && u.protocol === "http:" && (u.port || "80") === String(port);
  } catch {
    return false; // Origin 存在但无法解析（如 "null"）一律拒绝
  }
}

class BadRequest extends Error {}
class TooLarge extends BadRequest {}

function fileTarget(p: Project, path: string): string {
  return createHash("sha256").update(JSON.stringify([p.id, p.rootPath, p.name, p.archiveLocation,
    p.archiveRoot, p.specFile, path])).digest("hex");
}

function historyLimit(url: URL) {
  const limit = Number(url.searchParams.get("limit")) || 50;
  return Math.max(1, Math.min(Math.trunc(limit), 200));
}

function readBody(req: IncomingMessage, limit = 2 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        if (size - c.length <= limit) {
          chunks.length = 0;
          reject(new TooLarge("请求体超过允许大小"));
        }
        return; // keep draining so clients can read the error response
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (size > limit) return;
      try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { reject(new BadRequest("请求体不是有效的 UTF-8")); }
    });
    req.on("error", reject);
  });
}

export interface WebServerHandle {
  port: number;
  host: string;
  close: () => Promise<void>;
}

export function startWebServer(injected: Repositories | undefined, port = 0, host = "127.0.0.1"): Promise<WebServerHandle> {
  let actualPort = port; // listen 完成后更新为实际端口；写路由同源校验用它比对 Origin
  const server: HttpServer = createServer(async (req, res) => {
    let db: ReturnType<typeof openDb> | undefined;
    res.setHeader("cache-control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    try {
      let url: URL;
      try { url = new URL(req.url ?? "/", "http://localhost"); }
      catch { throw new BadRequest("请求路径无效"); }
      const route = (req.method ?? "GET") + " " + url.pathname;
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

      if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
      if (!["GET", "POST", "PUT"].includes(req.method ?? "")) return json(res, 405, { error: "操作不支持" });
      const reading = req.method === "GET";
      const projectsRoute = url.pathname === "/api/projects";
      const overviewRoute = url.pathname === "/api/overview";
      const match = url.pathname.match(/^\/api\/(resume|decisions|doctor|spec|preview|operate)\/([^/]+)$/);
      const fileMatch = url.pathname.match(/^\/api\/file\/(.+)$/);
      const startMatch = route.match(/^POST \/api\/start-feature\/(.+)$/);
      const updateMatch = route.match(/^POST \/api\/update-status\/(.+)$/);
      const handoffMatch = route.match(/^POST \/api\/handoff\/(.+)$/);
      const syncMatch = route.match(/^POST \/api\/sync\/(.+)$/);
      const upgradeMatch = route.match(/^POST \/api\/upgrade-spec\/(.+)$/);
      const upgradeAll = route === "POST /api/upgrade-spec";
      // 先匹配写路由，避免错误方法、未知路径意外创建或迁移数据库。
      const writing = (req.method === "PUT" && fileMatch) || (req.method === "POST" && match?.[1] === "operate") ||
        startMatch || updateMatch || handoffMatch || syncMatch || upgradeMatch || upgradeAll;
      if (!reading && !writing) {
        if (projectsRoute || overviewRoute || match || fileMatch) return json(res, 405, { error: "操作不支持" });
        return json(res, 404, { error: "not found", route });
      }
      let force = false;
      if (upgradeMatch || upgradeAll) {
        const raw = await readBody(req);
        if (raw.length) {
          let data;
          try { data = JSON.parse(raw); } catch { throw new BadRequest("升级请求必须是 JSON 对象"); }
          if (!data || typeof data !== "object" || Array.isArray(data) ||
              Object.keys(data).some(k => k !== "force") || ("force" in data && typeof data.force !== "boolean")) {
            throw new BadRequest("升级请求只接受布尔字段 force");
          }
          force = data.force === true;
        }
      }
      if (!injected) db = reading ? openSnapshot(true) : openDb(undefined, minReadVersion);
      const repos = injected ?? new Repositories(db!);
      const version = repos.version;
      if (version < minReadVersion || version > schemaVersion) return json(res, 409, schemaConflict(version));
      const lookup = (name: string) => reading ? repos.getProjectByName(name) : new ProjectResolver(repos).byName(name);

      if (projectsRoute) {
        // 档案选择器沿用看板的登记顺序，无需读取档案、功能或复核质量证据。
        return json(res, 200, { projects: repos.listProjects().map(({ name }) => ({ name })) });
      }

      if (overviewRoute) {
        const projects = repos.listProjects().map(p => {
          try {
            const versions = repos.listSpecVersions(p.id);
            return { ...new Collaboration(repos, p).overview(),
              specVersion: versions.at(-1)?.version ?? INITIAL_SPEC_VERSION,
              specVersionCount: versions.length };
          } catch (error) {
            return { name: p.name, rootPath: p.rootPath, features: [], error: String(error) };
          }
        });
        return json(res, 200, { generatedAt: new Date().toISOString(), projects });
      }

      if (match) {
        const action = match[1];
        const name = decodeURIComponent(match[2]);
        const p = repos.getProjectByName(name);
        if (!p) return json(res, 404, { error: "项目未找到" });
        try {
          if (reading) {
            const key = url.searchParams.get("key") ?? "";
            if (action === "doctor") return json(res, 200, doctor(p.rootPath));
            if (action === "spec") return json(res, 200, new SpecService(repos).getSpec(p));
            if (action === "preview") return json(res, 200, new SpecService(repos).upgradeRegistered(p, { dryRun: true }));
            if (action === "resume") {
              const result = resume(p.rootPath, key, repos);
              return json(res, 200, { text: formatResume(result), changes: formatChanges(result.changes),
                last: result.last, current: result.current, warnings: result.warnings });
            }
            if (action === "decisions") return json(res, 200, traceDecisions(p.rootPath,
              { key: key || undefined, search: url.searchParams.get("search") ?? undefined }, repos));
          }
          if (action !== "operate" || req.method !== "POST") return json(res, 405, { error: "操作不支持" });
          const body = JSON.parse(await readBody(req));
          const service = new Collaboration(repos, p);
          if (body.action === "upgrade") {
            const plan = fieldString(body, "plan", 64);
            if (!/^[a-f0-9]{64}$/.test(plan)) throw new Error("请重新预演");
            return json(res, 200, new SpecService(repos).upgradeRegistered(p, { plan }));
          }
          const key = fieldString(body, "key", 100);
          const session = fieldString(body, "session", 100);
          const revision = fieldString(body, "revision", 64);
          if (body.action === "handoff") {
            return json(res, 200, handoff(repos, p.rootPath, key, {
              session, progress: fieldString(body, "progress", 2000),
              blockers: fieldStringOptional(body, "blockers", 2000) ?? "", next: fieldString(body, "next", 2000),
            }, revision));
          }
          switch (body.action) {
            case "scope": return json(res, 200, service.declare(key, session, body.paths, revision));
            case "release": return json(res, 200, { released: service.release(key, session, revision) });
            case "acquire": return json(res, 200, service.acquire(key, session, revision));
            case "status": return json(res, 200, service.transition(key, session, revision, fieldString(body, "status", 20)));
            default: throw new Error("未知操作");
          }
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          return json(res, /变化|持有|取锁/.test(error) ? 409 : 400, { error });
        }
      }

      // ---- 开工登记：复用 branchService.startFeature（枚举/ref/锁校验全在 service 层） ----
      if (startMatch) {
        const p = lookup(decodeURIComponent(startMatch[1]));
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
      if (updateMatch) {
        const p = lookup(decodeURIComponent(updateMatch[1]));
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

      if (handoffMatch) {
        const p = lookup(decodeURIComponent(handoffMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new HandoffService(repos, p, readProjectFile(p).staleLockHours).check());
        return;
      }

      if (syncMatch) {
        const p = lookup(decodeURIComponent(syncMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new SyncService(repos, p).scan());
        return;
      }

      // 规范升级可选请求体：{ "force": true } 表示放弃三方合并、直接采用模板内容覆盖（决策记录正文留痕）
      if (upgradeMatch) {
        const p = lookup(decodeURIComponent(upgradeMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, new SpecService(repos).upgrade(p, { force }));
        return;
      }

      if (upgradeAll) {
        json(res, 200, { results: new SpecService(repos).upgradeAll({ force }) });
        return;
      }

      const historyMatch = url.pathname.match(/^\/api\/handoff-history\/(.+)$/);
      if (route.startsWith("GET ") && historyMatch) {
        const p = lookup(decodeURIComponent(historyMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        const limit = historyLimit(url);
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
        const p = lookup(decodeURIComponent(qualityHistoryMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        const limit = historyLimit(url);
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
        const p = lookup(decodeURIComponent(filesMatch[1]));
        if (!p) return json(res, 404, { error: "项目未找到" });
        json(res, 200, { project: p.name, files: new ArchiveService(p).listArchiveFiles() });
        return;
      }

      if (fileMatch) {
        const name = decodeURIComponent(fileMatch[1]);
        const rel = url.searchParams.get("path");
        if (req.method === "GET") {
          const p = lookup(name);
          if (!p) return json(res, 404, { error: "项目未找到" });
          let content;
          try { content = new ArchiveService(p).readArchiveFile(rel ?? ""); }
          catch { throw new BadRequest("不能无损读取此档案，请检查文件与 UTF-8 编码"); }
          if (content === null) return json(res, 400, { error: "文件不存在或路径非法" });
          json(res, 200, { path: rel, content, target: fileTarget(p, rel!) });
          return;
        }
        if (req.method === "PUT") {
          // Both versions may contain 1 MiB of characters escaped as six-byte JSON sequences.
          const body = await readBody(req, 12 * 1024 * 1024 + 65536);
          let payload: { path?: string; content?: string; previous?: string; target?: string };
          try {
            payload = JSON.parse(body);
          } catch {
            return json(res, 400, { error: "请求体不是合法 JSON" });
          }
          if (typeof payload?.content !== "string") return json(res, 400, { error: "档案正文必须为字符串" });
          if (rel !== null && payload.path !== undefined && payload.path !== rel) {
            return json(res, 400, { error: "档案路径不一致" });
          }
          const path = rel ?? payload.path;
          if (!path || typeof path !== "string") return json(res, 400, { error: "缺少档案路径" });
          if (Buffer.byteLength(payload.content) > 1024 * 1024) throw new TooLarge("档案正文超过 1 MiB");
          if ((payload.target !== undefined || payload.previous !== undefined) && typeof payload.previous !== "string") throw new BadRequest("原文必须为字符串");
          const p = repos.getProjectByName(name);
          if (!p) return json(res, 404, { error: "项目未找到" });
          // Legacy single-path writes have no read snapshot. Never migrate a project on save.
          const expected = payload.target ?? (payload.previous === undefined ? fileTarget(p, path) : null);
          const verifyTarget = () => {
            const now = repos.getProjectByName(name);
            const cfg = now && readProjectFile(now);
            if (!now || !cfg || expected !== fileTarget(now, path) || expected !== fileTarget(p, path) ||
              cfg.archiveLocation !== now.archiveLocation || cfg.archiveRoot !== now.archiveRoot ||
              cfg.specFile !== now.specFile || cfg.name !== now.name) {
              throw new ArchiveConflictError("项目或档案位置已变化，请保留编辑后重新打开核对");
            }
          };
          try {
            const { staged } = new FeatureService(repos, p).saveArchiveFile(path, payload.content, payload.previous, verifyTarget);
            json(res, 200, { ok: true, path, staged });
          } catch (e) {
            json(res, e instanceof ArchiveConflictError ? 409 : 400, { error: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
      }

      json(res, 404, { error: "not found", route });
    } catch (e) {
      if (e instanceof BadRequest) return json(res, e instanceof TooLarge ? 413 : 400, { error: e.message });
      if (e instanceof IncompatibleSchemaError) return json(res, 409, schemaConflict(e.version));
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    } finally {
      db?.close();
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
