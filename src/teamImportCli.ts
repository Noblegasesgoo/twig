import type { Command } from "commander";
import { project } from "./teamRemoteCli.js";
import { writeTeamJson } from "./teamWatchCli.js";

export function registerTeamImport(team: Command) {
  project(team.command("import").description("先离线预览已有规范或单个功能六份档案，确认后仅在团队端新建"))
    .requiredOption("--root <dir>", "本机项目根目录，不会修改本机档案")
    .option("--key <key>", "迁入索引中的一个功能，含会话记录等全部六份原文")
    .option("--spec", "单独迁入 workflow 规范，按团队策略直接发布或送审")
    .option("--apply <planHash>", "核对共享范围后，用原参数和预览摘要确认迁入")
    .action(async opts => {
      const { importToTeam } = await import("./services/teamImport.js");
      await writeTeamJson(await importToTeam(opts));
    });
}
