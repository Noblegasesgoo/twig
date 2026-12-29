import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchiveService } from "../src/services/archiveService.js";
import { readImportSource } from "../src/services/teamImportSource.js";
import { openDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";

const key = "支付-回调", title = "对账（含退款）";
const content = "\uFEFF# 个人项目规范\r\n\r\n原文  \r\n";
let dir: string, root: string, home: string, config: string, archive: ArchiveService;
const spec = () => readImportSource(root, { spec: true });
const feature = () => readImportSource(root, { key });
const progress = () => join(archive.featureDir(key), "当前进度.md");
const configure = (data: object) => writeFileSync(config, JSON.stringify(data));

function seed(service: ArchiveService) {
  archive = service;
  archive.initFeature(key, title, { state: { status: "验证中", mainSession: "甲" }, stage: false });
  mkdirSync(dirname(archive.specPath), { recursive: true });
  writeFileSync(archive.specPath, content);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-import-")));
  root = join(dir, "项目");
  home = join(dir, "home");
  config = join(root, ".twig.json");
  vi.stubEnv("TWIG_HOME", home);
  execFileSync("git", ["init", "-q", root]);
  seed(new ArchiveService({ id: 1, name: "项目", rootPath: root, archiveLocation: "project", createdAt: "",
    archiveRoot: "doc/development", specFile: "doc/development/通用开发工作流规范.md" }));
  configure({ name: "项目" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("Git 根无配置、无本机库，保留六份原文、中文标题、BOM 和换行", () => {
  rmSync(config);
  const original = (name: string) => readFileSync(join(archive.featureDir(key), name + ".md"), "utf8");
  expect(feature()).toEqual({ kind: "archive", key, title, status: "验证中", documents: {
    requirements: original("需求与方案"), contract: original("功能契约"), progress: original("当前进度"),
    decisions: original("决策记录"), checklist: original("验收清单"), sessions: original("会话记录"),
  } });
  expect(spec()).toEqual({ kind: "spec", key: "workflow", content });
  expect(existsSync(home)).toBe(false);
  expect(existsSync(config)).toBe(false);
  expect(existsSync(join(root, ".git/index"))).toBe(false);
});

it.each(["project", "twig"] as const)("读取 %s 登记的自定义路径，拒绝漂移，不更新本机库或迁移旧目录", location => {
  const db = openDb();
  const repos = new Repositories(db);
  const project = repos.upsertProject("项目", root, "notes", "rules/说明.md", location);
  repos.upsertFeature(project.id, key, { status: "验证中" });
  seed(new ArchiveService(project));
  configure({ ...project, id: 999, rootPath: home });
  const files = () => readdirSync(home).filter(n => n.startsWith("twig.db")).map(n => [n, readFileSync(join(home, n))]);
  try {
    const before = files();
    expect(feature()).toMatchObject({ title, status: "验证中" });
    expect(spec()).toMatchObject({ content });
    expect(() => readImportSource(archive.featureDir(key), { key })).toThrow();
    configure({ archiveLocation: location === "twig" ? "project" : "twig" });
    expect(feature).toThrow(/登记/);
    expect(files()).toEqual(before);
    configure(project);
    repos.upsertFeature(project.id, key, { status: "已完成" });
    expect(feature).toThrow(/状态/);
    if (location === "twig") {
      const stale = join(dirname(archive.baseDir), project.id + "-old");
      renameSync(archive.baseDir, stale);
      expect(spec).toThrow();
      expect(existsSync(stale)).toBe(true);
      expect(existsSync(archive.baseDir)).toBe(false);
    }
  } finally { db.close(); }
});

it("换机保留自定义目录，只信任固定档案名称，仓库不能指定数据库身份或仓库根", () => {
  configure({ archiveRoot: "项目文档/流程", id: 17, rootPath: home, specFile: "private.md" });
  renameSync(join(root, "doc"), join(root, "项目文档"));
  renameSync(join(root, "项目文档/development"), join(root, "项目文档/流程"));
  writeFileSync(join(root, "private.md"), "private-body");
  expect(feature()).toMatchObject({ key, title });
  expect(spec).toThrow(/本机项目登记/);
  configure({ archiveRoot: "项目文档/流程" });
  expect(spec()).toMatchObject({ content });
  expect(existsSync(home)).toBe(false);
});

it("兼容旧配置、反引号目录及星号元数据，跳过关联列、代码示例和历史状态", () => {
  configure({ archiveRoot: "./doc/development/", id: 9, rootPath: home });
  renameSync(config, join(root, ".devguard.json"));
  const row = "| 支付-回调（对账） | `features/支付-回调/` | 验证中 |";
  writeFileSync(archive.indexFile, ["~~~", row, "~~~", "| other | features/other/ | 待确认 | features/支付-回调/ |", row].join("\r\n"));
  const body = "# 标题\r\n* 当前状态: 验证中\r\n\r\n## 旧记录\r\n- 当前状态：已完成";
  writeFileSync(progress(), body);
  expect(feature()).toMatchObject({ title: "对账", documents: { progress: body } });
  expect(existsSync(config)).toBe(false);
});

it("拒绝误选目录、越界项、托管伪造、非档案文件和非法配置，不回显内容与路径", () => {
  rmSync(config);
  rmSync(join(root, ".git"), { recursive: true });
  expect(feature).toThrow(/根目录/);
  for (const data of [{ archiveRoot: "../other" }, { archiveRoot: ".git" }, { archiveLocation: "twig", id: 1 },
    { specFile: ".env" }, { specFile: ".ssh/key.md" }, { specFile: "private.md" }, { specFile: join(dir, "spec.md") },
    { specFile: "doc/development/开发索引.md" }, { archiveLocation: "unknown" }, [], null]) {
    writeFileSync(config, JSON.stringify(data));
    expect(spec).toThrow();
  }
  writeFileSync(config, "private-body");
  expect(spec).toThrow(/^无法安全读取个人项目/);
  expect(spec).not.toThrow(/private-body|twig-import-/);
  expect(existsSync(home)).toBe(false);
});

it("识别分离的 Git 目录，但普通文本文件不能冒充 .git", () => {
  rmSync(config);
  execFileSync("git", ["init", "-q", "--separate-git-dir", join(dir, "git-data"), root]);
  expect(feature()).toMatchObject({ key, title });
  writeFileSync(join(root, ".git"), "placeholder");
  expect(feature).toThrow(/根目录/);
});

it("拒绝跨入子仓库，独立选择规范或功能时只核对所选的路径", () => {
  execFileSync("git", ["init", "-q", archive.featureDir(key)]);
  expect(feature).toThrow(/项目/);
  expect(spec()).toMatchObject({ content });
  execFileSync("git", ["init", "-q", join(root, "doc")]);
  expect(spec).toThrow(/项目/);
});

it("规范可放项目根，但不能指到带独立配置的子项目", () => {
  const name = "通用开发工作流规范.md";
  writeFileSync(join(root, name), content);
  configure({ specFile: name });
  expect(spec()).toMatchObject({ content });
  configure({});
  for (const marker of [".twig.json", ".devguard.json"]) {
    const file = join(archive.archiveDir, marker);
    writeFileSync(file, "{}");
    expect(spec).toThrow(/另一个项目/);
    rmSync(file);
  }
});

it("上层配置不能选择另一个本机登记项目的档案", () => {
  const db = openDb();
  try {
    new Repositories(db).upsertProject("内层", join(root, "doc"), "development", "development/通用开发工作流规范.md");
    expect(feature).toThrow(/项目/);
    expect(spec).toThrow(/项目/);
    expect(readImportSource(join(root, "doc"), { key })).toMatchObject({ key, title });
  } finally { db.close(); }
});

it("索引中的缩进代码和带 BOM 的围栏示例不提供功能标题", () => {
  const example = "| 支付-回调（示例） | features/支付-回调/ | 验证中 |";
  const code = "\uFEFF~~~\n" + example + "\n~~~\n\n    " + example + "\n";
  const index = readFileSync(archive.indexFile, "utf8");
  writeFileSync(archive.indexFile, code);
  expect(feature).toThrow(/未找到/);
  writeFileSync(archive.indexFile, code + index);
  expect(feature()).toMatchObject({ title });
});

it("只识别进度页首第一组元数据，拒绝示例状态且不误计正文中的历史状态", () => {
  const state = "- 当前状态：验证中";
  for (const bad of ["    " + state, "正文\n" + state, "# 标题\n  ## 旧记录\n" + state, "\uFEFF~~~\n" + state + "\n~~~"]) {
    writeFileSync(progress(), bad);
    expect(feature).toThrow(/状态/);
  }
  const body = "\uFEFF# 标题\r\n- 任务：测试\r\n" + state + "\r\n\r\n正文\r\n- 当前状态：开发中";
  writeFileSync(progress(), body);
  expect(feature()).toMatchObject({ documents: { progress: body } });
});

it.each(["配置", "索引", "规范", "进度"])("拒绝%s中的硬链接与符号链接", kind => {
  const path = ({ 配置: config, 索引: archive.indexFile, 规范: archive.specPath, 进度: progress() })[kind]!;
  const read = kind === "规范" ? spec : feature;
  const target = join(dir, "other");
  renameSync(path, target);
  linkSync(target, path);
  expect(read).toThrow();
  rmSync(path);
  symlinkSync(target, path);
  expect(read).toThrow();
});

it("拒绝链接目录和非法 key，缺件时不补档，不影响独立规范读取", () => {
  for (const value of ["", "../x", "规范升级"]) expect(() => readImportSource(root, { key: value })).toThrow();
  const other = join(dir, "other");
  renameSync(archive.featuresDir, other);
  symlinkSync(other, archive.featuresDir);
  expect(feature).toThrow();
  rmSync(archive.featuresDir);
  renameSync(other, archive.featuresDir);
  const missing = join(archive.featureDir(key), "会话记录.md");
  rmSync(missing);
  expect(feature).toThrow();
  expect(existsSync(missing)).toBe(false);
  expect(spec()).toMatchObject({ content });
});

it("拒绝重复、无效索引、进度冲突、页首缺失或重复以及团队写入时会改变的原文", () => {
  const index = readFileSync(archive.indexFile, "utf8");
  for (const bad of [index + index, index.replace("验证中", "未知"), index.replace("验证中", "开发中"), "无"]) {
    writeFileSync(archive.indexFile, bad);
    expect(feature).toThrow();
  }
  writeFileSync(archive.indexFile, index);
  for (const bad of ["## 示例\n- 当前状态：验证中", "- 当前状态：验证中\n- 当前状态：开发中", "- 当前状态：验证中 "]) {
    writeFileSync(progress(), bad);
    expect(feature).toThrow(/状态/);
  }
});

it("拒绝空白、截断 UTF-8、过大正文、索引和配置", () => {
  for (const value of ["   ", Buffer.from([0xff]), "X".repeat(1024 * 1024 + 1)]) {
    writeFileSync(archive.specPath, value);
    expect(spec).toThrow();
  }
  writeFileSync(archive.indexFile, readFileSync(archive.indexFile, "utf8") + "X".repeat(1024 * 1024));
  expect(feature).toThrow();
  configure({ note: "X".repeat(1024 * 1024) });
  expect(feature).toThrow();
});
