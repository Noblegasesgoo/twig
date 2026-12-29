import { execFile } from "node:child_process";
import { appendFileSync, writeFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startTeamServer } from "../src/mcp/teamServer.js";
import { TeamService } from "../src/services/teamService.js";
import { TeamRepositories } from "../src/storage/repositories.js";

const project = "shop", key = "refund", title = "退款核对", feature = { project, key };
const archive = ["--key", key], spec = ["--spec"];
const marker = "保留尾随空格 🌱  \r\n\r\n";
const names = { requirements: "需求与方案", contract: "功能契约", progress: "当前进度",
  decisions: "决策记录", sessions: "会话记录", checklist: "验收清单" };
let fixture: string, dir: string, root: string, store: string, url: string, editor: string, reader: string;
let team: TeamService, server: Awaited<ReturnType<typeof startTeamServer>>;

function cli(home: string, args: string[], token?: string, lease?: string) {
  return new Promise<{ code: number; out: string }>((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      env: { ...process.env, HOME: home, TWIG_HOME: join(home, "personal"),
        TWIG_TEAM_TOKEN: token, TWIG_TEAM_LEASE: lease },
      timeout: 20000, killSignal: "SIGKILL",
    }, (error, out, err) => {
      if (error && typeof error.code !== "number") return reject(error);
      for (const secret of [token, lease, marker.trim(), "fake-secret-value"]) {
        if (secret && (out + err).includes(secret)) return reject(new Error("命令输出泄露了凭证或文档正文"));
      }
      resolve({ code: error ? Number(error.code) : 0, out: out.trim() || err.trim() });
    });
  });
}

beforeAll(async () => {
  fixture = mkdtempSync(join(tmpdir(), "twig-import-source-"));
  const repo = join(fixture, "source");
  for (const args of [["init", "--no-agents-md"], ["update-status", "--key", key, "--title", title, "--status", "验证中"]]) {
    const result = await cli(fixture, [...args, "--root", repo]);
    expect(result.code, result.out).toBe(0);
  }
  appendFileSync(join(repo, "doc/development/features", key, "会话记录.md"), marker);
  appendFileSync(join(repo, "doc/development/通用开发工作流规范.md"), marker);
}, 45000);
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "twig-import-"));
  root = join(dir, "repo");
  // 模拟换机后只有随仓库提交的档案，没有原机器的个人库。
  cpSync(join(fixture, "source"), root, { recursive: true });
  store = join(dir, "server");
  team = new TeamService(store);
  editor = team.addMember("alice");
  reader = team.addMember("bob");
  for (const id of [project, "other"]) {
    team.addProject(id, id);
    team.grant(id, "alice", "editor");
    team.grant(id, "bob", "reader");
  }
  server = await startTeamServer(team, { port: 0 });
  url = "http://127.0.0.1:" + server.port + "/mcp";
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  team?.close();
  try { expect(existsSync(join(dir, "personal"))).toBe(false); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

function run(args: string[], token?: string, lease?: string, target = project, endpoint = url) {
  return cli(dir, ["team", "import", "--root", root, "--url", endpoint, "--project", target, ...args], token, lease);
}

async function success(args: string[], token?: string, lease?: string) {
  const { code, out } = await run(args, token, lease);
  expect(code, out).toBe(0);
  return JSON.parse(out);
}

async function plan(args: string[], endpoint = url) {
  const { code, out } = await run(args, undefined, undefined, project, endpoint);
  expect(code, out).toBe(0);
  const result = JSON.parse(out);
  const isSpec = args.includes("--spec");
  expect(result).toMatchObject({ project, url: endpoint, action: "preview", expectedRevision: 0,
    key: isSpec ? "workflow" : key, kind: isSpec ? "spec" : "archive", planHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const files = isSpec ? [{ document: "workflow", bytes: Buffer.byteLength(workflow()) }]
    : Object.entries(names).map(([field, name]) => ({ document: field, bytes: statSync(document(name)).size }));
  expect(result.files).toHaveLength(files.length);
  expect(result.files).toEqual(expect.arrayContaining(files));
  return [...args, "--apply", result.planHash];
}

function snapshot(path: string) {
  if (!existsSync(path)) return null;
  return readdirSync(path, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const file = join(path, name);
    return [name, statSync(file).isFile() ? readFileSync(file, "utf8") : null];
  });
}
const state = () => ({ files: snapshot(join(store, "records")), audit: snapshot(join(store, "audit")),
  changes: team.changes(reader, { project }) });
const records = () => readdirSync(join(store, "records")).map(name => JSON.parse(readFileSync(join(store, "records", name), "utf8")));
const document = (name: string) => join(root, "doc/development/features", key, name + ".md");
const workflow = () => readFileSync(join(root, "doc/development/通用开发工作流规范.md"), "utf8");

it("服务端预检期间本地资料改变，拒绝发送旧版档案和规范", async () => {
  const before = state(), read = team.featureContext.bind(team);
  vi.spyOn(team, "featureContext").mockImplementation((token, input) => {
    const context = read(token, input);
    appendFileSync(input.key === "workflow" ? join(root, "doc/development/通用开发工作流规范.md")
      : document("功能契约"), "预检期间编辑");
    return context;
  });
  for (const args of [archive, spec]) {
    const result = await run(await plan(args), editor);
    expect(result.code).toBe(1);
    expect(result.out).toContain("重新预览");
  }
  expect(state()).toEqual(before);
}, 45000);

it("离线预览无需成员令牌，确认后仅新建所选功能，六份原文与库、文件一致，重放不覆盖", async () => {
  const local = snapshot(root), before = state(), auth = vi.spyOn(team, "authenticate");
  const apply = await plan(archive);
  expect(auth).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
  const preflight = vi.spyOn(team, "featureContext");
  expect(await success(apply, editor)).toMatchObject({ action: "created", key });
  expect(preflight.mock.calls.map(([, input]) => input)).toEqual([feature]);
  const documents = Object.fromEntries(Object.entries(names).map(([field, name]) =>
    [field, readFileSync(document(name), "utf8")]));
  const imported = team.archiveRead(reader, feature);
  expect(imported).toMatchObject({ ...feature, title, status: "验证中", documents, author: "alice", revision: 1 });
  expect(team.archiveIndex(reader, { project }).spec).toBeNull();
  const db = new TeamRepositories(join(store, "team.db"));
  try {
    expect(records()).toEqual([db.archiveRecord(project, key, 1)]);
    expect(JSON.parse(records()[0].content)).toEqual({ title, status: "验证中", documents });
  } finally { db.close(); }
  const after = state();
  expect((await run(apply, editor)).code).toBe(1);
  expect(state()).toEqual(after);
  expect(snapshot(root)).toEqual(local);
}, 45000);

it("确认绑定源正文、目标项目和地址，任一改变都在连接前终止", async () => {
  const apply = await plan(archive), before = state(), auth = vi.spyOn(team, "authenticate");
  expect((await run(apply, editor, undefined, "other")).code).toBe(1);
  expect((await run(apply, editor, undefined, project, url.replace("127.0.0.1", "localhost"))).code).toBe(1);
  appendFileSync(document("功能契约"), "确认后有人修订了契约");
  expect((await run(apply, editor)).code).toBe(1);
  expect(auth).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
  expect(team.archiveIndex(reader, { project: "other" }).items).toEqual([]);
}, 50000);

it("个人正文含敏感值时拒绝预览，档案和规范都不发送", async () => {
  const before = state(), auth = vi.spyOn(team, "authenticate");
  appendFileSync(document("需求与方案"), "\napi_key=fake-secret-value");
  appendFileSync(join(root, "doc/development/通用开发工作流规范.md"), "\npassword=fake-secret-value");
  for (const args of [archive, spec]) expect((await run(args, editor)).code).toBe(1);
  expect(auth).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
}, 30000);

it("只读成员不能上传档案或规范，两种预检失败均不提交正文", async () => {
  const before = state(), write = vi.spyOn(team, "archiveWrite"), publish = vi.spyOn(team, "publish");
  for (const args of [archive, spec]) expect((await run(await plan(args), reader)).code).toBe(1);
  expect(write).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(state()).toEqual(before);
}, 50000);

it("同键任务要求持有人的有效租约，导入不改变任务，也不保存租约", async () => {
  team.taskWrite(editor, { ...feature, title, action: "create", expectedRevision: 0 });
  const { lease } = team.taskWrite(editor, { ...feature, action: "claim", expectedRevision: 1, session: "one" });
  const before = state(), apply = await plan(archive);
  expect((await run(apply, editor)).code).toBe(1);
  expect((await run(apply, editor, "a".repeat(43))).code).toBe(1);
  expect(state()).toEqual(before);
  expect(await success(apply, editor, lease)).toMatchObject({ action: "created", key });
  expect(team.featureContext(reader, feature)).toMatchObject({
    archive: { revision: 1 }, task: { owner: "alice", state: "active", revision: 2 },
  });
  expect(JSON.stringify(state())).not.toContain(lease!);
}, 50000);

it("无审核策略时只发布首版 workflow，不覆盖已有规范", async () => {
  const apply = await plan(spec);
  expect(await success(apply, editor)).toMatchObject({ action: "published", key: "workflow" });
  const page = team.archiveIndex(reader, { project });
  expect(page).toMatchObject({ items: [], spec: { key: "workflow", content: workflow(), revision: 1 } });
  expect(records()).toEqual([page.spec]);
  const after = state();
  expect((await run(apply, editor)).code).toBe(1);
  expect(state()).toEqual(after);
}, 45000);

it("预览后启用审核，确认只提交提案，管理员批准后读者才能看到规范", async () => {
  const apply = await plan(spec), admin = team.adminRotate();
  team.adminLibrary(admin, { project, action: "policy", requireScope: false, requireReview: true,
    standard: "先核对", repositories: [], overrides: [], expectedRevision: 0 });
  const result = await success(apply, editor);
  expect(result).toMatchObject({ action: "proposed", key: "workflow", revision: 1 });
  expect(team.archiveIndex(reader, { project }).spec).toBeNull();
  const page = team.adminLibrary(admin, { project, action: "list" }) as { proposals: { key: string }[] };
  expect(page.proposals).toMatchObject([{ key: result.proposalKey, author: "alice", draft: {
    key: "workflow", content: workflow(), expectedRevision: 0, pending: true,
  } }]);
  expect(records().filter(row => row.kind === "proposal")).toHaveLength(1);
  team.adminLibrary(admin, { project, action: "review", key: page.proposals[0].key,
    approve: true, expectedRevision: 1, policyRevision: 1 });
  const published = team.archiveIndex(reader, { project }).spec;
  expect(published).toMatchObject({ key: "workflow", content: workflow(), revision: 1 });
  expect(records().filter(row => row.kind === "spec")).toEqual([published]);
}, 30000);

it("预检后另一编辑抢先创建，首版校验阻止覆盖，不会用新版本自动重试", async () => {
  const peer = team.addMember("peer");
  team.grant(project, "peer", "editor");
  const read = team.featureContext.bind(team), write = team.archiveWrite.bind(team);
  vi.spyOn(team, "featureContext").mockImplementationOnce((token, input) => {
    const context = read(token, input);
    write(peer, { ...feature, title: "他人新建", expectedRevision: 0 });
    return context;
  });
  const attempts = vi.spyOn(team, "archiveWrite");
  expect((await run(await plan(archive), editor)).code).toBe(1);
  expect(attempts).toHaveBeenCalledTimes(1);
  expect(attempts.mock.calls[0][1].expectedRevision).toBe(0);
  expect(team.archiveRead(reader, feature)).toMatchObject({ author: "peer", title: "他人新建", revision: 1 });
  expect(records()).toHaveLength(1);
  expect(JSON.stringify(state())).not.toContain(marker.trim());
}, 30000);

it("服务端已写入但回执正文不符，提示先核对，既不回显正文也不重试", async () => {
  const write = team.archiveWrite.bind(team);
  const attempts = vi.spyOn(team, "archiveWrite").mockImplementationOnce((token, input) => {
    const row = write(token, input);
    return { ...row, documents: { ...row.documents, progress: "错误回执" } };
  });
  const result = await run(await plan(archive), editor);
  expect(result).toMatchObject({ code: 1, out: expect.stringMatching(/勿直接重试/) });
  expect(attempts).toHaveBeenCalledTimes(1);
  expect(team.archiveRead(reader, feature).documents.sessions).toContain(marker);
  expect(records()).toHaveLength(1);
}, 30000);

it("提案已提交但 HTTP 连接中断，提示先核对且不会重复提交", async () => {
  const admin = team.adminRotate();
  team.adminLibrary(admin, { project, action: "policy", requireScope: false, requireReview: true,
    standard: "先核对", repositories: [], overrides: [], expectedRevision: 0 });
  const attempts = vi.spyOn(team, "propose");
  // 转发至真实 MCP；只在首个提案已经处理完成后丢弃回包。
  const proxy = createServer((req, res) => {
    const upstream = request(url, { method: req.method, headers: { ...req.headers, host: new URL(url).host } }, reply => {
      if (attempts.mock.calls.length === 1) {
        reply.resume();
        res.destroy();
        return;
      }
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("缺少代理端口");
    const endpoint = "http://127.0.0.1:" + address.port + "/mcp";
    const result = await run(await plan(spec, endpoint), editor, undefined, project, endpoint);
    expect(result).toMatchObject({ code: 1, out: expect.stringMatching(/勿直接重试/) });
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(team.archiveIndex(reader, { project }).spec).toBeNull();
    const drafts = records().filter(row => row.kind === "proposal");
    expect(drafts).toHaveLength(1);
    expect(JSON.parse(drafts[0].content).content).toEqual(workflow());
  } finally { await new Promise<void>(resolve => proxy.close(() => resolve())); }
}, 30000);

it("导入 BOM、CRLF 后 write 和 patch 对齐进度页首、索引和档案", async () => {
  const text = "\uFEFF# 当前进度\r\n\r\n- 当前状态：验证中\r\n\r\n## 历史\r\n- 当前状态：验证中\r\n";
  writeFileSync(document("当前进度"), text);
  await success(await plan(archive), editor);
  team.archiveWrite(editor, { ...feature, expectedRevision: 1, status: "已完成" });
  const verify = (status: string, revision: number) => {
    const progress = text.replace("验证中", status);
    expect(team.archiveRead(reader, feature)).toMatchObject({ revision, status, documents: { progress } });
    const record = records().find(row => row.revision === revision);
    expect(JSON.parse(record.content)).toMatchObject({ status, documents: { progress } });
  };
  verify("已完成", 2);
  expect(() => team.archivePatch(editor, { ...feature, expectedRevision: 2, status: "验证中", operations: [
    { op: "replace", document: "progress", before: "已完成", after: "不一致" },
  ] })).toThrow(expect.objectContaining({ code: "invalid" }));
  team.archivePatch(editor, { ...feature, expectedRevision: 2, status: "验证中", operations: [
    { op: "append", document: "sessions", text: "重新验证" },
  ] });
  verify("验证中", 3);
}, 30000);
