import { Command } from "commander";
import { integer, pageSize, project, remote } from "./teamRemoteCli.js";

export function registerTeamRun(team: Command) {
  // Commander 先于 preAction 报告未知选项，不能在错误中回显 --token=… 等误传的凭证。
  // 独立创建命令，避免修改所有父子命令共享的输出配置。
  function command(name: string) {
    const cmd = new Command(name).configureOutput({
      outputError: (message, write) => write(message.includes("=")
        ? "参数有误，请通过 --help 检查选项，勿在命令行传递令牌或租约。\n"
        : message.replace(/[a-zA-Z0-9_-]{43,}/g, "[redacted]")),
    });
    team.addCommand(cmd);
    return cmd;
  }

  project(command("runs").description("只读查看每个任务的最新执行状态（JSON）"))
    .option("--key <key>", "仅查看指定任务")
    .option("--offset <n>", "上页 nextOffset", integer)
    .option("--limit <n>", "每页 1 至 20 条，默认 10", pageSize)
    .action(async opts => {
      const { listRuns } = await import("./services/teamRunClient.js");
      await remote(opts, call => listRuns(call, opts));
    });

  project(command("run").description("执行 -- 后的本机命令，仅上报步骤、心跳及结果，不续租"))
    .usage("--project <id> --key <key> [options] -- <command...>")
    .requiredOption("--key <key>", "已领取的任务，租约由 TWIG_TEAM_LEASE 或 --lease-file 提供")
    .option("--lease-file <file>", "读取领取时保存的私有租约文件（0600）")
    .option("--step <step>", "plan、code、test、build、review 或 other", "other")
    .argument("<command...>")
    .action(async (args: string[], opts) => {
      // Commander 去掉了分隔符；只允许逐字匹配原始 -- 之后的完整参数。
      const raw = process.argv;
      const split = raw.indexOf("--");
      if (split < 0 || team.opts().dataDir === "--" || Object.values(opts).includes("--") ||
        !args[0] || split + 1 + args.length !== raw.length ||
        args.some((arg, i) => arg !== raw[split + 1 + i]))
        throw new Error("请用 -- 分隔要在本机执行的命令");
      const { runLocal } = await import("./services/teamRunClient.js");
      process.exitCode = await runLocal(opts, args);
    });
}
