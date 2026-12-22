import type { Command } from "commander";
import type { ScanOptions } from "./domain/teamScan.js";

export function registerTeamScan(team: Command): void {
  team.command("scan <repos...>")
    .description("本机只读扫描多个 alias=目录，预览待审核知识（不上传）")
    .option("--kind <kinds>", "逗号分隔类型 stack,rule,archive,api,table,impact")
    .option("--repo <alias>", "只显示指定仓库的条目")
    .option("--query <text>", "按关键字筛选标题、摘要和路径")
    .option("--json", "输出完整 JSON 预览")
    .action(async (repos: string[], opts: ScanOptions & { json?: boolean }) => {
      const { scanTeam } = await import("./services/teamScan.js");
      const report = scanTeam(repos, opts);
      if (opts.json) return console.log(JSON.stringify(report, null, 2));
      console.log("本机预览 · 未上传 · 共享前请逐条复核内容与来源");
      for (const r of report.repositories) {
        console.log(`${r.repo} · 检查 ${r.files} 个文件 · 跳过 ${r.skipped} 项${r.truncated ? " · 已截断" : ""}`);
      }
      for (const item of report.items) {
        console.log(`\n[${item.kind}] ${item.title} · ${item.repo}/${item.source}\n${item.summary}`);
      }
      console.log(`\n共 ${report.items.length} 条候选知识`);
    });
}
