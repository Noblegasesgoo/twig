import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import type { TeamService } from "./services/teamService.js";

/** Management stays on the server host. No admin methods are exposed over MCP. */
export function registerTeamCommands(program: Command): void {
  const team = program.command("team")
    .description("管理独立的团队数据库与远程 MCP 服务")
    .option("--data-dir <dir>", "团队数据目录（TWIG_TEAM_HOME，默认 ~/.twig-team）");

  async function withTeam(action: (service: TeamService) => void | Promise<void>) {
    const dir: string = team.opts().dataDir ?? process.env.TWIG_TEAM_HOME ?? join(homedir(), ".twig-team");
    if (!dir.trim()) throw new Error("请指定有效的团队数据目录");
    const { TeamService } = await import("./services/teamService.js");
    const service = new TeamService(resolve(dir));
    try {
      await action(service);
    } finally {
      service.close();
    }
  }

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

  team.command("grant <project> <member> <role>").description("设置成员的项目角色（reader 只读，editor 可读写）")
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

  team.command("serve").description("启动 Streamable HTTP MCP 团队服务（/mcp）")
    .option("--host <address>", "监听地址", process.env.TWIG_TEAM_HOST ?? "127.0.0.1")
    .option("--port <number>", "监听端口（0 自动分配）", process.env.TWIG_TEAM_PORT ?? "8578")
    .option("--public-url <url>", "HTTPS 反向代理公开地址，例如 https://twig.example.com")
    .action(async opts => {
      if (!/^\d{1,5}$/.test(opts.port) || Number(opts.port) > 65535) throw new Error("端口须为 0 到 65535 的整数");
      const { startTeamServer } = await import("./mcp/teamServer.js");
      const publicUrl = opts.publicUrl ?? (process.env.TWIG_TEAM_PUBLIC_URL || undefined);
      await withTeam(async service => {
        const server = await startTeamServer(service, { host: opts.host, port: Number(opts.port), publicUrl });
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
