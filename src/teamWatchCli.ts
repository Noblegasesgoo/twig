import { writeSync } from "node:fs";
import type { Command } from "commander";

export function registerTeamWatch(team: Command) {
  team.command("watch").description("读取团队上下文及持续补读项目变更（JSONL，默认只读）")
    .option("--url <url>", "团队 MCP 地址（TWIG_TEAM_URL）")
    .requiredOption("--project <id>", "团队项目")
    .requiredOption("--agent <id>", "本机消费端标识，小写字母、数字、下划线或连字符")
    .option("--feature <key>", "启动上下文聚焦的任务键")
    .option("--full", "继续翻页读取完整启动上下文")
    .option("--once", "本轮补读后退出，断线立即报错")
    .option("--metrics", "退出时向标准错误输出一行 JSON 聚合统计")
    .option("--interval <seconds>", "轮询间隔，2 至 60 秒", "15")
    .option("--renew", "显式允许为 --feature 续租（TWIG_TEAM_LEASE）")
    .option("--sync-git", "显式允许关联 --repo 后续本地提交到 --feature 任务")
    .option("--repo <dir>", "用于自动关联的本地仓库")
    .option("--repo-id <name>", "允许共享的团队仓库别名")
    .action(async opts => {
      const { watchTeam } = await import("./services/teamWatch.js");
      const metrics = opts.metrics ? new (await import("./services/teamWatchMetrics.js")).WatchMetrics() : undefined;
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      let finished = false;
      try {
        await watchTeam(opts, async message => {
          let output = JSON.stringify(message);
          for (const secret of [process.env.TWIG_TEAM_TOKEN, process.env.TWIG_TEAM_LEASE]) {
            if (secret) output = output.replaceAll(secret, "[redacted]");
          }
          await new Promise<void>((resolve, reject) => {
            process.stdout.write(output + "\n", error => error ? reject(error) : resolve());
          });
        }, controller.signal, metrics);
        finished = true;
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        if (metrics) {
          const status = !finished ? "failed" : controller.signal.aborted ? "stopped" : "completed";
          // CLI 遇错会立即退出。同步写一行，诊断管道关闭时仍保留原有结果。
          try { writeSync(2, JSON.stringify(metrics.report(status)) + "\n"); }
          catch { /* 统计失败不影响补读 */ }
        }
      }
    });
}
