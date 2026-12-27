import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";

export function registerTeamBackup(team: Command) {
  const home = () => team.opts().dataDir ?? process.env.TWIG_TEAM_HOME ?? join(homedir(), ".twig-team");
  team.command("backup").description("停服后备份完整 SQLite 团队库和档案，主密钥须单独保管")
    .requiredOption("--output <dir>", "全新备份目录")
    .action(async opts => {
      const { backupTeam } = await import("./services/teamBackup.js");
      console.log(JSON.stringify(backupTeam(home(), opts.output)));
    });

  const input = (command: Command) => command.requiredOption("--input <dir>", "完整团队备份目录")
    .option("--sha256 <hex>", "与单独保管的清单 SHA-256 比对");
  input(team.command("verify").description("只读校验 SQLite 团队备份及其追加档案"))
    .action(async opts => {
      const { verifyTeamBackup } = await import("./services/teamBackup.js");
      console.log(JSON.stringify(verifyTeamBackup(opts.input, opts.sha256)));
    });
  input(team.command("restore").description("恢复到全新团队目录（--data-dir 或 TWIG_TEAM_HOME），拒绝覆盖"))
    .option("--dry-run", "只校验备份与目标，不写入")
    .action(async opts => {
      const { restoreTeam } = await import("./services/teamBackup.js");
      console.log(JSON.stringify(restoreTeam(opts.input, home(), opts)));
    });
}
