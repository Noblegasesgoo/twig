import type { Command } from "commander";
import { rejectSecrets } from "./teamRemoteCli.js";

async function probe(url: URL) {
  try {
    const response = await fetch(url, {
      redirect: "error", credentials: "omit", headers: { "Cache-Control": "no-store" }, signal: AbortSignal.timeout(5000),
    });
    // Bound even chunked responses. Never echo the target, server text or network errors.
    if (response.status !== 200 || !/^application\/json\s*(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      return false;
    }
    if (!response.body) return false;
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 512) return false;
      parts.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
    return data?.ok === true && Object.keys(data).length === 1;
  } catch { return false; }
}

export function registerTeamDoctor(team: Command) {
  team.command("doctor").description("只读检查已部署团队服务的存活与就绪状态，无需令牌")
    .allowExcessArguments(false)
    .option("--url <url>", "HTTPS 源或 MCP 地址（TWIG_TEAM_URL，默认本机回环地址）")
    .action(async opts => {
      const { endpoint } = await import("./services/teamGitClient.js");
      let target = opts.url ?? process.env.TWIG_TEAM_URL;
      if (target === undefined) {
        const port = process.env.TWIG_TEAM_PORT ?? "8578";
        if (!/^\d{1,5}$/.test(port) || !Number(port) || Number(port) > 65535) throw new Error("请指定有效的团队端口");
        target = "http://127.0.0.1:" + port;
      }
      rejectSecrets(target, true);
      const base = endpoint(target);
      const [live, ready] = await Promise.all([probe(new URL("/healthz", base)), probe(new URL("/readyz", base))]);
      const advice = !live ? "检查服务进程、地址、端口、HTTPS 证书及代理转发。"
        : !ready ? "确认运行新版服务并转发 /readyz，再检查管理台部署健康、团队库与数据卷。" : "";
      console.log(JSON.stringify({ ok: live && ready, live, ready, advice }));
      if (!live || !ready) process.exitCode = 1;
    });
}
