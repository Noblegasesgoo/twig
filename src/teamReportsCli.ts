import { once } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Command } from "commander";

function positive(input: string) {
  if (!/^[1-9]\d{0,15}$/.test(input) || !Number.isSafeInteger(Number(input))) throw new Error("请指定正整数");
  return Number(input);
}

export function registerTeamReports(team: Command): void {
  team.command("reports <project>").description("查看指定项目协作统计和审计，仅限服务主机")
    .allowExcessArguments(false)
    .option("--actor <id>", "仅查该操作者的审计，可用 @host 或 @admin")
    .option("--action <action>", "仅查该审计动作，如 task.claim")
    .option("--from <time>", "事件起点（含，带时区 ISO 时间）")
    .option("--until <time>", "事件终点（不含，带时区 ISO 时间）")
    .option("--before <id>", "仅查该 ID 之前的审计", positive)
    .option("--limit <n>", "审计每页 1 至 200 条，默认 25", positive)
    .option("--export", "导出全部匹配审计至标准输出，每行一条 JSON")
    .action(async (project, opts) => {
      const dir: string = team.opts().dataDir ?? process.env.TWIG_TEAM_HOME ?? join(homedir(), ".twig-team");
      if (!dir.trim()) throw new Error("请指定有效的团队数据目录");
      if (process.env.TWIG_TEAM_DATABASE_URL === undefined && process.env.TWIG_TEAM_DATABASE_URL_FILE === undefined &&
        !existsSync(join(dir, "team.db"))) throw new Error("未找到团队数据库，请核对团队数据目录");
      const { TeamService } = await import("./services/teamService.js");
      const service = new TeamService(resolve(dir));
      try {
        const { export: exporting, ...filters } = opts;
        if (!exporting) {
          console.log(JSON.stringify(service.hostReports({ project, ...filters }), null, 2));
          return;
        }
        let before = filters.before;
        do {
          const { items, nextBefore } = service.hostReportAudit({ project, ...filters, before, limit: filters.limit ?? 200 });
          for (const item of items) {
            if (!process.stdout.write(JSON.stringify(item) + "\n")) await once(process.stdout, "drain");
          }
          before = nextBefore;
        } while (before !== null);
      } finally { service.close(); }
    });
}
