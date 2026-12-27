import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { HandoffReport, Project } from "../src/domain/types.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { HandoffService } from "../src/services/handoffService.js";
import { SyncService } from "../src/services/syncService.js";
import { openDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";

const key = "退款";
let root: string;
let home: string;
let db: ReturnType<typeof openDb>;
let repos: Repositories;
let project: Project;
let archive: ArchiveService;
let progress: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "twig-status-home-"));
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-status-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
  db = openDb(join(home, "twig.db"));
  repos = new Repositories(db);
  project = repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
  archive = new ArchiveService(project);
  progress = join(archive.initFeature(key, "退款申请").dir, "当前进度.md");
  writeFileSync(archive.specPath, "# 规范\n");
  archive.gitAdd([archive.specPath]);
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function warnings(report: HandoffReport) {
  return report.issues.filter(issue => issue.check === "status-consistency");
}

it("CLI 和 MCP 对旧库与两份档案的分歧仅告警一次，同值回写修正后消警", async () => {
  repos.upsertFeature(project.id, key, { status: "验证中" });
  new SyncService(repos, project).scan();
  const output = execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "check", "--root", root], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    encoding: "utf8", env: { ...process.env, TWIG_HOME: home },
  });
  expect(output.match(/\[WARN\] \[status-consistency\]/g)).toHaveLength(1);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await createMcpServer(repos).connect(remote);
  await client.connect(local);
  try {
    const check = async () => {
      const result = await client.callTool({ name: "check_handoff", arguments: { root } });
      return JSON.parse((result.content as { text: string }[])[0].text) as HandoffReport;
    };
    const report = await check();
    expect(report.ok).toBe(true);
    expect(warnings(report)).toHaveLength(1);
    const [issue] = warnings(report);
    expect(issue.level).toBe("warn");
    expect(output).toContain(issue.message);
    for (const detail of ["退款", "验证中", "开发索引.md「待澄清」", "当前进度.md「待澄清」", "update-status", "twig sync"]) {
      expect(issue.message).toContain(detail);
    }

    const fix = await client.callTool({ name: "update_feature_status", arguments: { root, feature_key: key, status: "验证中" } });
    expect(fix.isError).not.toBe(true);
    expect(repos.getFeature(project.id, key)?.status).toBe("验证中");
    expect(archive.indexStatus(key)).toBe("验证中");
    expect(archive.progressStatus(key)).toBe("验证中");
    const corrected = await check();
    expect(corrected.ok).toBe(true);
    expect(corrected.issues.map(issue => issue.check)).not.toContain("drift");
    expect(warnings(corrected)).toEqual([]);
  } finally {
    await client.close();
  }
}, 15_000);

it("CI 仅比较检出档案，不引入本地状态或改写进度", () => {
  repos.upsertFeature(project.id, key, { status: "阻塞" });
  expect(warnings(HandoffService.checkCheckout(root))).toEqual([]);
  const changed = "- 当前状态：已完成\n";
  writeFileSync(progress, changed);
  const [issue] = warnings(HandoffService.checkCheckout(root));
  expect(issue.message).toContain("已完成");
  expect(issue.message).toContain("待澄清");
  expect(issue.message).not.toMatch(/本地库|阻塞/);
  expect(readFileSync(progress, "utf8")).toBe(changed);
  expect(archive.unstagedMarkdown()).toContainEqual(expect.stringContaining("当前进度.md"));
});

it("忽略分支、Session、依赖推导的排队状态和历史正文", () => {
  repos.upsertFeature(project.id, key, { status: "待澄清", branch: "other", mainSession: "A", dependsOn: ["pending"] });
  writeFileSync(progress, "- 当前状态：待澄清\n- 当前主处理 Session：B\n- 分支／基准 HEAD：main\n\n## 历史\n- 当前状态：已完成\n");
  archive.gitAdd([progress]);
  expect(warnings(new HandoffService(repos, project).check())).toEqual([]);
});

it("缺项或占位符不推断状态，仍保留结构检查", () => {
  repos.upsertFeature(project.id, key, { status: "已完成" });
  writeFileSync(archive.indexFile, readFileSync(archive.indexFile, "utf8").replace("待澄清", "<状态>"));
  writeFileSync(progress, "- 当前状态：<待填写>\n\n## 历史\n- 当前状态：开发中\n");
  archive.gitAdd([archive.indexFile, progress]);
  const service = new HandoffService(repos, project);
  expect(warnings(service.check())).toEqual([]);
  rmSync(progress);
  const report = service.check();
  expect(warnings(report)).toEqual([]);
  expect(report.issues.some(issue => issue.check === "six-files" && issue.message.includes("当前进度.md"))).toBe(true);
});
