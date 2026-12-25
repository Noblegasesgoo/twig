import { writeSync } from "node:fs";
import type { Command } from "commander";

export function teamSecrets() {
  return [process.env.TWIG_TEAM_TOKEN, process.env.TWIG_TEAM_LEASE]
    .map(value => value?.trim()).filter((secret): secret is string => !!secret);
}

export async function writeTeamJson(data: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const secrets = teamSecrets();
  // 仅脱敏文本，避免短租约占位符（例如 "1"）改写 JSON 结构、数字、消息 ID 和游标。
  const text = JSON.stringify(data, (key, value) => {
    if (typeof value !== "string") return value;
    if (/^(type|kind|scope|action|role|status|state)$/.test(key) && value.length < 43) return value;
    if (/^(id|replyTo|nextBefore|after|nextCursor|cursor|changeCursor)$/.test(key) &&
      /^(?:[a-f0-9]{32}){1,2}$/.test(value)) return value;
    if (/^(createdAt|readAt|asOf|expiresAt|updatedAt)$/.test(key) && Number.isFinite(Date.parse(value))) return value;
    for (const secret of secrets) value = value.replaceAll(secret, "[redacted]");
    return value;
  });
  await writeJsonLine(text, signal);
}

export async function writeJsonLine(text: string, signal?: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    // 管道断开时 Node 先通知写回调，再发出 error 事件。两者都要处理。
    const output = process.stdout;
    const abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    output.once("error", reject);
    output.write(text + "\n", error => {
      signal?.removeEventListener("abort", abort);
      if (error) return reject(error);
      output.off("error", reject);
      resolve();
    });
  });
}

export async function streamTeam(run: (signal: AbortSignal, emit: (data: unknown) => Promise<void>) => Promise<void>) {
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await run(signal, data => writeTeamJson(data, signal));
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    // 下游保持连接但停止读取时，未完成的管道写入会让 Node 永久等待。
    // 仅显式中断并清理完连接和统计后才退出，当前行没有推进游标。
    if (signal.aborted && process.stdout.writableLength) process.exit(0);
  }
}

export function registerTeamWatch(team: Command) {
  team.command("watch").allowExcessArguments(false).description("读取团队上下文及持续补读项目变更（JSONL，默认只读）")
    .option("--url <url>", "团队 MCP 地址（TWIG_TEAM_URL）")
    .requiredOption("--project <id>", "团队项目")
    .requiredOption("--agent <id>", "本机消费端标识，小写字母、数字、下划线或连字符")
    .option("--feature <key>", "启动上下文聚焦的任务键")
    .option("--full", "继续翻页读取完整启动上下文")
    .option("--inbox", "同时提醒本人未读数变化，不输出消息正文，不确认已读")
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
      await streamTeam(async (signal, emit) => {
        let finished = false;
        try {
          await watchTeam(opts, emit, signal, metrics);
          finished = true;
        } finally {
          if (metrics) {
            const status = signal.aborted ? "stopped" : finished ? "completed" : "failed";
            // CLI 遇错会立即退出。同步写一行，诊断管道关闭时仍保留原有结果。
            try { writeSync(2, JSON.stringify(metrics.report(status)) + "\n"); }
            catch { /* 统计失败不影响补读 */ }
          }
        }
      });
    });
}
