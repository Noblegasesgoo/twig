import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FEATURE_STATUSES } from "../src/domain/types.js";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";

const project = "shop", key = "Orders/退款 🌱 ", feature = { project, key };
const index = { project, action: "index" }, detail = { ...feature, action: "detail" };
const create = { ...feature, title: "退款试算", expectedRevision: 0 };
let dir: string, origin: string, admin: string, editor: string, reader: string;
let service: TeamService, server: Awaited<ReturnType<typeof startTeamServer>>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-admin-archives-"));
  service = new TeamService(dir);
  admin = service.adminRotate();
  editor = service.addMember("alice");
  reader = service.addMember("bob");
  for (const id of [project, "other"]) {
    service.addProject(id, id);
    service.grant(id, "alice", "editor");
  }
  service.grant(project, "bob", "reader");
  server = await startTeamServer(service, { port: 0 });
  origin = "http://127.0.0.1:" + server.port;
});

afterEach(async () => {
  await server.close();
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

function post(input: object, token = admin, from = origin) {
  return fetch(origin + "/admin/archives", {
    method: "POST", body: JSON.stringify(input),
    headers: { Origin: from, "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
  });
}

async function read(input: object, status = 200, token = admin) {
  const response = await post(input, token);
  expect(response.status, JSON.stringify(input)).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json();
}

it("仅接受同源管理员 POST，读者和编辑均无权使用，轮换及撤销即时生效", async () => {
  service.archiveWrite(editor, create);
  const missingRoute = await fetch(origin + "/admin/archives", { headers: { Authorization: "Bearer " + admin } });
  expect(missingRoute.status).toBe(404);
  expect(await missingRoute.json()).toEqual({ code: "not_found" });
  for (const input of [index, detail]) {
    expect((await post(input, admin, "https://other.example")).status).toBe(403);
    for (const token of ["", reader, editor]) {
      expect(await read(input, 401, token)).toEqual({ code: "unauthorized" });
      expect(() => service.adminArchives(token, input)).toThrow(expect.objectContaining({ code: "unauthorized" }));
    }
  }
  const fresh = service.adminRotate();
  expect(await read(detail, 401)).toEqual({ code: "unauthorized" });
  expect(await read(detail, 200, fresh)).toMatchObject({ archive: { key } });
  service.adminRevoke();
  expect(await read(index, 401, fresh)).toEqual({ code: "unauthorized" });
});

it("严格区分索引和详情，拒绝写操作，缺失版本不回退，查询不改变档案、审计或公开游标", async () => {
  const first = service.archiveWrite(editor, create);
  const state = () => ({
    files: ["records", "audit"].map(folder => readdirSync(join(dir, folder)).sort().map(name =>
      [name, readFileSync(join(dir, folder, name), "utf8")])),
    audit: service.adminOverview(admin, { project }).audit,
    changes: service.changes(reader, { project }),
    archive: service.archiveRead(reader, feature),
  });
  const before = state();
  for (const input of [
    {}, { project }, { ...index, project: "missing" }, { ...detail, project: "missing" },
    { ...create, action: "write" }, { ...index, key }, { ...index, limit: 1 }, { ...index, before: 1 },
    { ...index, q: " " }, { ...index, q: "x".repeat(129) }, { ...index, status: "未知" },
    { ...index, offset: -1 }, { ...index, offset: "0" }, { ...index, offset: 0.5 },
    { ...detail, key: " " }, { ...detail, offset: 0 }, { ...detail, status: "开发中" }, { ...detail, q: "退款" },
    { ...detail, documents: { sessions: "篡改" } }, { ...detail, expectedRevision: 1 }, { ...detail, path: dir },
    { ...detail, compareRevision: 1 }, { ...detail, revision: 1, compareRevision: 1 },
    ...["revision", "compareRevision", "before"].flatMap(field =>
      [0, -1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1].map(value => ({ ...detail, [field]: value }))),
  ]) expect(await read(input, 400)).toEqual({ code: "invalid" });
  for (const extra of [{ key: key.trimEnd() }, { project: "other" }, { revision: 2 }, { compareRevision: 2 }]) {
    expect(await read({ ...detail, ...extra }, 404)).toEqual({ code: "not_found", resource: "archive" });
  }
  expect(await read(index)).toMatchObject({ items: [{ key, revision: 1 }] });
  expect(await read({ ...detail, before: 1 })).toMatchObject({ archive: first, history: { items: [], nextBefore: null } });
  expect(state()).toEqual(before);
});

it("按最新标题、键和状态联合过滤，跨批次后再分页，旧标题、正文和其他项目不参与搜索", async () => {
  expect(await read(index)).toEqual({ project, asOf: expect.any(String), spec: null, items: [], nextOffset: null });
  service.archiveWrite(editor, { ...create, project: "other", title: "Café %_", status: "验证中" });
  service.archiveWrite(editor, { ...create, title: "旧标题", status: "阻塞", documents: { contract: "仅正文" } });
  service.archiveWrite(editor, { ...feature, title: "Café %_", expectedRevision: 1, status: "验证中" });
  for (const q of ["旧标题", "仅正文", "CAFE"]) expect((await read({ ...index, q })).items).toEqual([]);
  expect((await read({ ...index, status: "阻塞" })).items).toEqual([]);
  expect((await read({ ...index, q: " orders/退 " })).items).toMatchObject([{ key, revision: 2 }]);
  const query = { ...index, q: " CAFÉ %_ ", status: "验证中" };
  // 前 128 个键里含干扰项和部分命中，余下命中需跨过内部分批边界才能读到。
  const keys = [key];
  for (let i = 0; i < 130; i++) {
    const name = "row-" + String(i).padStart(3, "0");
    const match = i >= 110;
    if (match) keys.push(name);
    service.archiveWrite(editor, { ...create, key: name, title: match ? "Café %_" : "Café abc", status: "验证中" });
  }
  service.archiveWrite(editor, { ...create, key: "z", title: "Café %_", status: "待确认" });
  const first = await read(query);
  expect(first.nextOffset).toBe(20);
  expect(first.items.map((row: { key: string }) => row.key)).toEqual(keys.slice(0, 20));
  expect(await read({ ...query, offset: first.nextOffset })).toMatchObject({ items: [{ key: keys[20] }], nextOffset: null });
  expect(await read({ ...query, offset: 21 })).toMatchObject({ items: [], nextOffset: null });
  expect(await read(index)).toEqual({ ...service.archiveIndex(reader, { project, limit: 20 }), asOf: expect.any(String) });
  for (const status of FEATURE_STATUSES) {
    expect(() => service.adminArchives(admin, { ...index, status })).not.toThrow();
  }
}, 15000);

it("规范、六件套和变动字段与远程 MCP 一致，插入新修订后仍能按原游标翻页和双向比较", async () => {
  const workflow = { project, kind: "spec", key: "workflow", expectedRevision: 0, content: "逐项验收" } as const;
  const spec = service.publish(editor, workflow);
  service.publish(editor, { ...workflow, project: "other", content: "其他项目规范" });
  service.publish(editor, { ...workflow, key: "private", content: "非工作流规范" });
  service.archiveWrite(editor, { ...create, project: "other", title: "其他项目档案" });
  const documents = {
    requirements: "# 需求\r\n\r\n退款 🌱\r\n", contract: "# 契约\n按分计算", progress: "# 进度\n- 当前状态：待澄清",
    decisions: "# 决策\n保留 <em>原文</em>", sessions: "首轮\n", checklist: "- [ ] 核对金额\n",
  };
  const first = service.archiveWrite(editor, { ...create, documents });
  for (let expectedRevision = 1; expectedRevision < 12; expectedRevision++) {
    service.archiveWrite(editor, { ...feature, expectedRevision, documents: { sessions: "续写 " + expectedRevision } });
  }
  const client = new Client({ name: "archive-reader", version: "1" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBeFalsy();
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + reader } },
    }));
    const page = await read(index);
    expect(page).toEqual({ ...await call("team_archive_index", { project }), asOf: expect.any(String) });
    expect(page.spec).toEqual(spec);
    expect(page.items[0]).not.toHaveProperty("documents");
    const current = await read({ ...detail, compareRevision: 1 });
    expect(current).toEqual({ project, asOf: expect.any(String), latestRevision: 12,
      archive: await call("team_archive_read", feature), compare: await call("team_archive_read", { ...feature, revision: 1 }),
      history: await call("team_archive_history", feature) });
    expect(current.compare.documents).toEqual(documents);
    expect(current.history.items).toHaveLength(10);
    expect(current.history.items[9]).toMatchObject({ revision: 3, changed: ["sessions"] });
    expect(current.history.nextBefore).toBe(3);
    service.archiveWrite(editor, { ...feature, expectedRevision: 12, status: "开发中" });
    const before = current.history.nextBefore;
    const older = await read({ ...detail, revision: 1, compareRevision: 12, before });
    expect(older).toEqual({ project, asOf: expect.any(String), latestRevision: 13, archive: first, compare: current.archive,
      history: await call("team_archive_history", { ...feature, before }) });
    expect(older.history).toMatchObject({ items: [{ revision: 2 }, { revision: 1 }], nextBefore: null });
    expect(await read(detail)).toMatchObject({ archive: { revision: 13 }, compare: null, latestRevision: 13 });
  } finally { await client.close(); }
});
