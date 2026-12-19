import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";
import { ArchiveService } from "../src/services/archiveService.js";
import { FeatureService } from "../src/services/featureService.js";
import { handoff, resume } from "../src/services/transferService.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let root: string;
let repos: Repositories;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-rebuild-"));
  repos = new Repositories(openMemoryDb());
  repos.upsertProject("demo", root, "doc/development", "doc/development/通用开发工作流规范.md");
  mkdirSync(join(root, "doc/development"), { recursive: true });
  writeFileSync(join(root, "doc/development/通用开发工作流规范.md"), "# spec\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function project() {
  return repos.getProjectByRoot(root)!;
}

/** 手工造一个 features/<key>/ 目录（六件套非重建所必需，但目录必须存在） */
function diskFeature(key: string) {
  mkdirSync(join(root, "doc/development/features", key), { recursive: true });
}

function writeIndex(lines: string[]) {
  writeFileSync(
    join(root, "doc/development/开发索引.md"),
    [
      "# 开发索引",
      "",
      "| 功能标识 | 功能目录 | 当前状态 | 主处理 Session | 最近更新时间 | 关联功能 | 下一步／阻塞 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...lines,
      "",
    ].join("\n"),
  );
}

describe("换机状态重建（FeatureService.rebuildFromArchive）", () => {
  it("空 db：从 features/ 目录与开发索引回写，title/status 取自索引行", () => {
    diskFeature("alpha");
    diskFeature("beta");
    writeIndex([
      "| alpha（用户导出） | features/alpha/ | 开发中 | 无 | 2026-12-01T00:00:00 | 无 | - |",
      // beta 无索引行 → 默认标题 + 待澄清
    ]);
    const r = new FeatureService(repos, project()).rebuildFromArchive();
    expect(r.restored.map((x) => x.key)).toEqual(["alpha", "beta"]);
    const alpha = repos.getFeature(project().id, "alpha")!;
    expect(alpha.status).toBe("开发中");
    expect(alpha.title).toBe("用户导出");
    const beta = repos.getFeature(project().id, "beta")!;
    expect(beta.status).toBe("待澄清");
    expect(beta.title).toBe("beta");
    // 主 Session 无法从档案得知：置空并在 notes 说明
    expect(alpha.mainSession).toBe("");
    expect(r.notes.some((n) => n.includes("主处理 Session"))).toBe(true);
  });

  it("换机后追加会话沿用档案编号，忽略日期和代码示例，保留原功能标题", () => {
    const archive = new ArchiveService(project());
    const { dir } = archive.initFeature("api", "接口开发");
    const path = join(dir, "会话记录.md");
    const history = [
      "## S-1：开发", "## S-7: 补验证", "## S-2026-12-19-01：手写",
      "~~~md", "## S-999：仅示例", "~~~", "没有尾换行",
    ].join("\r\n");
    writeFileSync(path, history);
    const svc = new FeatureService(repos, project());
    svc.rebuildFromArchive();
    expect(svc.appendSession("api", "接续", "内容", "today", null).seq).toBe(8);
    expect(readFileSync(path, "utf8")).toContain(history + "\n## S-8：接续");
    expect(repos.latestSession(project().id, "api")).toMatchObject({ seq: 8, title: "接续" });
    expect(svc.getState("api").title).toBe("接口开发");

    // 用户切回较早的档案版本，不能复用已分配的序号。
    writeFileSync(path, history);
    expect(svc.appendSession("api", "复验", "内容", "today", null).seq).toBe(9);
    expect(readFileSync(path, "utf8")).toContain("## S-9：复验");
  });

  it("换机后直接交接从仓库最大会话号续写，接续与本地基线一致", () => {
    const { dir } = new ArchiveService(project()).initFeature("api", "接口开发");
    const path = join(dir, "会话记录.md");
    const history = "## S-1：首次开发\n## S-4：功能交接\n";
    writeFileSync(path, history);
    new FeatureService(repos, project()).rebuildFromArchive();
    const result = handoff(repos, root, "api", { progress: "已确认", blockers: "", next: "复验" });
    expect(result).toMatchObject({ ok: true, seq: 5 });
    expect(readFileSync(path, "utf8")).toContain(history + "\n## S-5：功能交接");
    expect(repos.latestSession(project().id, "api")?.seq).toBe(5);
    expect(resume(root, "api", repos).last?.seq).toBe(5);
  });

  it("接续时规范文件被替换为目录，提示缺失且仍可查阅交接", () => {
    const archive = new ArchiveService(project());
    archive.initFeature("api", "接口开发");
    expect(handoff(repos, root, "api", { progress: "已确认", blockers: "", next: "复验" }).ok).toBe(true);
    rmSync(archive.specPath);
    mkdirSync(archive.specPath);
    const result = resume(root, "api", repos);
    expect(result.last?.note.next).toBe("复验");
    expect(result.current.spec.digest).toBeNull();
    expect(result.warnings.join()).toContain("规范文件");
  });

  it("接续按决策查询规则识别 CRLF 标题，忽略代码围栏示例和决策正文", () => {
    const { dir } = new ArchiveService(project()).initFeature("api", "接口开发");
    expect(handoff(repos, root, "api", { progress: "已确认", blockers: "", next: "复验" }).ok).toBe(true);
    writeFileSync(join(dir, "决策记录.md"), "## D-3：采用游标\r\n私有正文\r\n~~~md\n## D-7：示例\n~~~\n");
    const result = resume(root, "api", repos);
    expect(result.changes?.decisions?.items).toEqual([{ seq: 3, title: "采用游标", line: 1 }]);
    expect(JSON.stringify(result)).not.toContain("私有正文");
  });

  it("db 已有记录一律不动（db 为准），计入 skipped", () => {
    diskFeature("alpha");
    writeIndex(["| alpha（用户导出） | features/alpha/ | 开发中 | 无 | 2026-12-01T00:00:00 | 无 | - |"]);
    repos.upsertFeature(project().id, "alpha", { title: "旧标题", status: "已完成", mainSession: "S-1" });
    const r = new FeatureService(repos, project()).rebuildFromArchive();
    expect(r.restored).toHaveLength(0);
    expect(r.skipped).toEqual(["alpha"]);
    const alpha = repos.getFeature(project().id, "alpha")!;
    expect(alpha.status).toBe("已完成");
    expect(alpha.title).toBe("旧标题");
    expect(alpha.mainSession).toBe("S-1");
  });

  it("索引缺失：降级不崩，按待澄清回写并留 note", () => {
    diskFeature("lonely");
    const r = new FeatureService(repos, project()).rebuildFromArchive();
    expect(r.restored.map((x) => x.key)).toEqual(["lonely"]);
    expect(repos.getFeature(project().id, "lonely")!.status).toBe("待澄清");
    expect(r.notes.some((n) => n.includes("开发索引无该行"))).toBe(true);
  });

  it("索引状态非法：回落待澄清并留 note；损坏行不崩溃", () => {
    diskFeature("gamma");
    writeIndex([
      "| gamma | features/gamma/ | 乱写状态 | 无 | 2026-12-01T00:00:00 | 无 | - |",
      "| 缺列行 | 无功能目录列 |",
    ]);
    const r = new FeatureService(repos, project()).rebuildFromArchive();
    expect(r.restored.map((x) => x.key)).toEqual(["gamma"]);
    expect(repos.getFeature(project().id, "gamma")!.status).toBe("待澄清");
    expect(r.notes.some((n) => n.includes("乱写状态"))).toBe(true);
  });

  it("幂等：重复重建第二次恢复 0 个", () => {
    diskFeature("alpha");
    writeIndex(["| alpha | features/alpha/ | 验证中 | 无 | 2026-12-01T00:00:00 | 无 | - |"]);
    const svc = new FeatureService(repos, project());
    expect(svc.rebuildFromArchive().restored).toHaveLength(1);
    const again = svc.rebuildFromArchive();
    expect(again.restored).toHaveLength(0);
    expect(again.skipped).toEqual(["alpha"]);
  });

  it("features/ 目录不存在：恢复 0 个，不报错", () => {
    const r = new FeatureService(repos, project()).rebuildFromArchive();
    expect(r.restored).toHaveLength(0);
  });
});

describe("init CLI 状态重建汇总", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "twig-home-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function runCli(args: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: repoRoot,
      env: { ...process.env, TWIG_HOME: home },
      encoding: "utf8",
    });
  }

  it("init 输出重建汇总（恢复 N 个功能：key+状态），重复 init 不重复写入", () => {
    const tmp = mkdtempSync(join(tmpdir(), "twig-init-rebuild-"));
    try {
      mkdirSync(join(tmp, "doc/development/features/pay-report"), { recursive: true });
      writeFileSync(
        join(tmp, "doc/development/开发索引.md"),
        [
          "# 开发索引",
          "",
          "| 功能标识 | 功能目录 | 当前状态 | 主处理 Session | 最近更新时间 | 关联功能 | 下一步／阻塞 |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          "| pay-report（薪资报表） | features/pay-report/ | 验证中 | 无 | 2026-12-01T00:00:00 | 无 | - |",
          "",
        ].join("\n"),
      );
      const first = runCli(["init", "--root", tmp, "--no-agents-md"]);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain("状态重建：恢复 1 个功能");
      expect(first.stdout).toContain("pay-report [验证中]");
      expect(first.stdout).toContain("薪资报表");

      const db = new Database(join(home, "twig.db"), { readonly: true });
      const row = db
        .prepare("SELECT status, title FROM features WHERE key = 'pay-report'")
        .get() as { status: string; title: string };
      db.close();
      expect(row.status).toBe("验证中");
      expect(row.title).toBe("薪资报表");

      const second = runCli(["init", "--root", tmp, "--no-agents-md"]);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("状态重建：无");
      const db2 = new Database(join(home, "twig.db"), { readonly: true });
      const count = db2.prepare("SELECT COUNT(*) AS n FROM features WHERE key = 'pay-report'").get() as { n: number };
      db2.close();
      expect(count.n).toBe(1); // 幂等：不重复写入
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ArchiveService.indexRow 解析标题与状态，供重建回写消费", () => {
    diskFeature("alpha");
    writeIndex(["| alpha（用户导出） | features/alpha/ | 开发中 | 无 | - | 无 | - |"]);
    const archive = new ArchiveService(project());
    expect(archive.indexRow("alpha")).toEqual({ title: "用户导出", status: "开发中" });
    expect(archive.indexStatus("alpha")).toBe("开发中");
    expect(archive.indexRow("missing")).toBeUndefined();
    expect(existsSync(archive.indexFile)).toBe(true);
  });
});
