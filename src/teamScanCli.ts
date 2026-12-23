import type { Command } from "commander";
import type { ScanOptions } from "./domain/teamScan.js";

export function registerTeamScan(team: Command): void {
  team.command("scan <repos...>")
    .description("本机只读扫描多个 alias=目录，预览待审核知识（不上传）")
    .option("--kind <kinds>", "逗号分隔类型 stack,rule,archive,api,table,impact")
    .option("--repo <alias>", "只显示指定仓库的条目")
    .option("--query <text>", "按关键字筛选标题、摘要和路径")
    .option("--full", "按批次遍历大仓库，不保留索引")
    .option("--incremental", "自动分片，使用本机私有索引复用未变化文件的提取结果")
    .option("--resume", "用相同仓库和筛选参数恢复中断扫描，重新核对文件内容")
    .option("--max-batches <n>", "新增解析达到指定批数后暂停，仅用于增量或续扫", Number)
    .option("--json", "输出完整 JSON 预览")
    .action(async (repos: string[], opts: ScanOptions & { json?: boolean }) => {
      const { scanTeam } = await import("./services/teamScan.js");
      const report = scanTeam(repos, opts);
      if (opts.json) return console.log(JSON.stringify(report, null, 2));
      console.log("本机预览 · 未上传 · 共享前请逐条复核内容与来源");
      if (report.scan) {
        const { complete, batches, parsed, reused } = report.scan;
        console.log(`${complete ? "扫描结束" : "已暂停"} · ${batches} 批 · 新解析 ${parsed} 份 · 复用 ${reused} 份`);
        if (!complete) return console.log("未输出部分预览。用原仓库和筛选参数加 --resume 继续。");
      }
      for (const r of report.repositories) {
        const reasons = [];
        if (r.limits?.bytes) reasons.push(`读取额度不足 ${r.limits.bytes} 个文件`);
        if (r.limits?.knowledge) reasons.push(`技术索引不足 ${r.limits.knowledge} 个文件`);
        if (r.limits?.depth) reasons.push(`目录过深 ${r.limits.depth} 处`);
        if (r.limits?.entries) reasons.push("遍历条目达上限");
        const warning = r.truncated ? " · 已截断 · " + reasons.join("，") : "";
        console.log(`${r.repo} · 计入 ${r.files} 个文件 · 跳过 ${r.skipped} 项${warning}`);
      }
      for (const item of report.items) {
        console.log(`\n[${item.kind}] ${item.title} · ${item.repo}/${item.source}\n${item.summary}`);
      }
      console.log(`\n共 ${report.items.length} 条候选知识`);
    });
}
