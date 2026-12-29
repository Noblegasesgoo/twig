import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { packageVersion } from "../version.js";
import { inviteOrigin } from "./teamLinks.js";
import type { TeamTask, TeamTaskPage } from "../domain/types.js";

export class Offline extends Error {
  constructor() { super("团队连接暂不可用"); }
}

export function credential(name: "TWIG_TEAM_TOKEN" | "TWIG_TEAM_LEASE") {
  const value = process.env[name];
  if (!value || !/^[a-zA-Z0-9_-]{43}$/.test(value)) throw new Error("请安全注入 " + name);
  return value;
}

export function endpoint(value = process.env.TWIG_TEAM_URL) {
  const origin = value?.match(/^(https?:\/\/[^/?#@\\\s]+)(?:\/mcp|\/)?$/i)?.[1];
  if (!origin) throw new Error("请指定 --url 或 TWIG_TEAM_URL，格式为 https://主机/mcp");
  return inviteOrigin(origin) + "/mcp";
}

export type CallTeam = <T>(name: string, args?: Record<string, unknown>) => Promise<T>;

export async function withClient<T>(url: string, project: string, run: (call: CallTeam) => Promise<T>,
  signal?: AbortSignal) {
  if (!project || !/^[a-z0-9_-]{1,64}$/.test(project)) throw new Error("请指定有效的 --project");
  const token = credential("TWIG_TEAM_TOKEN");
  const client = new Client({ name: "twig", version: packageVersion() });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint(url)), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
    fetch: async (input, init) => {
      const timeout = AbortSignal.timeout(15000);
      const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
      const response = await fetch(input, { ...init, signal, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) throw new AccessDenied();
      return response;
    },
  });
  // 拒绝透传 SDK 异常，响应体和代理错误可能含凭据。
  async function request<R>(send: () => Promise<R>) {
    try { return await send(); }
    catch (e) {
      if (e instanceof AccessDenied || (e instanceof Error && "code" in e &&
        [400, 401, 403, 404].includes(Number(e.code)))) throw new AccessDenied();
      if (e instanceof Error && "code" in e && [-32600, -32601, -32602].includes(Number(e.code))) {
        throw new Error("团队 MCP 工具或参数不兼容，请核对服务版本");
      }
      throw new Offline();
    }
  }
  const call: CallTeam = async <R>(name: string, args = {}) => {
    const result = await request(() => client.callTool({ name, arguments: { ...args, project } }));
    const content = result.content;
    if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("团队响应格式错误");
    let data;
    try { data = JSON.parse(content[0].text); }
    catch { throw new Error("无法解析团队响应"); }
    if (result.isError) {
      switch (data?.code) {
        case "unauthorized": case "forbidden": throw new AccessDenied();
        case "unavailable": case "internal": throw new Offline();
        case "scope_required": throw new Error("任务范围不符合项目规范，请核对最新规则");
        case "capture_required": throw new Error("请先用 team_memory_capture 提交经验或跳过原因，再交接");
        case "conflict":
          if (name === "team_auto_claim") throw new Error("无可领取任务或本会话已持有候选任务，请先核对本人任务");
          if (name === "team_handoff_request") throw new Error("请求、任务或租约已变化，请刷新交接请求并核对任务");
          if (name === "team_message_send") throw new Error("请求号已用于其他消息，请核对后重试");
          if (name === "team_subscription_write") throw new Error("订阅版本或游标已变化，或已达到数量上限，请重新列出订阅");
          throw new Error("任务或租约已变化，请核对后重试");
        default: throw new Error("参数或游标无效，请核对服务版本、项目及本地同步位置");
      }
    }
    return data as R;
  };
  // 关闭传输层会同时中止握手、在途 HTTP 请求及 SDK 的响应计时器。
  const stop = () => { void client.close().catch(() => {}); };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await request(() => client.connect(transport));
    return await run(call);
  } finally {
    signal?.removeEventListener("abort", stop);
    await client.close().catch(() => {});
  }
}

class AccessDenied extends Error {
  constructor() { super("团队地址或授权无效，请核对地址、令牌和项目权限"); }
}

export async function activeTask(call: CallTeam, key: string, project: string) {
  const page = await call<TeamTaskPage>("team_task_list", { key, mine: true });
  const task: TeamTask | undefined = page.items[0];
  if (!task || task.project !== project || task.key !== key || task.state !== "active" ||
    !Number.isSafeInteger(task.revision) || task.revision < 1 || !task.expiresAt || !Number.isFinite(Date.parse(task.expiresAt))) {
    throw new Error("需要本人已领取且租约有效的任务");
  }
  return task;
}
