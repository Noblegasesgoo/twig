import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { TeamRepositories } from "../src/storage/repositories.js";
import { sourceCatalog, sourcePreview } from "../src/storage/businessSource.js";

// Keep validateSource real. Neither driver may open an external connection.
vi.mock("../src/storage/businessSource.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/storage/businessSource.js")>(),
  sourceCatalog: vi.fn(), sourcePreview: vi.fn(),
}));

const master = Buffer.alloc(32, 42).toString("base64url");
const project = "atlas";
const secret = { action: "secret.create", name: "云平台", platform: "example", type: "secret_key", value: "fake-platform-value" };
const source = {
  action: "source.create", name: "商品库", project, engine: "postgresql", host: "store.invalid", port: 5432,
  database: "warehouse", schema: "public", user: "inventory_reader", tls: "verify-full", value: "fake-db-password",
};
const replacement = "fake-rotated-credential";
const catalog = [{ table: "products", columns: ["title", "cost"] }, { table: "vendors", columns: ["name"] }];
const grant = { table: "products", columns: ["title"] };
const preview = { columns: grant.columns, rows: [["sample-business-row"]] };
const driverError = new Error(source.host + "/" + source.user + ":" + source.value + " driver-detail");
const mask = "••••••••";

let dir: string, admin: string, reader: string, editor: string;
let service: TeamService, db: TeamRepositories;
let server: Awaited<ReturnType<typeof startTeamServer>>;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-integrations-")));
  vi.stubEnv("TWIG_HOME", join(dir, "home"));
  vi.stubEnv("TWIG_TEAM_MASTER_KEY", master);
  vi.stubEnv("TWIG_TEAM_SOURCE_ALLOW", "STORE.invalid:5432");
  vi.mocked(sourceCatalog).mockReset().mockResolvedValue(catalog);
  vi.mocked(sourcePreview).mockReset().mockResolvedValue(preview);
  service = new TeamService(dir);
  db = new TeamRepositories(join(dir, "team.db"));
  admin = service.adminRotate();
  reader = service.addMember("reader");
  editor = service.addMember("editor");
  service.addProject(project, "示例");
  service.addProject("other", "其他");
  service.grant(project, "reader", "reader");
  service.grant(project, "editor", "editor");
  service.grant("other", "editor", "editor");
  server = await startTeamServer(service, { port: 0 });
});

function checkRedacted(text: string) {
  for (const value of [master, secret.value, source.value, replacement, admin, reader, editor, "driver-detail"]) {
    expect(text).not.toContain(value);
  }
}

afterEach(async () => {
  try {
    await server.close();
    const files = readdirSync(join(dir, "audit")).map(file =>
      JSON.parse(readFileSync(join(dir, "audit", file), "utf8"))).sort((a, b) => b.id - a.id);
    expect(files).toEqual(db.audit({}, 100));
    const audit = JSON.stringify(files);
    const data = readFileSync(join(dir, "team.db"), "latin1");
    for (const text of [audit, data]) {
      checkRedacted(text);
      expect(text).not.toContain(preview.rows[0][0]);
    }
    for (const field of [source.host, source.user, secret.platform, grant.table]) expect(audit).not.toContain(field);
  } finally {
    db.close();
    service.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function post(path: string, input: object, token: string, status: number) {
  const res = await fetch("http://127.0.0.1:" + server.port + path, {
    method: "POST", body: JSON.stringify(input),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  });
  const text = await res.text();
  checkRedacted(text);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.status).toBe(status);
  return JSON.parse(text);
}

const manage = (input: object, status = 200, token = admin) => post("/admin/integrations", input, token, status);
const list = () => manage({ action: "list" });
const stored = (id: string) => JSON.parse(db.integration(id)!);
const audit = (id: string) => db.audit({}, 100).filter(entry => entry.target === id).reverse();

async function tool(name: string, args: object, error?: string, token = reader) {
  const { result } = await post("/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }, token, 200);
  for (const field of [source.host, source.user, source.database, secret.platform, "sealed"]) {
    expect(JSON.stringify(result)).not.toContain(field);
  }
  expect(result.isError).toBe(!!error);
  const data = JSON.parse(result.content[0].text);
  if (error) {
    expect(data).toMatchObject({ code: error });
    expect(JSON.stringify(result)).not.toContain(preview.rows[0][0]);
  }
  return data;
}

async function createSource(authorize = true) {
  expect(await manage(source)).toEqual({ ok: true });
  const { id } = (await list()).items[0];
  if (authorize) expect(await manage({ action: "authorize", id, expectedRevision: 1, tables: [grant] })).toEqual({ ok: true });
  return id as string;
}

it.each(["secret_key", "token"])("管理员管理 %s，列表只给固定掩码，撤销清除密文且不可复用", async type => {
  for (const token of [reader, editor]) {
    expect(await manage(secret, 401, token)).toEqual({ code: "unauthorized" });
    expect(await manage({ action: "list" }, 401, token)).toEqual({ code: "unauthorized" });
  }
  expect(await manage({ ...secret, extra: secret.value }, 400)).toEqual({ code: "invalid" });
  expect(await manage({ ...secret, type })).toEqual({ ok: true });
  const state = await list();
  expect(state).toMatchObject({ backend: "sqlite", vault: "ready", items: [
    { kind: "secret", type, platform: secret.platform, name: secret.name, mask, revision: 1, status: "active" },
  ] });
  const { id } = state.items[0];
  const initial = stored(id);
  expect(initial.sealed).toEqual(expect.any(String));
  expect(state.items).toEqual([{ ...initial.item, mask }]);
  expect(await tool("team_sources", { project })).toEqual([]);
  await tool("team_source_preview", { project, source: id, ...grant }, "forbidden");
  const rotate = { action: "rotate", id, expectedRevision: 1, value: replacement };
  expect(await manage(rotate)).toEqual({ ok: true });
  expect(await manage(rotate, 409)).toEqual({ code: "conflict" });
  expect(stored(id).sealed).not.toBe(initial.sealed);
  expect((await list()).vault).toBe("ready");
  expect((await list()).items).toEqual([{ ...stored(id).item, mask }]);
  expect(await manage({ action: "revoke", id, expectedRevision: 2 })).toEqual({ ok: true });
  expect(stored(id)).toMatchObject({ item: { revision: 3, status: "revoked" }, sealed: null });
  expect(await manage({ ...rotate, expectedRevision: 3 }, 409)).toEqual({ code: "conflict" });
  expect(audit(id)).toMatchObject(["create", "rotate", "revoke"].map((op, i) =>
    ({ actor: "@admin", action: "secret." + op, revision: i + 1 })));
});

it("主密钥缺失、格式错误、冲突或不匹配时拒绝写入，恢复密钥文件后能访问原数据", async () => {
  const file = join(dir, "master");
  writeFileSync(file, master + "\n", { mode: 0o600 });
  vi.stubEnv("TWIG_TEAM_MASTER_KEY", undefined);
  expect(await manage(source, 423)).toEqual({ code: "locked" });
  expect(db.integrations()).toEqual([]);
  vi.stubEnv("TWIG_TEAM_MASTER_KEY", master);
  const id = await createSource();
  const before = stored(id);
  for (const key of [undefined, "bad", Buffer.alloc(32, 43).toString("base64url"), master]) {
    vi.stubEnv("TWIG_TEAM_MASTER_KEY", key);
    vi.stubEnv("TWIG_TEAM_MASTER_KEY_FILE", key === master ? file : undefined);
    expect((await list()).vault).toBe("locked");
    expect(await manage(secret, 423)).toEqual({ code: "locked" });
    expect(await manage({ action: "rotate", id, expectedRevision: 2, value: replacement }, 423)).toEqual({ code: "locked" });
    await tool("team_sources", { project }, "locked");
    await tool("team_source_preview", { project, source: id, ...grant }, "locked");
  }
  expect(sourcePreview).not.toHaveBeenCalled();
  expect(stored(id)).toEqual(before);
  vi.stubEnv("TWIG_TEAM_MASTER_KEY", undefined);
  expect((await list()).vault).toBe("ready");
  expect(await tool("team_source_preview", { project, source: id, ...grant })).toEqual(preview);
});

it.each(["密文", "列授权"])("非首条记录的%s被改动后锁定写入和对应项目，禁止连接", async change => {
  await createSource();
  await manage(source);
  const pending = db.integrations().map(raw => JSON.parse(raw)).find(r => !r.item.tables.length);
  await manage({ action: "authorize", id: pending.item.id, expectedRevision: 1, tables: [grant] });
  const row = JSON.parse(db.integrations()[1]);
  const id = row.item.id;
  if (change === "密文") {
    const bytes = Buffer.from(row.sealed, "base64url");
    bytes[bytes.length - 1] ^= 1;
    row.sealed = bytes.toString("base64url");
  } else row.item.tables[0].columns.push("cost");
  expect(db.putIntegration(id, JSON.stringify(row), 2)).toBe(true);
  expect((await list()).vault).toBe("locked");
  expect(await manage(secret, 423)).toEqual({ code: "locked" });
  await tool("team_sources", { project }, "locked");
  await tool("team_source_preview", { project, source: id, ...grant }, "locked");
  expect(await tool("team_sources", { project: "other" }, undefined, editor)).toEqual([]);
  expect(sourcePreview).not.toHaveBeenCalled();
});

it("目录只供管理员选择，读者和编辑只能预览本项目明确授权的列，离线可清空授权", async () => {
  expect(await manage({ ...source, port: 5433 }, 403)).toEqual({ code: "forbidden" });
  expect(await manage({ ...source, schema: "pg_catalog" }, 400)).toEqual({ code: "invalid" });
  expect(await manage({ ...source, project: "absent" }, 400)).toEqual({ code: "invalid" });
  const id = await createSource(false);
  const query = { project, source: id, ...grant };
  const ref = { id, expectedRevision: 1 };
  const authorize = { action: "authorize", ...ref, tables: [grant] };
  expect((await list()).items).toEqual([{ ...stored(id).item, mask }]);
  expect(await tool("team_sources", { project })).toEqual([]);
  await tool("team_source_preview", query, "forbidden");
  expect(await manage(authorize, 401, editor)).toEqual({ code: "unauthorized" });
  expect(sourceCatalog).not.toHaveBeenCalled();
  expect(await manage({ action: "catalog", ...ref })).toEqual({ tables: catalog });
  expect(sourceCatalog).toHaveBeenCalledWith(expect.objectContaining({ id }), source.value);
  expect(await manage({ ...authorize, tables: [{ ...grant, columns: ["missing"] }] }, 403)).toEqual({ code: "forbidden" });
  expect(await manage({ ...authorize, tables: [grant, grant] }, 400)).toEqual({ code: "invalid" });
  expect(await manage(authorize)).toEqual({ ok: true });
  await tool("team_sources", { project: "other" }, "forbidden");
  expect(await tool("team_sources", { project: "other" }, undefined, editor)).toEqual([]);
  await tool("team_source_preview", { ...query, project: "other" }, "forbidden", editor);
  await tool("team_source_preview", { ...query, ...catalog[1] }, "forbidden");
  await tool("team_source_preview", { ...query, columns: ["title", "cost"] }, "forbidden");
  for (const bad of [{ limit: 0 }, { limit: 21 }, { sql: "SELECT 1" }, { columns: ["title", "title"] }]) {
    await tool("team_source_preview", { ...query, ...bad }, "invalid");
  }
  expect(sourcePreview).not.toHaveBeenCalled();
  expect(await tool("team_sources", { project })).toEqual([{ id, name: source.name, tables: [grant] }]);
  expect(await tool("team_source_preview", query)).toEqual(preview);
  expect(sourcePreview).toHaveBeenCalledWith(expect.objectContaining({ id }), source.value, grant.table, grant.columns, 10);
  expect(await manage({ action: "rotate", id, expectedRevision: 2, value: replacement })).toEqual({ ok: true });
  expect(await tool("team_source_preview", { ...query, limit: 20 }, undefined, editor)).toEqual(preview);
  expect(sourcePreview).toHaveBeenLastCalledWith(expect.objectContaining({ id }), replacement, grant.table, grant.columns, 20);

  vi.stubEnv("TWIG_TEAM_SOURCE_ALLOW", "");
  await tool("team_source_preview", query, "forbidden");
  vi.mocked(sourceCatalog).mockClear().mockRejectedValue(driverError);
  expect(await manage({ ...authorize, expectedRevision: 3, tables: [] })).toEqual({ ok: true });
  expect(sourceCatalog).not.toHaveBeenCalled();
  vi.stubEnv("TWIG_TEAM_SOURCE_ALLOW", "store.invalid:5432");
  expect(await tool("team_sources", { project })).toEqual([]);
  await tool("team_source_preview", query, "forbidden");
  expect(sourcePreview).toHaveBeenCalledTimes(2);
  expect(audit(id)).toMatchObject([
    { action: "source.create", revision: 1 }, { action: "source.catalog", revision: 1 },
    { action: "source.authorize", revision: 2 }, { action: "source.read", actor: "reader", project, revision: 2 },
    { action: "source.rotate", revision: 3 }, { action: "source.read", actor: "editor", project, revision: 3 },
    { action: "source.authorize", revision: 4 },
  ]);
});

it("外部驱动错误脱敏，审计发布失败时回滚轮换且不返回业务行", async () => {
  const id = await createSource();
  const before = stored(id);
  const query = { project, source: id, ...grant };
  vi.mocked(sourceCatalog).mockRejectedValueOnce(driverError);
  vi.mocked(sourcePreview).mockRejectedValueOnce(driverError);
  expect(await manage({ action: "catalog", id, expectedRevision: 2 }, 502)).toEqual({ code: "unavailable" });
  await tool("team_source_preview", query, "unavailable");
  const publish = StagedFiles.prototype.publish;
  vi.spyOn(StagedFiles.prototype, "publish").mockImplementation(function(this: StagedFiles) {
    publish.call(this);
    throw driverError;
  });
  expect(await manage({ action: "rotate", id, expectedRevision: 2, value: replacement }, 500)).toEqual({ code: "internal" });
  expect(stored(id)).toEqual(before);
  await tool("team_source_preview", query, "internal");
  expect(audit(id).map(e => e.action)).toEqual(["source.create", "source.authorize"]);
});

it.each([
  ["ungrant", "forbidden"], ["rotate", "conflict"], ["revoke", "forbidden"], ["member", "unauthorized"],
  ["authorize", "forbidden"], ["deny", "forbidden"], ["deny-reset", "conflict"],
  ["regrant", "conflict"], ["role-cycle", "conflict"],
])("查询途中 %s，丢弃已取回的业务行且不记成功审计", async (action, error) => {
  const id = await createSource();
  vi.mocked(sourcePreview).mockImplementationOnce(async () => {
    if (action === "ungrant") service.ungrant(project, "reader");
    else if (action === "regrant" || action === "role-cycle") {
      const peer = new TeamService(dir);
      try {
        if (action === "regrant") peer.ungrant(project, "reader");
        else peer.grant(project, "reader", "editor");
        peer.grant(project, "reader", "reader");
      } finally { peer.close(); }
    } else if (action === "deny" || action === "deny-reset") {
      const scope = { project, member: "reader" };
      service.hostPermissions({ ...scope, action: "update", expectedRevision: 0, denied: ["sources"] });
      if (action === "deny-reset") service.hostPermissions({ ...scope, action: "reset", expectedRevision: 1 });
    } else if (action === "member") service.rotate("reader");
    else if (action === "authorize") await manage({ action, id, expectedRevision: 2, tables: [] });
    else await manage({ action, id, expectedRevision: 2, ...(action === "rotate" && { value: replacement }) });
    return preview;
  });
  await tool("team_source_preview", { project, source: id, ...grant }, error);
  expect(sourcePreview).toHaveBeenCalledOnce();
  expect(audit(id).some(e => e.action === "source.read")).toBe(false);
  if (action === "revoke") {
    expect(stored(id)).toMatchObject({ sealed: null, item: { status: "revoked", tables: [] } });
    expect(await tool("team_sources", { project })).toEqual([]);
    expect(audit(id).at(-1)).toMatchObject({ action: "source.revoke", revision: 3 });
  }
});

it("目录返回前复核管理员身份和版本，旧目录无法覆盖并发轮换", async () => {
  const id = await createSource(false);
  const ref = { id, expectedRevision: 1 };
  vi.mocked(sourceCatalog).mockImplementationOnce(async () => {
    admin = service.adminRotate();
    return catalog;
  });
  expect(await manage({ action: "catalog", ...ref }, 401)).toEqual({ code: "unauthorized" });
  vi.mocked(sourceCatalog).mockImplementationOnce(async () => {
    await manage({ action: "rotate", ...ref, value: replacement });
    return catalog;
  });
  expect(await manage({ action: "authorize", ...ref, tables: [grant] }, 409)).toEqual({ code: "conflict" });
  expect(stored(id).item).toMatchObject({ tables: [], revision: 2 });
  expect(audit(id).map(e => e.action)).toEqual(["source.create", "source.rotate"]);
});

it("同一成员在另一项目的授权变动、同项目其他成员的变化不影响当前预览", async () => {
  const id = await createSource();
  vi.mocked(sourcePreview).mockImplementationOnce(async () => {
    service.grant("other", "reader", "editor");
    service.grant(project, "editor", "reader");
    return preview;
  });
  expect(await tool("team_source_preview", { project, source: id, ...grant })).toEqual(preview);
  expect(audit(id).at(-1)).toMatchObject({ actor: "reader", action: "source.read" });
});
