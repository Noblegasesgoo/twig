import { registerTeamDoctor } from "./teamDoctorCli.js";
import { registerTeamBackup } from "./teamBackupCli.js";
import { registerTeamReports } from "./teamReportsCli.js";
import { integer, project as remoteProject, remote } from "./teamRemoteCli.js";
import { registerTeamMessages } from "./teamMessagesCli.js";
import { registerTeamRun } from "./teamRunCli.js";
import { registerTeamWork } from "./teamWorkCli.js";
import { registerBrief } from "./briefCli.js";
import { registerTeamScan } from "./teamScanCli.js";
import { registerTeamWatch } from "./teamWatchCli.js";
import { registerTeamGit } from "./teamGitCli.js";
import { registerTeamImport } from "./teamImportCli.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import type { TeamService } from "./services/teamService.js";

/** Only the host can issue admin credentials. No admin methods are exposed over MCP. */
export function registerTeamCommands(program: Command): void {
  // 独立输出配置由所有团队子命令继承，在 preAction 之前同样避免错误回显凭据。
  const team = new Command("team").configureOutput({
    outputError: (message, write) => write(message.includes("=")
      ? "参数有误，请通过 --help 检查选项，勿在命令行传递令牌或租约。\n"
      : message.replace(/[a-zA-Z0-9_-]{43,}/g, "[redacted]")),
  })
    .description("管理独立的团队数据库与远程 MCP 服务")
    .option("--data-dir <dir>", "团队数据目录（TWIG_TEAM_HOME，默认 ~/.twig-team）");

  program.addCommand(team);
  registerBrief(program, team);
  registerTeamScan(team);
  registerTeamGit(team);
  registerTeamImport(team);
  registerTeamWatch(team);
  registerTeamMessages(team);
  registerTeamWork(team);
  registerTeamRun(team);
  registerTeamReports(team);
  registerTeamDoctor(team);

  remoteProject(team.command("delivery").description("只读查看团队任务或计划的交付状态与历史"))
    .requiredOption("--key <key>", "任务或计划键")
    .action(opts => remote(opts, call => call("team_delivery", { key: opts.key })));
  registerTeamBackup(team);

  remoteProject(team.command("my-permissions").description("向团队服务查询本人在项目中的实际权限"))
    .action(opts => remote(opts, call => call("team_permissions")));

  team.command("permissions <project> <member>").description("主机查看或收紧成员的项目权限")
    .allowExcessArguments(false)
    .option("--role <role>", "修改时复核读取到的项目角色 reader 或 editor")
    .option("--grant-version <n>", "复核读取到的 grantVersion，防止撤权后重新授权使旧操作生效", integer)
    .option("--deny <keys...>", "替换限制列表，可用 tasks plans records memory messages sources")
    .option("--reset", "清空限制，恢复项目角色的原权限")
    .option("--revision <n>", "更新或重置前必须读取当前权限版本", integer)
    .action((project, member, opts) => {
      const write = opts.deny || opts.reset;
      if ((!write && (opts.role !== undefined || opts.grantVersion !== undefined)) ||
        (opts.deny && opts.reset) || Boolean(write) !== (opts.revision !== undefined))
        throw new Error("仅修改时提供 --revision，并且只选 --deny 或 --reset 之一");
      const input = { project, member, ...(write && { expectedRevision: opts.revision, expectedRole: opts.role, expectedGrant: opts.grantVersion,
        ...(opts.reset ? { action: "reset" } : { action: "update", denied: opts.deny }) }) };
      return withTeam(service => { console.log(JSON.stringify(service.hostPermissions(input), null, 2)); }, true);
    });

  async function withTeam(action: (service: TeamService) => void | Promise<void>, existing = false) {
    const dir: string = team.opts().dataDir ?? process.env.TWIG_TEAM_HOME ?? join(homedir(), ".twig-team");
    if (!dir.trim()) throw new Error("请指定有效的团队数据目录");
    if (existing && process.env.TWIG_TEAM_DATABASE_URL === undefined && process.env.TWIG_TEAM_DATABASE_URL_FILE === undefined &&
      !existsSync(join(dir, "team.db"))) throw new Error("未找到团队数据库，请核对团队数据目录");
    const { TeamService } = await import("./services/teamService.js");
    const service = new TeamService(resolve(dir));
    try {
      await action(service);
    } finally {
      service.close();
    }
  }

  const db = team.command("db").description("配置独立 MySQL 或 PostgreSQL 团队库");
  db.command("upgrade").description("停服备份后，将已配置的外部团队库从 v1 升至 v2，禁止旧服务接入")
    .action(async () => {
      const { initializeTeamDatabase } = await import("./storage/repositories.js");
      console.log(`已核对 ${initializeTeamDatabase(true)} 团队库 v2`);
    });
  db.command("init").description("仅在 TWIG_TEAM_DATABASE_URL 或其 _FILE 指向的专用空库建表")
    .action(async () => {
      const { initializeTeamDatabase } = await import("./storage/repositories.js");
      console.log(`已初始化 ${initializeTeamDatabase()} 团队数据库`);
    });

  team.command("project").description("管理团队项目")
    .command("add <project>").description("添加项目，使用固定项目 ID 跨机器协作")
    .option("--name <name>", "项目显示名称，默认为项目 ID")
    .action((project, opts) => withTeam(service => {
      service.addProject(project, opts.name ?? project);
      console.log(`已创建项目 ${project}`);
    }));

  const member = team.command("member").description("管理成员和访问令牌");
  member.command("add <member>").description("新增成员，仅此一次输出令牌，默认无项目权限")
    .action(id => withTeam(service => { console.log(service.addMember(id)); }));
  member.command("rotate <member>").description("签发新令牌并使旧令牌失效，仅此一次输出新令牌")
    .action(id => withTeam(service => { console.log(service.rotate(id)); }));
  member.command("revoke <member>").description("撤销令牌，保留项目授权记录")
    .action(id => withTeam(service => {
      service.revoke(id);
      console.log(`已撤销 ${id} 的令牌`);
    }));

  team.command("grant <project> <member> <role>").description("设置项目角色（reader 可读共享内容、确认本人消息及管理个人订阅，editor 还可写入和发信）")
    .action((project, id, role) => {
      if (role !== "reader" && role !== "editor") throw new Error("项目角色须为 reader 或 editor");
      return withTeam(service => {
        service.grant(project, id, role);
        console.log(`${project} · ${id} · ${role}`);
      });
    });
  team.command("ungrant <project> <member>").description("移除成员的项目访问权限")
    .action((project, id) => withTeam(service => {
      service.ungrant(project, id);
      console.log(`已移除 ${id} 对 ${project} 的访问权限`);
    }));
  team.command("access").description("查看项目、成员与授权（JSON，不含令牌）")
    .action(() => withTeam(service => { console.log(JSON.stringify(service.access(), null, 2)); }));

  const admin = team.command("admin").description("启用、轮换或停用团队管理台专用令牌");
  admin.command("rotate").description("签发新的管理令牌并立即撤销旧令牌，仅输出一次")
    .action(() => withTeam(service => { console.log(service.adminRotate()); }));
  admin.command("revoke").description("停用管理令牌，保留成员访问和本机管理命令")
    .action(() => withTeam(service => {
      service.adminRevoke();
      console.log("已停用管理令牌");
    }));

  const invites = team.command("invite").description("管理新成员的一次性项目邀请");
  invites.command("create <project> <member>").description("创建私密邀请链接，仅显示一次")
    .option("--role <role>", "reader 或 editor", "reader")
    .option("--ttl-minutes <minutes>", "有效期 1 至 10080 分钟", "60")
    .option("--public-url <origin>", "成员访问服务的 HTTPS 源地址")
    .action(async (project, member, opts) => {
      const { inviteOrigin } = await import("./services/teamLinks.js");
      const origin = inviteOrigin(opts.publicUrl ?? process.env.TWIG_TEAM_PUBLIC_URL);
      if (!/^\d{1,5}$/.test(opts.ttlMinutes)) throw new Error("请指定整数分钟");
      await withTeam(service => {
        const { code, ...invite } = service.inviteCreate({
          project, member, role: opts.role, ttlMinutes: Number(opts.ttlMinutes),
        });
        console.log(JSON.stringify({ ...invite, url: origin + "/join#" + code }));
      });
    });
  invites.command("list").description("查看邀请状态，不显示邀请码")
    .action(() => withTeam(service => { console.log(JSON.stringify(service.inviteList(), null, 2)); }));
  invites.command("revoke <id>").description("撤销未使用的邀请")
    .action(id => withTeam(service => {
      service.inviteRevoke(id);
      console.log("邀请已撤销");
    }));

  team.command("serve").description("启动 Streamable HTTP MCP 团队服务（/mcp）")
    .option("--host <address>", "监听地址", process.env.TWIG_TEAM_HOST ?? "127.0.0.1")
    .option("--port <number>", "监听端口（0 自动分配）", process.env.TWIG_TEAM_PORT ?? "8578")
    .option("--public-url <url>", "HTTPS 反向代理公开地址，例如 https://twig.example.com")
    .action(async opts => {
      if (!/^\d{1,5}$/.test(opts.port) || Number(opts.port) > 65535) throw new Error("端口须为 0 到 65535 的整数");
      const { startTeamServer, validateTeamServer } = await import("./mcp/teamServer.js");
      const publicUrl = opts.publicUrl ?? (process.env.TWIG_TEAM_PUBLIC_URL || undefined);
      const options = { host: opts.host, port: Number(opts.port), publicUrl };
      validateTeamServer(options);
      await withTeam(async service => {
        const server = await startTeamServer(service, options);
        console.error(`twig team · ${server.host} · port ${server.port} · /mcp`);
        await new Promise<void>(done => {
          const stop = () => {
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
            done();
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        await server.close();
      });
    });
}
