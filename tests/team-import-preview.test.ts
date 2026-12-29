import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchiveService } from "../src/services/archiveService.js";
import { importToTeam } from "../src/services/teamImport.js";

let root: string, archive: ArchiveService;
const key = "cart", project = "shop", url = "https://team.example.org/mcp";
const feature = () => importToTeam({ root, key, project, url });
const spec = () => importToTeam({ root, spec: true, project, url });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-preview-")));
  vi.stubEnv("TWIG_HOME", join(root, "unused"));
  vi.stubEnv("TWIG_TEAM_TOKEN", undefined);
  vi.stubEnv("TWIG_TEAM_LEASE", undefined);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("预览不应联网")));
  writeFileSync(join(root, ".twig.json"), "{}");
  archive = new ArchiveService({ rootPath: root, name: "test", id: 0, createdAt: "",
    specFile: "doc/development/通用开发工作流规范.md", archiveRoot: "doc/development", archiveLocation: "project" });
  archive.initFeature(key, "购物车", { state: { status: "验证中", mainSession: "甲" }, stage: false });
});

afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(join(root, "unused"))).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it("必须选择且只选择一个来源，非法地址及空确认都不触网", async () => {
  const args = { root, project, url };
  await expect(importToTeam(args)).rejects.toThrow(/只选/);
  await expect(importToTeam({ ...args, key, spec: true })).rejects.toThrow(/只选/);
  await expect(importToTeam({ ...args, key, url: "http://outside.example.com" })).rejects.toThrow();
  await expect(importToTeam({ ...args, key, apply: "" })).rejects.toThrow(/摘要/);
});

it("按 UTF-16 校验单篇上限，预览字节数按 UTF-8 计算", async () => {
  writeFileSync(archive.specPath, "🌱".repeat(8192));
  expect(await spec()).toMatchObject({ files: [{ document: "workflow", bytes: 32768 }] });
  writeFileSync(archive.specPath, "🌱".repeat(8192) + "x");
  await expect(spec()).rejects.toThrow(/16384/);
  const contract = join(archive.featureDir(key), "功能契约.md");
  writeFileSync(contract, "字".repeat(32768));
  expect(await feature()).toMatchObject({ action: "preview" });
  writeFileSync(contract, "🌱".repeat(16384) + "x");
  await expect(feature()).rejects.toThrow(/32768/);
});

it("合并请求按 JSON 转义后的字节数限制，不把六件拆开写入", async () => {
  for (const file of ["需求与方案.md", "会话记录.md"]) {
    writeFileSync(join(archive.featureDir(key), file), '"'.repeat(32768));
  }
  await expect(feature()).rejects.toThrow(/请求过大/);
});

it("已知的内联主密钥即使紧邻其他字符也会拦截", async () => {
  const secret = Buffer.alloc(32, 23).toString("base64url");
  vi.stubEnv("TWIG_TEAM_MASTER_KEY", secret);
  writeFileSync(archive.specPath, "prefix" + secret + "suffix");
  await expect(spec()).rejects.toThrow(/疑似含凭据/);
});

it("错误仅指明敏感资料所在字段，确认时再次过滤当前凭据", async () => {
  const token = "x".repeat(43);
  writeFileSync(join(archive.featureDir(key), "会话记录.md"), "prefix" + token + "suffix");
  const plan = await feature();
  if (!("planHash" in plan)) throw new Error("预览未生成确认摘要");
  expect(JSON.stringify(plan)).not.toContain(token);
  vi.stubEnv("TWIG_TEAM_TOKEN", token);
  await expect(importToTeam({ root, key, project, url, apply: plan.planHash })).rejects.toThrow(/^sessions 疑似含凭据/);
});

it("规范、开发索引或六份档案仍有冲突标记时，离线预览拒绝生成确认摘要", async () => {
  const conflict = "\uFEFF<<<<<<< local\r\nA\r\n=======\r\nB\r\n>>>>>>> template\r\n";
  writeFileSync(archive.specPath, conflict);
  await expect(spec()).rejects.toThrow(/冲突/);
  const contract = join(archive.featureDir(key), "功能契约.md");
  writeFileSync(contract, "# 契约\n" + conflict.slice(1));
  await expect(feature()).rejects.toThrow(/冲突/);
  writeFileSync(contract, "普通文本中的 <<<<<<< 符号");
  await expect(feature()).resolves.toMatchObject({ action: "preview" });
  writeFileSync(archive.indexFile, conflict);
  await expect(feature()).rejects.toThrow(/冲突/);
});

it("规范和六件套预览拦截 Git 自定义长度的行首冲突标记", async () => {
  const marker = "<<<<<<<<< HEAD\nours\n=========\ntheirs\n>>>>>>>>> topic";
  writeFileSync(archive.specPath, "\uFEFF" + marker);
  writeFileSync(join(archive.featureDir(key), "会话记录.md"), "正文\r\n" + marker);
  await expect(spec()).rejects.toThrow(/冲突/);
  await expect(feature()).rejects.toThrow(/冲突/);
  writeFileSync(archive.specPath, "普通行内 <<<<<<<<< HEAD");
  expect(await spec()).toHaveProperty("planHash");
});
