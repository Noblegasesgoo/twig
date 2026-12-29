import type { Command } from "commander";

export function registerTeamGit(team: Command) {
  team.command("git").allowExcessArguments(false).description("只读预览本地提交统计，显式 --sync 后追加到本人团队任务")
    .option("--repo <dir>", "本地仓库目录", ".")
    .option("--repo-id <name>", "允许共享的团队仓库别名")
    .option("--commit <hash>", "完整小写提交哈希，默认 HEAD")
    .option("--sync", "确认共享提交编号、平台、指定别名和文件计数")
    .option("--url <url>", "团队 MCP 地址（TWIG_TEAM_URL）")
    .option("--project <id>", "团队项目")
    .option("--task <key>", "本人已领取的任务（租约由 TWIG_TEAM_LEASE 注入）")
    .action(async opts => {
      const { gitSummary, linkCommit } = await import("./services/teamGit.js");
      if (!opts.sync) {
        console.log(JSON.stringify(gitSummary(opts.repo, opts.commit, opts.repoId)));
        return;
      }
      if (!opts.project || !opts.task) throw new Error("--sync 需指定 --project 和 --task");
      const { withClient, endpoint, activeTask, credential } = await import("./services/teamGitClient.js");
      credential("TWIG_TEAM_LEASE");
      await withClient(endpoint(opts.url), opts.project, async call => {
        const task = await activeTask(call, opts.task, opts.project);
        const summary = gitSummary(opts.repo, opts.commit, opts.repoId, task.scope);
        const result = await linkCommit(call, task, summary);
        console.log(JSON.stringify({ summary, revision: result.revision, appended: result.revision !== task.revision }));
      });
    });
}
