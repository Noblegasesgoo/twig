import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerTeamScan } from "../src/teamScanCli.js";
import { scanTeam } from "../src/services/teamScan.js";

let dir: string, repos: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "twig-scan-"));
  mkdirSync(join(dir, "ui/docs/features"), { recursive: true });
  mkdirSync(join(dir, "api"));
  repos = ["ui=" + join(dir, "ui"), "api=" + join(dir, "api")];
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("reads working tree manifests, language counts, rules and previous outlines without executing code", async () => {
  writeFileSync(join(dir, "ui/package.json"), JSON.stringify({
    scripts: { preinstall: "touch modified" }, dependencies: { vue: "latest", internalproject: "file:private" },
  }));
  writeFileSync(join(dir, "ui/docs/features/功能契约.md"), "# Checkout\n状态：开发中\n## 复核\n退款必须双人复核\n普通正文");
  writeFileSync(join(dir, "api/pom.xml"), "<artifactId>spring-boot</artifactId>");
  writeFileSync(join(dir, "api/Main.java"), "class Main {}");
  writeFileSync(join(dir, "api/AGENTS.md"), "Always run tests.");
  const report = scanTeam(repos);
  expect(report).toMatchObject({ version: 1, preview: true, repositories: [{ repo: "ui" }, { repo: "api" }] });
  expect(report.items).toEqual(expect.arrayContaining([
    { kind: "archive", repo: "ui", source: "docs/features/功能契约.md", title: "Checkout", summary: "开发中 · 复核" },
    { kind: "rule", repo: "ui", source: "docs/features/功能契约.md:4", title: "Checkout", summary: "退款必须双人复核" },
    expect.objectContaining({ kind: "stack", repo: "ui", summary: "Node.js · vue" }),
    expect.objectContaining({ kind: "stack", repo: "api", summary: "Maven · spring-boot" }),
    expect.objectContaining({ title: "Java" }), expect.objectContaining({ summary: "Always run tests." }),
  ]));
  expect(JSON.stringify(report)).not.toMatch(/普通正文|internalproject|touch modified/);
  expect(existsSync(join(dir, "ui/modified"))).toBe(false);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const team = new Command("team");
  registerTeamScan(team);
  await team.parseAsync(["scan", ...repos, "--kind", "rule,archive", "--repo", "ui", "--query", "checkout", "--json"], { from: "user" });
  expect(JSON.parse(output.mock.calls[0][0]).items).toEqual(report.items.filter(i => i.repo === "ui" && i.kind !== "stack"));
});

it("omits links, credentials, personal data, code fences, oversized files, logs and config", () => {
  const root = join(dir, "ui");
  const outside = join(dir, "README.md");
  writeFileSync(outside, "# LEAK");
  symlinkSync(outside, join(root, "README.md"));
  symlinkSync(dir, join(root, "docs/linked"));
  linkSync(outside, join(root, "docs/hard.md"));
  for (const name of ["logs", ".hidden", "node_modules", "config", "private", "databasetool-backup"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "README.md"), "# LEAK");
  }
  writeFileSync(join(root, "docs/会话记录.md"), "# LEAK");
  writeFileSync(join(root, "docs/large.md"), "# LEAK\n" + "X".repeat(512 * 1024));
  writeFileSync(join(root, "docs/user@example.org.md"), "# LEAK");
  writeFileSync(join(root, "docs/record.md"), [
    "# Accepted", "必须联系 LEAK@example.org", "必须联系 13812345678 LEAK", "必须使用 http://LEAK", "禁止 LEAK 电话",
    "~~~", "## LEAK", "~~~", "<!--", "必须 LEAK", "-->", "## LEAK bearer ABC", "必须 token LEAK",
    "## private key LEAK", "必须 ssh://LEAK", "## LEAK 127.0.0.1", "必须配置 password LEAK",
    "禁止使用 pass**word**: LEAK", "## t**oken**: LEAK",
  ].join("\n"));
  const json = JSON.stringify(scanTeam([repos[0]]));
  expect(json).toContain("Accepted");
  expect(json).not.toContain("LEAK");
  expect(json).not.toContain(dir);
  expect(readFileSync(outside, "utf8")).toBe("# LEAK");
  expect(() => scanTeam(["x=" + join(root, "docs/linked")])).toThrow(/符号链接/);
});

it("rejects invalid or ambiguous requests with no absolute path disclosure", () => {
  expect(() => scanTeam([])).toThrow(/alias/);
  expect(() => scanTeam(["foo="])).toThrow(/alias/);
  expect(() => scanTeam(["x=/"])).toThrow(/普通项目目录/);
  expect(() => scanTeam([repos[0], "ui=" + join(dir, "api")])).toThrow(/重复/);
  expect(() => scanTeam([repos[0], "x=" + join(dir, "ui")])).toThrow(/重复/);
  expect(() => scanTeam(repos, { repo: "missing" })).toThrow(/别名/);
  expect(() => scanTeam(repos, { kind: "unknown" })).toThrow(/类型/);
});

it("recognizes the current status used by twig progress archives", () => {
  writeFileSync(join(dir, "ui/docs/features/当前进度.md"), "# 功能进度\n- 当前状态：验证中\n## 剩余事项");
  expect(scanTeam(repos, { kind: "archive" }).items).toMatchObject([{ summary: "验证中 · 剩余事项" }]);
});

it("keeps a queued status above history and closes a fence only with a bare matching marker", () => {
  vi.stubEnv("TWIG_HOME", join(dir, "home"));
  try {
    writeFileSync(join(dir, "ui/docs/features/当前进度.md"), "# 功能进度\n- 当前状态：排队中\n## 历史\n- 当前状态：已完成");
    writeFileSync(join(dir, "ui/README.md"), [
      "# Project", "````markdown", "````js", "禁止将范例写入", "状态：已完成", "`````  ", "状态：开发中",
    ].join("\n"));
    for (const mode of [{}, { full: true }, { incremental: true }, { incremental: true }]) {
      const report = scanTeam(repos, { kind: "archive,rule", ...mode });
      expect(report.items.map(i => [i.kind, i.summary])).toEqual([["archive", "开发中"], ["archive", "排队中 · 历史"]]);
    }
  } finally { vi.unstubAllEnvs(); }
});
