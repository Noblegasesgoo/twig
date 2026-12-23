import type { Command } from "commander";
import { teamSecrets, writeTeamJson } from "./teamWatchCli.js";
import type { CallTeam } from "./services/teamGitClient.js";

type Options = { url?: string; project: string };
export const project = (command: Command) => command
  .allowExcessArguments(false)
  .hook("preAction", cmd => rejectSecrets(JSON.stringify([cmd.processedArgs, cmd.opts()]), true))
  .requiredOption("--project <id>", "团队项目")
  .option("--url <url>", "团队 MCP 地址（TWIG_TEAM_URL）");

export function rejectSecrets(text: string, metadata = false) {
  if (teamSecrets().some(secret => (!metadata || secret.length === 43) && text.includes(secret))) {
    throw new Error("禁止发送凭证");
  }
}

export function integer(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("请提供非负整数");
  return Number(value);
}

export function pageSize(value: string) {
  const size = integer(value);
  if (size < 1 || size > 20) throw new Error("每页须为 1 至 20 条");
  return size;
}

export async function remote(opts: Options, action: (call: CallTeam) => Promise<unknown>) {
  const { endpoint, withClient } = await import("./services/teamGitClient.js");
  await writeTeamJson(await withClient(endpoint(opts.url), opts.project, action));
}

export async function readContent(max = 2048) {
  if (process.stdin.isTTY) throw new Error("请通过标准输入传入内容");
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > max * 4) throw new Error("输入过长");
    parts.push(chunk);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)).replace(/\r?\n$/, "");
  if (!text.trim() || text.length > max) throw new Error("输入不能为空或超过长度限制");
  rejectSecrets(text);
  return text;
}
