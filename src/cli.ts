#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { openDb } from "./storage/db.js";
import { Repositories } from "./storage/repositories.js";
import { ProjectResolver } from "./services/projectResolver.js";
import { SpecService } from "./services/specService.js";
import { FeatureService } from "./services/featureService.js";
import { HandoffService } from "./services/handoffService.js";
import { ArchiveService } from "./services/archiveService.js";
import { SyncService } from "./services/syncService.js";
import { startMcpServer } from "./mcp/server.js";
import type { ProjectFile } from "./domain/types.js";

const db = openDb();
const repos = new Repositories(db);

function writeAgentsEntry(root: string, archiveRoot: string): string {
  const target = join(root, "AGENTS.md");
  const entry = [
    "",
    "## 开发工作流（devguard）",
    "",
    `本项目的开发约束由本地 devguard 服务托管（数据全部在 ~/.devguard，可迁移）。`,
    `开始任何修改前：通过 MCP 调用 devguard_get_spec、devguard_list_features 读取规范与全局开发队列（谁在哪条分支开发什么），`,
    `新需求必须调用 devguard_start_feature 从当前开发分支拉子分支 feature/<key> 并获得主处理锁后再动代码；`,
    `有依赖顺序的任务经 depends_on 声明，依赖未「已完成」时自动排队，等待开发者合并后再拉新子分支开工。`,
    `交接前：调用 devguard_check_handoff 自检。档案载体为本仓库 ${archiveRoot}/（功能契约/当前进度/需求与方案/决策记录/会话记录/验收清单六件套），与 devguard 双向同步。`,
    `**git commit / push / 合并永远由开发者本人执行**——Agent 与 devguard 只维护暂存区，不提交。`,
    `服务不可用时降级：直接阅读 ${archiveRoot}/ 下文件并按规范执行，恢复后补登记。`,
    "",
  ].join("\n");
  const existing = existsSync(target) ? readFileSync(target, "utf8") : "# AGENTS.md\n";
  if (existing.includes("devguard")) return target; // 幂等
  writeFileSync(target, existing.replace(/\n?$/, "\n") + entry);
  return target;
}

const program = new Command();
program.name("devguard").description("本地开发约束框架服务：接入任意开发 Agent，数据全部本地").version("0.1.0");

program
  .command("init", { isDefault: false })
  .description("在当前仓库初始化：写 .devguard.json、登记项目、播种规范、补 AGENTS.md 入口（幂等，可重复执行）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .option("--name <name>", "项目名（默认取目录名）")
  .option("--archive-root <path>", "档案根目录（相对仓库根）", "doc/development")
  .option("--spec-file <path>", "规范文件（相对仓库根）")
  .option("--no-agents-md", "不修改 AGENTS.md")
  .action((opts) => {
    const root = resolve(opts.root);
    mkdirSync(root, { recursive: true });
    const archiveRoot = opts.archiveRoot;
    const specFile = opts.specFile ?? `${archiveRoot}/通用开发工作流规范.md`;
    const name = opts.name ?? basename(root);
    const file: ProjectFile = { name, archiveRoot, specFile };
    const project = new ProjectResolver(repos).register(root, file);
    writeFileSync(join(root, ".devguard.json"), JSON.stringify(file, null, 2) + "\n");

    // 播种规范并物化到仓库
    const spec = new SpecService(repos);
    const version = spec.seedFor(project);
    const specPath = join(root, specFile);
    if (!existsSync(specPath)) {
      mkdirSync(dirname(specPath), { recursive: true });
      writeFileSync(specPath, spec.getSpec(project).content);
    }
    const archive = new ArchiveService(project);
    archive.ensureIndex();
    archive.gitAdd([join(root, specFile), archive.indexFile]);

    let agentsMd = "（跳过 --no-agents-md）";
    if (opts.agentsMd) agentsMd = writeAgentsEntry(root, archiveRoot);

    console.log(`✔ 项目已登记：${name}（${root}）`);
    console.log(`✔ 规范版本：${version} → ${specFile}`);
    console.log(`✔ 配置文件：.devguard.json`);
    console.log(`✔ Agent 入口：${agentsMd}`);
    console.log("下一步：在 MCP 客户端注册 devguard（见 README），agent 即可通过 7 个工具接入。");
  });

program
  .command("check")
  .description("运行交接自检（等价 MCP check_handoff）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const report = new HandoffService(repos, project).check();
    for (const i of report.issues) {
      console.log(`${i.level === "error" ? "[FAIL]" : "[WARN]"} [${i.check}] ${i.message}`);
    }
    console.log(`---- ${report.ok ? "通过" : "未通过"}：${report.errors} 错误 / ${report.warnings} 警告`);
    process.exit(report.ok ? 0 : 1);
  });

program
  .command("status")
  .description("查看全部已登记项目与功能状态")
  .action(() => {
    for (const p of repos.listProjects()) {
      console.log(`\n■ ${p.name}（${p.rootPath}）档案：${p.archiveRoot}`);
      const features = new FeatureService(repos, p).listFeatures();
      if (features.length === 0) console.log("  （无功能档案）");
      for (const f of features) {
        console.log(`  - ${f.key} [${f.status}] 主Session=${f.mainSession || "无"} 未勾验收项=${f.openChecklistItems.length}`);
      }
    }
  });

program
  .command("sync")
  .description("反向同步：扫描仓库档案文件，建立/更新哈希基线（人工改过档案后执行；check 的漂移检测以此为依据）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const r = new SyncService(repos, project).scan();
    console.log(`扫描 ${r.scanned} 个档案文件：${r.changed} 个更新基线，${r.unchanged} 个无变化`);
  });

program
  .command("diff-spec")
  .description("规范版本 diff（不传版本则对比最早与最新）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .option("--from <version>")
  .option("--to <version>")
  .action((opts) => {
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const spec = new SpecService(repos);
    console.log(spec.diffVersions(project, opts.from, opts.to));
  });

program
  .command("web")
  .description("启动 Web 可视化看板（默认 127.0.0.1:8577，只读 + 自检/同步两个动作）")
  .option("--port <port>", "端口号", "8577")
  .option("--host <host>", "监听地址（默认仅本机）", "127.0.0.1")
  .action(async (opts) => {
    const { startWebServer } = await import("./web/server.js");
    const handle = await startWebServer(repos, Number(opts.port), opts.host);
    console.log(`✔ devguard 看板已启动: http://${handle.host}:${handle.port}`);
    console.log("  按 Ctrl+C 停止");
  });

program
  .command("serve", { isDefault: true })
  .description("以 stdio 启动 MCP Server（供 Agent 客户端注册，默认命令）")
  .action(async () => {
    await startMcpServer(repos);
  });

function basename(p: string): string {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
}

program.parseAsync(process.argv).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
