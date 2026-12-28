import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { TeamError, type TeamService } from "../services/teamService.js";

// Allowlist assets explicitly. Never use a request path to resolve a file.
const assets = new Map([
  ["/messages", ["messages.html", "text/html"]],
  ["/team-assets/messages.css", ["messages.css", "text/css"]],
  ["/team-assets/messages.js", ["messages.js", "text/javascript"]],
  ["/join", ["join.html", "text/html"]],
  ["/team-assets/team.css", ["team.css", "text/css"]],
  ["/team-assets/join.js", ["join.js", "text/javascript"]],
  ["/admin", ["admin.html", "text/html"]],
  ["/team-assets/admin.css", ["admin.css", "text/css"]],
  ["/team-assets/admin.js", ["admin.js", "text/javascript"]],
]);

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage, maxBytes: number) {
  const types = req.headersDistinct["content-type"];
  if (types?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i.test(types[0])
      || req.headers["content-encoding"] || Number(req.headers["content-length"]) > maxBytes) return;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown; }
  catch { return; }
}

const inviteRequest = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

// The listener already checked Host/Origin. Credential pages additionally require
// loopback or the explicitly configured HTTPS origin, even with a custom bind IP.
function pageOrigin(req: IncomingMessage, external?: URL) {
  const host = req.headers.host!.toLowerCase();
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)) {
    return external?.origin ?? new URL("http://" + host).origin;
  }
  if (external && (host === external.host || (!external.port && host === external.host + ":443"))) {
    return external.origin;
  }
}

async function adminRequest(req: IncomingMessage, res: ServerResponse, service: TeamService, origin: string) {
  const auth = req.headersDistinct.authorization;
  const token = auth?.length === 1 && /^Bearer +([A-Za-z0-9_-]{43})$/i.exec(auth[0])?.[1];
  if (!token) {
    res.setHeader("Connection", "close");
    return json(res, 401, { code: "unauthorized" });
  }
  const input = await body(req, req.url === "/admin/library" ? 256 * 1024 : req.url === "/admin/integrations" ? 128 * 1024 : 8192);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    res.setHeader("Connection", "close");
    return json(res, 400, { code: "invalid" });
  }
  try {
    if (req.url === "/admin/governance") return json(res, 200, service.adminGovernance(token, input));
    if (req.url === "/admin/library") return json(res, 200, service.adminLibrary(token, input));
    if (req.url === "/admin/workbench") return json(res, 200, service.adminWorkbench(token, input));
    if (req.url === "/admin/archives") return json(res, 200, service.adminArchives(token, input));
    if (req.url === "/admin/runs") return json(res, 200, service.adminRuns(token, input));
    if (req.url === "/admin/delivery") return json(res, 200, service.adminDelivery(token, input));
    if (req.url === "/admin/readiness") return json(res, 200, service.adminReadiness(token, input));
    if (req.url === "/admin/permissions") return json(res, 200, service.adminPermissions(token, input));
    if (req.url === "/admin/reports") return json(res, 200, service.adminReports(token, input));
    if (req.url === "/admin/data") return json(res, 200, service.adminOverview(token, input));
    if (req.url === "/admin/integrations") return json(res, 200, await service.adminIntegration(token, input));
    const result = service.adminAction(token, input);
    if ("invite" in result && result.invite) {
      const { code, ...invite } = result.invite;
      return json(res, 200, { ok: true, invite: { ...invite, url: origin + "/join#" + code } });
    }
    return json(res, 200, { ok: true });
  } catch (e) {
    const code = e instanceof TeamError ? e.code : "internal";
    // A generic 404 can also mean a missing route on a proxy or older server.
    if (req.url === "/admin/archives" && code === "not_found") {
      return json(res, 404, { code, resource: "archive" });
    }
    const status = { not_found: 404, upgrade_required: 409, capture_required: 409, review_required: 409, scope_required: 409, invalid: 400, unauthorized: 401, forbidden: 403, conflict: 409, locked: 423, unavailable: 502, internal: 500 };
    return json(res, status[code], { code });
  }
}

/** Team HTTP only. Local workspaces and the personal board are never mounted here. */
export async function handleTeamPage(req: IncomingMessage, res: ServerResponse, service: TeamService, external?: URL) {
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  const path = req.url ?? "";
  if (path === "/messages" || path === "/admin" || path.startsWith("/admin/") || path === "/join" || path.startsWith("/join/")) {
    const origin = pageOrigin(req, external);
    if (!origin) return json(res, 403, { code: "forbidden" });
    if (req.method === "POST" && [
      "/admin/workbench", "/admin/archives", "/admin/runs", "/admin/delivery", "/admin/readiness",
      "/admin/permissions", "/admin/reports", "/admin/library", "/admin/data", "/admin/action",
      "/admin/integrations", "/admin/governance",
    ].includes(path)) {
      return adminRequest(req, res, service, origin);
    }
  }
  const asset = assets.get(path);
  if (asset && req.method === "GET") {
    const data = readFileSync(new URL("../../templates/team/" + asset[0], import.meta.url));
    res.writeHead(200, { "Content-Type": asset[1] + "; charset=utf-8" });
    res.end(data);
    return;
  }
  if (req.method !== "POST" || (path !== "/join/preview" && path !== "/join/redeem")) {
    return json(res, 404, { code: "not_found" });
  }
  const input = inviteRequest.safeParse(await body(req, 1024));
  if (!input.success) {
    res.setHeader("Connection", "close");
    return json(res, 400, { code: "invalid" });
  }
  try {
    const { code } = input.data;
    return json(res, 200, path === "/join/preview" ? service.invitePreview(code) : service.inviteRedeem(code));
  } catch (e) {
    if (e instanceof TeamError && e.code !== "internal") return json(res, 400, { code: "unavailable" });
    return json(res, 500, { code: "internal" });
  }
}
