#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backup } from "./services/backupService.js";
import { restore } from "./services/restoreService.js";
import { traceDecisions } from "./services/decisionService.js";
import { Command } from "commander";
import { doctor } from "./services/doctorService.js";
import { handoff, resume } from "./services/transferService.js";
import { formatHandoff, formatResume } from "./transferFormat.js";
import { plannedUpgrade } from "./services/upgradeService.js";
import { Collaboration, readLocal } from "./services/collaboration.js";
import { actionLabels } from "./services/nextActions.js";
import { acquireProjectLock, releaseProjectLock } from "./services/lockService.js";
import { openDb } from "./storage/db.js";
import { Repositories } from "./storage/repositories.js";
import { checkedPath, readText } from "./services/dataPaths.js";
import { ProjectResolver, readProjectFile, validateProjectFile, assertProjectCurrent } from "./services/projectResolver.js";
import { SpecService } from "./services/specService.js";
import { FeatureService } from "./services/featureService.js";
import { HandoffService } from "./services/handoffService.js";
import { ArchiveService } from "./services/archiveService.js";
import { SyncService } from "./services/syncService.js";
import { BranchService } from "./services/branchService.js";
import { QualityService } from "./services/qualityService.js";
import { HookService } from "./services/hookService.js";
import { formatHeldAge } from "./services/featureService.js";
import { registerTeamCommands } from "./teamCli.js";
import { packageVersion } from "./version.js";
import type { ProjectFile, QualityRunReport } from "./domain/types.js";
import { assertArchiveLocation, assertWorkKey, checkSession } from "./domain/types.js";
import { archiveDirFor, archiveRel } from "./services/archivePaths.js";

let active: Repositories | undefined;
function writable(): Repositories {
  return active ??= new Repositories(openDb());
}

function collect(value: string, prev: string[]): string[] {
  return [...prev, value];
}

/** run_quality 结果的人可读输出（CLI 与 check --with-quality 共用）。 */
function formatQualityReport(report: QualityRunReport): string {
  if (!report.configured) {
    return "质量命令：未配置（.twig.json 无 qualityCommands 字段，跳过；不视为失败）";
  }
  const lines = report.results.map((r) => {
    const status = r.timedOut ? "超时" : r.exitCode === 0 ? "通过" : `失败（exit ${r.exitCode}）`;
    const tail = r.outputTail ? `\n    ${r.outputTail.split("\n").join("\n    ")}` : "";
    return `  - ${r.name}：${status} · ${r.durationMs}ms · ${r.command}${tail}`;
  });
  return ["质量命令执行：", ...lines, report.evidence?.message].join("\n");
}

function writeAgentsEntry(root: string, archiveDir: string, dgPath: string): string {
  const target = join(root, "AGENTS.md");
  const entry = [
    "",
    "## 开发工作流（twig）",
    "",
    `本项目的开发约束由本地 twig 服务托管（数据全部在 ~/.twig；每台开发机各自部署）。`,
    `定位 twig（任何机器通用，按序尝试直到命中）：① 命令 \`command -v twig\`（全局安装）② 环境变量 TWIG_BIN（旧名 DEVGUARD_BIN 仍兼容，已弃用）③ ~/projects/twig/dist/cli.js（clone 约定位置，本机实际位于 ${dgPath}）④ /Applications/twig.app/Contents/Resources/twig-cli（桌面端内置，可直接执行）⑤ 对 ~/projects 做浅层 find。全部未命中 → 提示开发者先安装：clone twig 仓库（github.com/Noblegasesgoo/twig）后执行 npm install && npm run build，或下载桌面端（Release）。`,
    `开始任何修改前：执行 twig 的 get-spec 与 status 读取规范和全局开发队列；新需求先与开发者确认源分支，再跑 start-feature --base <源分支> 拉临时分支（<源分支>-<key>）并获得主处理锁再写代码；有依赖的任务传 depends-on，依赖未「已完成」自动排队，等开发者合并后再拉新分支开工。`,
    `交接前：append-session 记录会话、check 自检、显式 git add。规范全文与接入规程见 twig 仓库 docs/AGENT-ONBOARDING.md。`,
    `**git commit / push / 合并永远由开发者本人执行**——Agent 与 twig 只维护暂存区，不提交。`,
    `服务不可用时降级：直接阅读 ${archiveDir}/ 下文件并按规范执行，恢复后补登记。`,
    "",
  ].join("\n");
  const existing = existsSync(target) ? readFileSync(target, "utf8") : "# AGENTS.md\n";
  if (existing.includes("twig") || existing.includes("devguard")) return target; // 幂等（兼容旧 devguard 入口）
  writeFileSync(target, existing.replace(/\n?$/, "\n") + entry);
  return target;
}

const program = new Command();
program.name("twig").description("树枝（twig）本地开发工作流与可选的自托管团队服务").version(packageVersion());
registerTeamCommands(program);

program.command("backup")
  .description("导出单项目私有记录与 Markdown，不含源码或 Git")
  .option("--root <path>", "已登记项目目录", process.cwd())
  .requiredOption("--output <file>", "新建备份文件，不覆盖")
  .option("--json", "输出 JSON")
  .action(opts => {
    const result = backup(opts.root, opts.output);
    console.log(opts.json ? JSON.stringify(result) :
      `${result.project} · ${result.files} 份档案 → ${result.output}\nSHA-256（清单） ${result.sha256}\n${result.warning}`);
  });

program.command("restore")
  .description("将同版本项目备份恢复到指定目录，冲突时停止")
  .requiredOption("--input <file>", "备份文件")
  .requiredOption("--root <path>", "目标项目根目录")
  .option("--dry-run", "仅校验并列出将创建的文件")
  .option("--json", "输出 JSON")
  .action(opts => {
    const result = restore(opts.input, opts.root, !!opts.dryRun);
    console.log(opts.json ? JSON.stringify(result) :
      [`${result.dryRun ? "预检通过" : "已恢复"} · ${result.project.name} → ${result.project.rootPath}`,
        ...result.create, result.warning].join("\n"));
  });

program.command("decisions")
  .description("只读检索项目决策历史，按功能与 D-编号定位原文")
  .option("--root <path>", "项目目录", process.cwd())
  .option("--key <key>", "功能标识")
  .option("--id <D-n>", "决策编号，与 --key 一起使用")
  .option("--search <text>", "搜索标题、正文、功能或编号")
  .option("--json", "输出 JSON")
  .action(opts => {
    const result = traceDecisions(opts.root, opts);
    if (opts.json) console.log(JSON.stringify(result));
    else {
      console.log(`${result.project} · ${result.items.length} 条决策`);
      for (const warning of result.warnings) console.log(warning);
      for (const item of result.items) {
        console.log(`\n${item.feature} / ${item.id}  ${item.title}\n${item.path ? item.path + ":" + item.line : "仅数据库"}\n${item.body}`);
      }
    }
  });

program
  .command("doctor")
  .description("只读诊断项目配置、数据库、档案、Git 钩子、锁和质量命令（不修复、不执行）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    const result = doctor(opts.root);
    console.log(result.lines.join("\n"));
    if (!result.ok) process.exitCode = 1;
  });

program
  .command("init", { isDefault: false })
  .description("在当前仓库初始化：写 .twig.json、登记项目、播种规范、补 AGENTS.md 入口（幂等，可重复执行）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .option("--name <name>", "项目名（默认取目录名）")
  .option("--archive-root <path>", "档案根目录（相对仓库根，默认 doc/development）")
  .option("--spec-file <path>", "规范文件（相对仓库根）")
  .option("--archive-location <location>", "档案存储位置：project=随仓库走（默认）/ twig=集中托管在 ~/.twig/archives/")
  .option("--no-agents-md", "不修改 AGENTS.md")
  .option("--hook", "同时安装 post-commit 自动同步钩子（等价 twig hook install）")
  .action((opts) => {
    const root = existsSync(opts.root) ? realpathSync(opts.root) : resolve(opts.root);
    const configPath = checkedPath(join(root, ".twig.json"));
    const legacyConfig = join(root, ".devguard.json");
    const migrated = !existsSync(configPath) && existsSync(checkedPath(legacyConfig));
    const existing: Partial<ProjectFile> = migrated || existsSync(configPath)
      ? JSON.parse(readText(migrated ? legacyConfig : configPath)) : {};
    if (!existing || Array.isArray(existing) || typeof existing !== "object") throw new Error("项目配置必须是 JSON 对象");
    // 打开可写库前先校验原始路径与参数。缺失字段再从该根目录的登记补齐。
    const defaults = { name: basename(root), archiveRoot: "doc/development", specFile: "doc/development/通用开发工作流规范.md" };
    const configured = (registered?: ProjectFile) => {
      const archiveRoot = opts.archiveRoot ?? existing.archiveRoot ?? registered?.archiveRoot ?? defaults.archiveRoot;
      const specFile = opts.specFile ?? existing.specFile ?? registered?.specFile ?? `${archiveRoot}/通用开发工作流规范.md`;
      const name = opts.name ?? existing.name ?? registered?.name ?? defaults.name;
      const archiveLocation = assertArchiveLocation(opts.archiveLocation ?? existing.archiveLocation ?? registered?.archiveLocation ?? "project");
      return { ...existing, name, archiveRoot, specFile, archiveLocation };
    };
    validateProjectFile({ ...defaults, ...existing });
    validateProjectFile(configured());
    const repos = writable();
    const file = configured(repos.getProjectByRoot(root));
    validateProjectFile(file);
    const { archiveRoot, name, archiveLocation } = file;
    mkdirSync(root, { recursive: true });
    const resolver = new ProjectResolver(repos);
    const project = resolver.register(root, file, existing);
    const copied = resolver.copied;
    if (migrated) renameSync(legacyConfig, configPath);
    writeFileSync(configPath, JSON.stringify(file, null, 2) + "\n");

    const archive = new ArchiveService(project);
    // 播种规范并物化到档案载体（project 模式 = 仓库文件；twig 模式 = ~/.twig/archives/ 下文件）
    const spec = new SpecService(repos);
    const version = spec.seedFor(project);
    const created: string[] = [];
    if (!archive.existingSpecPath()) {
      mkdirSync(dirname(archive.specPath), { recursive: true });
      writeFileSync(archive.specPath, spec.getSpec(project).content, { flag: "wx" });
      created.push(archive.specPath);
    }
    if (!repos.getFileHash(project.id, archiveRel(project, archive.specPath))) {
      new SyncService(repos, project).recordFile(archive.specPath);
    }
    if (!existsSync(checkedPath(archive.indexFile))) created.push(archive.indexFile);
    archive.ensureIndex();
    archive.gitAdd(created);

    // 换机状态重建：db 无记录的功能 key 从 features/ 目录与开发索引回写（db 为准，幂等）
    const rebuild = new FeatureService(repos, project).rebuildFromArchive();
    if (rebuild.restored.length > 0) {
      console.log(`✔ 状态重建：恢复 ${rebuild.restored.length} 个功能（db 无记录者从档案回写）`);
      for (const r of rebuild.restored) {
        console.log(`  - ${r.key} [${r.status}]${r.title !== r.key ? ` ${r.title}` : ""}`);
      }
    } else {
      console.log("✔ 状态重建：无（功能均已有 db 记录，db 为准）");
    }

    for (const n of rebuild.notes) console.log(`  注：${n}`);
    let agentsMd = "（跳过 --no-agents-md）";
    const dgPath = join(dirname(fileURLToPath(import.meta.url)), "cli.js");
    if (opts.agentsMd) agentsMd = writeAgentsEntry(root, archive.baseDir, dgPath);

    if (opts.hook) {
      try {
        const hook = new HookService(root).install();
        console.log(`✔ post-commit 钩子：已安装（每次 commit 后自动 twig sync）${hook.backupPath ? `；原钩子已备份至 ${hook.backupPath}（可执行的原钩子会继续调用）` : ""}`);
      } catch (e) {
        console.log(`✗ post-commit 钩子：未安装——${e instanceof Error ? e.message : e}（可稍后手动执行 twig hook install）`);
      }
    }

    console.log(`✔ 项目已登记：${name}（${root}）`);
    console.log(`✔ 规范版本：${version} → ${archive.specPath}`);
    console.log(`✔ 档案位置：${archiveLocation === "twig" ? `twig 托管（${archiveDirFor(project, "twig")}）` : `随仓库（${archiveRoot}/）`}`);
    if (copied > 0) {
      console.log(`✔ 档案迁移：已从旧位置复制 ${copied} 个文件（仅更新未改副本，旧位置文件未动）`);
    }
    console.log(`✔ 配置文件：.twig.json${migrated ? "（已从 .devguard.json 自动迁移）" : ""}`);
    console.log(`✔ Agent 入口：${agentsMd}`);
    console.log(`  提示：export TWIG_BIN=${dgPath} 可让任意项目的 Agent 按环境变量直接定位 twig`);
    console.log("下一步：在任意项目的 Agent 会话中说「接入 twig」（规程见 docs/AGENT-ONBOARDING.md），");
    console.log("或在 MCP 客户端注册 twig（见 README）以获得工具级集成。");
  });

program
  .command("handoff")
  .description("自检通过后追加功能交接并记录比较基线，不暂存")
  .requiredOption("--key <key>")
  .requiredOption("--progress <text>", "本次进展")
  .option("--blockers <text>", "仍需复核的阻塞")
  .requiredOption("--next <text>", "建议下一步")
  .option("--session <id>", "交接 Session")
  .option("--revision <id>", "交接前复核协作快照与持锁会话")
  .option("--root <path>")
  .option("--json")
  .action(opts => {
    const result = handoff(writable(), opts.root, opts.key, opts, opts.revision);
    console.log(opts.json ? JSON.stringify(result) : formatHandoff(result));
    if (!result.ok) process.exitCode = 1;
  });

program
  .command("resume")
  .description("只读查看上次交接、期间变化与当前待办")
  .requiredOption("--key <key>")
  .option("--root <path>")
  .option("--json")
  .action(opts => {
    const result = resume(opts.root, opts.key);
    console.log(opts.json ? JSON.stringify(result) : formatResume(result));
  });

program
  .command("check")
  .description("运行交接自检（等价 MCP check_handoff）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .option("--with-quality", "自检前顺带执行质量命令 run-quality（默认不执行，避免拖慢自检）")
  .action(async (opts) => {
    const repos = writable();
    const { project, file } = new ProjectResolver(repos).resolve(opts.root);
    let qualityPassed = true;
    if (opts.withQuality) {
      const q = await new QualityService(repos, project).run();
      qualityPassed = q.ok;
      console.log(formatQualityReport(q));
    }
    const report = new HandoffService(repos, project, file.staleLockHours).check(qualityPassed);
    if (report.evidence?.state === "current") console.log(report.evidence.message);
    for (const i of report.issues) {
      console.log(`${i.level === "error" ? "[FAIL]" : "[WARN]"} [${i.check}] ${i.message}`);
    }
    console.log(`---- ${report.ok ? "通过" : "未通过"}：${report.errors} 错误 / ${report.warnings} 警告`);
    process.exit(report.ok ? 0 : 1);
  });

program
  .command("run-quality")
  .description("逐条执行 .twig.json 配置的 qualityCommands，结果（命令/exit code/输出摘要）记入本地库并进入自检报告与看板趋势（等价 MCP run_quality）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action(async (opts) => {
    const repos = writable();
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const report = await new QualityService(repos, project).run();
    console.log(formatQualityReport(report));
    if (!report.configured) return; // 未配置不报错
    const failed = report.results.filter((r) => r.exitCode !== 0 || r.timedOut);
    console.log(failed.length === 0
      ? `---- 全部通过：${report.results.length} 条质量命令`
      : `---- 未通过：${failed.length}/${report.results.length} 条失败（exit code 见上）`);
    process.exit(failed.length === 0 ? 0 : 1);
  });

program
  .command("update-checklist")
  .description("结构化更新验收清单：按序号或文本勾选/取消勾选/追加验收项，穿透写 features/<key>/验收清单.md 并刷新同步基线（等价 MCP update_checklist）")
  .requiredOption("--key <key>", "功能标识")
  .option("--check <spec>", "勾选项：条目序号（1 起）或文本匹配（可重复）", collect, [] as string[])
  .option("--uncheck <spec>", "取消勾选项：序号或文本（可重复）", collect, [] as string[])
  .option("--append <text>", "追加新验收项（未勾选状态，可重复）", collect, [] as string[])
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    assertWorkKey(opts.key);
    const repos = writable();
    if (opts.check.length + opts.uncheck.length + opts.append.length === 0) {
      console.error("错误：至少提供一个 --check / --uncheck / --append");
      process.exit(1);
    }
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const r = new FeatureService(repos, project).updateChecklist(opts.key, {
      check: opts.check,
      uncheck: opts.uncheck,
      append: opts.append,
    });
    console.log(`已更新：${r.path}（勾选/取消 ${r.updated} 项，追加 ${r.appended} 项，共 ${r.items.length} 项）`);
  });

program.command("next")
  .description("只读查看当前会话的行动清单、依赖链和计划路径交叠")
  .option("--root <path>").option("--session <id>", "按实际持锁者识别自己的工作")
  .option("--key <key>", "仅查看一个功能，显示取锁复核所需的 revision")
  .option("--path <file>", "预查项目相对路径，可重复", collect, [])
  .option("--json")
  .action(opts => {
    if (opts.root !== undefined && !opts.root.trim()) throw new Error("请提供有效的项目路径");
    const view = readLocal(r => new Collaboration(r, new ProjectResolver(r).lookup(opts.root))
      .nextActions({ session: opts.session, key: opts.key, paths: opts.path }));
    if (opts.json) return void console.log(JSON.stringify(view));
    console.log(`${view.project} · ${view.session ?? "旁观"} · ${view.items.length} 项（只读）`);
    if (view.warning) console.log(view.warning);
    const reasons = { missing: "缺少登记", unfinished: "未完成", cycle: "循环依赖", limit: "达到追溯上限" };
    for (const f of view.items) {
      const label = actionLabels[f.action];
      const title = f.title && f.title !== f.key ? ` ${f.title}` : "";
      const holder = f.holder && f.action !== "continue" ? `${f.holder} 持锁${f.stale ? "（已超时）" : ""}` : "";
      console.log([`[${label}] ${f.key}${title}`, f.status !== label && f.status, holder, f.next].filter(Boolean).join(" · "));
      for (const t of f.trace.paths) console.log(`  ${t.path.join(" → ")}（${t.status ?? reasons[t.kind]}）`);
      if (f.trace.omitted) console.log(`  另有 ${f.trace.omitted} 条已识别路径未显示`);
      if (f.waitingOnMe.length) console.log("  等待本功能", f.waitingOnMe.join("、"));
      if (opts.key) {
        console.log("  登记分支", f.branch || "无", "· 任务类型", f.taskType || "未登记", "· 依赖", f.dependsOn.join("、") || "无");
        console.log("  revision", f.revision);
      }
    }
    if (view.scope) {
      console.log("计划路径", view.scope.paths.join("、"), "（仅比较持锁声明，仍需人工核对）");
      for (const c of view.scope.conflicts) console.log(`  交叠 ${c.path} ↔ ${c.key} / ${c.session} / ${c.other}`);
      for (const u of view.scope.unknown) console.log(`  ${u.key} / ${u.session} 范围未知`);
      if (!view.scope.conflicts.length) console.log("  已声明范围内未发现交叠");
    }
  });

program.command("collaboration")
  .description("只读查看本项目的主锁、依赖、范围交集与质量证据")
  .option("--root <path>").option("--json")
  .action(opts => {
    const view = readLocal(r => new Collaboration(r, new ProjectResolver(r).lookup(opts.root)).overview());
    if (opts.json) return void console.log(JSON.stringify(view));
    console.log(view.name, view.rootPath, view.warning ?? "");
    console.log(`超时阈值 ${view.staleLockHours} 小时 · 质量 ${view.quality ? (view.quality.ok ? "通过" : "失败") + " " + view.quality.evidence.message : "无记录"}`);
    for (const f of view.features) {
      console.log(`${f.key} [${f.status}] ${f.lock ? f.lock.sessionId + " 持锁 " + formatHeldAge(f.lock.heldMs) : "无锁"} · ${f.next}`);
      console.log("  范围", f.paths.join("、") || "未声明，交集未知");
      for (const c of f.conflicts) console.log(`  交叠 ${c.path} ↔ ${c.key} / ${c.session} / ${c.other}`);
      for (const u of f.unknown) console.log(`  ${u.key} / ${u.session} 范围未知`);
    }
  });

program.command("declare-scope")
  .description("替换持锁会话的计划范围，可重复 --path，或用 --clear 清空")
  .requiredOption("--key <key>").requiredOption("--session <id>")
  .option("--root <path>").option("--path <file>", "项目相对路径", collect, [])
  .option("--clear").option("--revision <id>")
  .action(opts => {
    if (!!opts.clear === !!opts.path.length) throw new Error("请选择 --path 或 --clear");
    const r = writable();
    console.log(JSON.stringify(new Collaboration(r, new ProjectResolver(r).lookup(opts.root))
      .declare(opts.key, opts.session, opts.path, opts.revision)));
  });

program
  .command("status")
  .description("查看全部已登记项目的功能状态、登记分支、当前持锁者和依赖（僵尸锁以 ⚠ 标注）")
  .action(() => readLocal(repos => {
    for (const project of repos.listProjects()) {
      let staleLockHours;
      try { staleLockHours = readProjectFile(project).staleLockHours; } catch { /* 目录不可达 */ }
      const loc = project.archiveLocation === "twig" ? "（twig 托管）" : "";
      console.log(`\n■ ${project.name}（${project.rootPath}）档案：${project.archiveRoot}${loc}`);
      const features = new FeatureService(repos, project, staleLockHours).listFeatures();
      if (features.length === 0) console.log("  （无功能档案）");
      for (const f of features) {
        const stale = f.lock?.stale ? ` ⚠锁疑似僵尸（${f.lock.sessionId} 已持有 ${formatHeldAge(f.lock.heldMs)}，确认失联后 lock release --force）` : "";
        console.log(`  - ${f.key} [${f.status}] 登记分支=${f.branch || "无"} 持锁者=${f.lock?.sessionId ?? "无"}${stale}` +
          ` 登记主Session=${f.mainSession || "无"} 依赖=${f.dependsOn.join("、") || "无"} 等待=${f.blockedBy.join("、") || "无"}` +
          ` 未勾验收项=${f.openChecklistItems.length}`);
      }
    }
  }));

program
  .command("get-spec")
  .description("输出当前项目生效的开发工作流规范全文（等价 MCP get_spec）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    console.log(readLocal(r => {
      const project = new ProjectResolver(r).lookup(opts.root);
      assertProjectCurrent(project, true);
      return new SpecService(r).getSpec(project).content;
    }));
  });

program
  .command("start-feature")
  .description("开工登记：新需求从源分支拉临时分支（<源分支>-<key>，--base 指定源分支，开工前必须先与开发者确认）+ 主处理锁；depends-on 未「已完成」则排队（等价 MCP start_feature）")
  .requiredOption("--key <key>", "功能标识，如 user-export")
  .requiredOption("--type <type>", "任务类型：新需求/延续/变更/缺陷/重构/验证续作")
  .requiredOption("--session <id>", "Session 标识，如 S-2026-12-08-01")
  .option("--title <title>", "功能标题")
  .option("--base <branch>", "源分支：临时分支从它创建并命名为 <源分支>-<key>；不传默认当前分支；开工前必须先与开发者确认")
  .option("--depends-on <keys>", "依赖的功能 key，逗号分隔", (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean), [] as string[])
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    assertWorkKey(opts.key);
    const repos = writable();
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const r = new BranchService(repos, project).startFeature(opts.key, opts.type, opts.session, opts.title, opts.dependsOn, opts.base);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.queued ? 2 : 0); // 排队退出码 2，便于脚本判断
  });

program
  .command("update-status")
  .description("更新功能状态与主处理 Session（等价 MCP update_feature_status）")
  .requiredOption("--key <key>")
  .requiredOption("--status <status>", "待澄清/待确认/排队中/开发中/验证中/阻塞/已完成")
  .option("--session <id>")
  .option("--title <title>")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    assertWorkKey(opts.key);
    const repos = writable();
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const f = new FeatureService(repos, project).updateStatus(opts.key, opts.status, opts.session, opts.title);
    console.log(`${f.key} → ${f.status}（主 Session：${f.mainSession || "无"}）`);
  });

program
  .command("append-session")
  .description("追加会话记录到 会话记录.md 并登记本地库（等价 MCP append_session）")
  .requiredOption("--key <key>")
  .requiredOption("--title <title>")
  .requiredOption("--content <content>", "Markdown 正文")
  .requiredOption("--started-at <time>", "开始时间，如 2026-12-08T17:00:00+08:00")
  .option("--ended-at <time>")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    assertWorkKey(opts.key);
    const repos = writable();
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const r = new FeatureService(repos, project).appendSession(opts.key, opts.title, opts.content, opts.startedAt, opts.endedAt ?? null);
    console.log(`已追加：${r.path}（第 ${r.seq} 条会话）`);
  });

program
  .command("record-decision")
  .description("追加决策记录到 决策记录.md 并登记本地库（等价 MCP record_decision）")
  .requiredOption("--key <key>")
  .requiredOption("--title <title>")
  .requiredOption("--body <body>", "背景/选项/决策与理由/影响/确认依据")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    assertWorkKey(opts.key);
    const repos = writable();
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const r = new FeatureService(repos, project).appendDecision(opts.key, opts.title, opts.body);
    console.log(`已追加：${r.path}（D-${r.seq}）`);
  });

program
  .command("lock")
  .description("功能主处理锁：acquire 获取 / release 释放（--force 强制，需事后说明理由）")
  .argument("<action>", "acquire 或 release")
  .requiredOption("--key <key>")
  .requiredOption("--session <id>")
  .option("--revision <id>", "按 next 或 collaboration 中对应功能的最新快照复核后取锁或释放")
  .option("--force", "持有者失联时强制释放")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((action, opts) => {
    const repos = writable();
    if (action !== "acquire" && action !== "release") {
      console.error(`错误：未知动作 "${action}"，仅支持 acquire / release`);
      process.exit(1);
    }
    if (action === "acquire") {
      const r = acquireProjectLock(repos, opts.root, opts.key, opts.session, opts.revision);
      console.log(JSON.stringify(r));
      process.exit(r.acquired ? 0 : 1);
    }
    checkSession(opts.key, opts.session);
    if (opts.revision !== undefined) {
      const released = releaseProjectLock(repos, opts.root, opts.key, opts.session, opts.revision);
      console.log(JSON.stringify({ released, forced: false }));
      process.exit(released ? 0 : 1);
    }
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const svc = new FeatureService(repos, project);
    if (opts.force) {
      svc.forceReleaseLock(opts.key);
      console.log(JSON.stringify({ released: true, forced: true }));
      return;
    }
    const released = svc.releaseLock(opts.key, opts.session);
    console.log(JSON.stringify({ released, forced: false }));
    process.exit(released ? 0 : 1);
  });

program
  .command("sync")
  .option("--committed", "只同步本次 Git 提交中的档案，供 post-commit 钩子使用")
  .description("反向同步：扫描仓库档案文件，建立/更新哈希基线（人工改过档案后执行；check 的漂移检测以此为依据）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((opts) => {
    const repos = writable();
    const resolver = new ProjectResolver(repos);
    const project = opts.committed ? resolver.lookup(opts.root) : resolver.resolve(opts.root).project;
    if (opts.committed) {
      if (realpathSync(opts.root) !== realpathSync(project.rootPath)) throw new Error("钩子目录未登记");
      assertProjectCurrent(project);
    }
    const sync = new SyncService(repos, project);
    const r = opts.committed ? sync.scanCommitted() : sync.scan();
    console.log(`扫描 ${r.scanned} 个档案文件：${r.changed} 个更新基线，${r.unchanged} 个无变化`);
  });

program
  .command("hook")
  .description("git hook 管理：install 安装 post-commit 自动同步钩子（每次 commit 后自动 twig sync，消除忘同步导致的漂移误报）/ uninstall 卸载（恢复原钩子备份）")
  .argument("<action>", "install 或 uninstall")
  .option("--root <path>", "仓库根目录", process.cwd())
  .action((action, opts) => {
    const svc = new HookService(resolve(opts.root));
    if (action === "install") {
      const r = svc.install();
      console.log(`✔ post-commit 钩子已安装：${r.hookPath}${r.installed ? "" : "（内容未变化，幂等跳过写入）"}`);
      if (r.backupPath) console.log(`  原 post-commit 已备份至 ${r.backupPath}（可执行的原钩子会继续调用）`);
      return;
    }
    if (action === "uninstall") {
      try {
        const r = svc.uninstall();
        if (!r.removed) console.log("未发现 twig 安装的 post-commit 钩子，未做任何改动");
        else if (r.restoredFrom) console.log(`✔ 已卸载并恢复原钩子：${r.hookPath}（来自备份 ${r.restoredFrom}）`);
        else console.log(`✔ 已卸载并删除：${r.hookPath}`);
      } catch (e) {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
      }
      return;
    }
    console.error(`错误：未知动作 "${action}"，仅支持 install / uninstall`);
    process.exit(1);
  });

program
  .command("diff-spec")
  .description("规范版本 diff（不传版本则对比最早与最新）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .option("--from <version>")
  .option("--to <version>")
  .action((opts) => {
    console.log(readLocal(r => new SpecService(r).diffVersions(new ProjectResolver(r).lookup(opts.root), opts.from, opts.to)));
  });

program
  .command("upgrade-spec")
  .description("规范升级助手：以当前内置模板为新版本——递增写入 spec_versions + 三方合并物化仓库规范文件（基线 v当前 × 本地文件 × 新模板：本地增量保留、模板修正落入，无法裁决处写入 <<<<<<< / >>>>>>> 冲突标记并留痕决策记录）+ 自动追加含 diff 摘要的决策记录；--all 批量升级全部已登记项目（等价 MCP upgrade_spec）")
  .option("--root <path>", "仓库根目录", process.cwd())
  .option("--all", "对所有已登记项目执行（逐项目独立成败，汇总报告）")
  .option("--to <version>", "显式指定新版本号（必须大于当前版本，默认按当前版本递增修订号，如 1.0.1-twig → 1.0.2）")
  .option("--dry-run", "只读预演，输出目标版本、冲突和执行计划")
  .option("--plan <fingerprints>", "按预演指纹执行，输入变化则跳过（其余选项保持一致）")
  .option("--force", "放弃三方合并，直接采用模板内容覆盖规范文件（本地修改被覆盖、死文件被重建，决策记录正文留痕）")
  .action((opts) => {
    if (opts.dryRun || opts.plan !== undefined) {
      const report = plannedUpgrade(opts, writable);
      console.log(opts.dryRun ? "只读预演（未写入）" : "按预演计划执行");
      for (const item of report.results) {
        const r = item.result;
        if (!r) {
          console.log(`${item.name}：${item.error?.startsWith("目录不存在") ? "跳过" : "失败"}，${item.error}`);
          continue;
        }
        console.log(`${item.name}：v${r.fromVersion} → v${r.version} ${r.status} ${r.specPath ?? ""}`);
        if (r.wouldSeed) console.log("  将播种初始规范版本");
        if (r.localEditsOverridden) console.log("  --force 覆盖本地修改");
        if (r.revive) console.log("  --force 重建已删除规范");
        if (r.deadFileSkipped) console.log("  已删除，跳过物化");
        if (r.conflictCount) console.log(`  ${r.conflictCount} 处冲突，需人工裁决`);
        if (r.decisionPath) console.log(`  决策记录：${r.decisionPath}`);
        if (r.summary) console.log(r.summary);
      }
      const s = report.summary;
      console.log(`---- 汇总：${s.total} 项目 / ${s.changes} 升级 / ${s.latest} 已最新 / ${s.overrides} 覆盖 / ${s.conflicts} 处冲突 / ${s.skipped} 跳过 / ${s.failed} 失败`);
      if (report.plan) console.log(`保留相同升级选项，将 --dry-run 替换为 --plan ${report.plan}`);
      if (s.failed) process.exitCode = 1;
      return;
    }
    const repos = writable();
    const spec = new SpecService(repos);
    if (opts.all) {
      const results = spec.upgradeAll({ to: opts.to, force: opts.force });
      for (const r of results) {
        if (!r.ok && r.error?.startsWith("目录不存在")) {
          console.log(`⊘ ${r.name}：目录不存在，跳过（未做任何写入）`);
        } else if (!r.ok) console.log(`✗ ${r.name}：失败——${r.error}`);
        else if (r.result!.conflictCount) console.log(`⚠ ${r.name}：${r.result!.conflictCount} 处冲突，待人工裁决（v${r.result!.version}）`);
        else if (r.result!.deadFileSkipped) console.log(`⊘ ${r.name}：已删除，跳过物化（v${r.result!.version}）`);
        else if (r.result!.upgraded) console.log(`✔ ${r.name}：v${r.result!.fromVersion} → v${r.result!.version}`);
        else console.log(`✔ ${r.name}：已是最新（v${r.result!.version}）`);
      }
      const upgraded = results.filter((r) => r.ok && r.result!.upgraded).length;
      const latest = results.filter((r) => r.result?.status === "已是最新").length;
      const conflicts = results.reduce((count, r) => count + (r.result?.conflictCount ?? 0), 0);
      const deleted = results.filter((r) => r.result?.deadFileSkipped).length;
      const missing = results.filter((r) => !r.ok && r.error?.startsWith("目录不存在")).length;
      const failed = results.filter((r) => !r.ok && !r.error?.startsWith("目录不存在")).length;
      console.log(`---- 汇总：${upgraded} 升级 / ${latest} 已最新 / ${missing} 跳过（目录不存在） / ${failed} 失败 / ${conflicts} 处冲突 / ${deleted} 跳过物化`);
      process.exit(failed > 0 ? 1 : 0);
    }
    const { project } = new ProjectResolver(repos).resolve(opts.root);
    const r = spec.upgrade(project, { to: opts.to, force: opts.force });
    if (!r.upgraded) {
      if (r.conflictCount) console.log(`⚠ ${project.name}：${r.conflictCount} 处冲突，待人工裁决，未重复写入`);
      else if (r.deadFileSkipped) console.log(`⊘ ${project.name}：已删除，跳过物化，可用 --force 恢复`);
      else console.log(`✔ ${project.name}：已是最新（v${r.version}），未产生任何写入`);
      return;
    }
    console.log(`✔ 规范已升级：${project.name} v${r.fromVersion} → v${r.version}`);
    if (!r.deadFileSkipped) console.log(`  物化：${r.specPath}`);
    console.log(`  决策记录：${r.decisionPath}（D-${r.decisionSeq}）`);
    if (r.localEditsOverridden) console.log("  ⚠️ 本次 --force 覆盖了对规范文件的本地修改（已在决策记录正文留痕）");
    if (r.conflictCount) console.log(`  ⚠️ 合并存在 ${r.conflictCount} 处冲突，已写入 <<<<<<< / >>>>>>> 标记（见决策记录），需人工裁决`);
    if (r.deadFileSkipped) console.log("  ⊘ 规范文件此前已被本地删除，按死文件不复活原则未重建（仅库内版本递增）");
    console.log("  变更摘要：");
    console.log(r.summary);
  });

program
  .command("web")
  .description("启动 Web 可视化看板（默认 127.0.0.1:8577，自检/同步/开工登记/状态流转）")
  .option("--port <port>", "端口号", "8577")
  .option("--host <host>", "监听地址（默认仅本机）", "127.0.0.1")
  .action(async (opts) => {
    const { startWebServer } = await import("./web/server.js");
    try {
      const handle = await startWebServer(undefined, Number(opts.port), opts.host);
      console.log(`✔ twig 看板已启动: http://${handle.host.includes(":") ? `[${handle.host}]` : handle.host}:${handle.port}`);
      console.log("  按 Ctrl+C 停止");
    } catch (e) {
      console.error(`✗ 看板启动失败：${e instanceof Error ? e.message : e}`);
      process.exit(1);
    }
  });

program
  .command("serve", { isDefault: true })
  .description("以 stdio 启动 MCP Server（供 Agent 客户端注册，默认命令）")
  .action(async () => {
    const { startMcpServer } = await import("./mcp/server.js");
    await startMcpServer();
  });

function basename(p: string): string {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;
}

program.parseAsync(process.argv).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
