import type { Command } from "commander";
import { z } from "zod";
import { briefTerm } from "./services/brief.js";
import { integer, project, rejectSecrets } from "./teamRemoteCli.js";
import { writeJsonLine } from "./teamWatchCli.js";

// Never redact after measuring the payload. Fail closed if an injected credential is present.
function printBrief(value: unknown) {
  const json = JSON.stringify(value);
  rejectSecrets(json, true);
  return writeJsonLine(json);
}

const remoteBrief = z.strictObject({
  project: z.string(), task: z.string(), budget: z.int(), used: z.int(),
  truncated: z.boolean(), incompleteRules: z.boolean(), omitted: z.int().nonnegative(),
  items: z.array(z.strictObject({
    kind: z.string(), key: z.string(), source: z.string(), text: z.string(),
    revision: z.int().optional(), required: z.boolean().optional(),
    excerpt: z.boolean().optional(), reason: z.string().optional(),
  })),
});

function options(cmd: Command) {
  return cmd.allowExcessArguments(false)
    .option("--query <text>", "优先选取与关键词相关的资料")
    .option("--budget <n>", "紧凑 JSON 上限，1024–32768 UTF-8 字节，默认 8192", integer)
    .option("--repos <repos...>", "仅在本机补充代码关联，显式指定 alias=目录")
    .option("--symbol <text>", "本地代码图谱检索词，需 --repos")
    .option("--indexed", "只读复用本地图谱索引，需 --repos")
    .option("--full", "提高本地图谱扫描上限，需 --repos");
}

export function registerBrief(program: Command, team: Command) {
  options(program.command("brief").description("只读组装本机功能简报，输出 JSON")
    .requiredOption("--key <key>", "已建档的功能标识").option("--root <dir>", "项目目录"))
    .action(async ({ key, ...opts }) => {
      const { localBrief } = await import("./services/localBrief.js");
      await printBrief(localBrief({ feature_key: key, ...opts }));
    });

  options(project(team.command("brief").description("只读组装团队任务简报，输出 JSON"))
    .requiredOption("--task <key>", "团队任务标识"))
    .action(async ({ project, task, budget, query, url, repos, symbol, indexed, full }) => {
      const term = briefTerm.optional();
      if (!term.safeParse(query).success || !term.safeParse(symbol).success ||
        (!repos && (symbol !== undefined || indexed || full))) {
        throw new Error("请核对查询词、--repos 和本地图谱参数");
      }
      const { endpoint, withClient } = await import("./services/teamGitClient.js");
      const data = await withClient(endpoint(url), project,
        call => call("team_brief", { task, budget, query }));
      const parsed = remoteBrief.safeParse(data);
      if (!parsed.success || parsed.data.project !== project || parsed.data.task !== task ||
        parsed.data.budget !== (budget ?? 8192) || parsed.data.used > parsed.data.budget ||
        parsed.data.used !== Buffer.byteLength(JSON.stringify(data))) throw new Error("团队简报响应无效");
      if (!repos) return printBrief(data);

      // Only caller-supplied paths may reach the local scanner. No graph data goes back to the server.
      const { briefGraph } = await import("./services/briefGraph.js");
      const { packBrief } = await import("./services/brief.js");
      const brief = parsed.data;
      const title = brief.items.find(i => i.kind === "task")?.text.split("\n")[0];
      const local = briefGraph({ repos, symbol, indexed, full }, [query ?? "", task, title ?? ""]);
      await printBrief(packBrief({ ...brief, query, items: [...brief.items, ...local.items],
        truncated: brief.truncated || local.truncated }));
    });
}
