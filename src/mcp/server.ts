import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Repositories } from "../storage/repositories.js";
import { SpecService } from "../services/specService.js";
import { FeatureService } from "../services/featureService.js";
import { HandoffService } from "../services/handoffService.js";
import { ProjectResolver } from "../services/projectResolver.js";

/**
 * devguard MCP Server：agent 侧唯一接口。
 * 设计原则：只读为主、写操作全部"穿透到仓库文件"；返回结构化 JSON 文本。
 */
export async function startMcpServer(repos: Repositories): Promise<void> {
  const server = new Server({ name: "devguard", version: "0.1.0" }, { capabilities: { tools: {} } });
  const resolver = new ProjectResolver(repos);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "get_spec",
        description: "获取当前项目生效的开发工作流规范全文（含版本号）。开始任何开发任务前必须先调用。",
        inputSchema: {
          type: "object",
          properties: { root: { type: "string", description: "仓库根目录（可选，默认按 cwd 匹配）" } },
        },
      },
      {
        name: "list_features",
        description: "列出当前项目全部功能及其状态、主处理 Session、未勾验收项数。",
        inputSchema: {
          type: "object",
          properties: { root: { type: "string" } },
        },
      },
      {
        name: "get_feature_state",
        description: "获取单个功能的完整状态：六件套存在性、验收清单未勾项、最近会话、决策数。接续 Session 开工前必须调用。",
        inputSchema: {
          type: "object",
          properties: {
            root: { type: "string" },
            feature_key: { type: "string", description: "功能标识，如 salary-payroll-upsert-key" },
          },
          required: ["feature_key"],
        },
      },
      {
        name: "append_session",
        description: "追加一条会话记录：写入仓库 会话记录.md（追加写，不改历史）并登记到本地库。Session 结束/中断前调用。",
        inputSchema: {
          type: "object",
          properties: {
            root: { type: "string" },
            feature_key: { type: "string" },
            title: { type: "string" },
            content: { type: "string", description: "Markdown 正文（目标/操作/验证/交接）" },
            started_at: { type: "string" },
            ended_at: { type: "string" },
          },
          required: ["feature_key", "title", "content", "started_at"],
        },
      },
      {
        name: "record_decision",
        description: "追加一条决策记录（选项/理由/影响）到仓库 决策记录.md 并登记到本地库。",
        inputSchema: {
          type: "object",
          properties: {
            root: { type: "string" },
            feature_key: { type: "string" },
            title: { type: "string" },
            body: { type: "string", description: "背景/选项/决策与理由/影响/确认依据" },
          },
          required: ["feature_key", "title", "body"],
        },
      },
      {
        name: "check_handoff",
        description: "交接自检：规范存在、六件套完整、索引与目录一致、档案显式暂存。返回结构化问题列表，error 须处理、warn 须人工确认。",
        inputSchema: {
          type: "object",
          properties: { root: { type: "string" } },
        },
      },
      {
        name: "update_feature_status",
        description: "更新功能状态（待澄清/待确认/开发中/验证中/阻塞/已完成）与主处理 Session（devguard 库为状态权威，档案文件由交接流程维护）。",
        inputSchema: {
          type: "object",
          properties: {
            root: { type: "string" },
            feature_key: { type: "string" },
            status: { type: "string" },
            main_session: { type: "string" },
            title: { type: "string" },
          },
          required: ["feature_key", "status"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, string>;
    try {
      const { project } = resolver.resolve(args.root);
      const features = new FeatureService(repos, project);
      let result: unknown;
      switch (req.params.name) {
        case "get_spec":
          result = new SpecService(repos).getSpec(project);
          break;
        case "list_features":
          result = features.listFeatures();
          break;
        case "get_feature_state":
          result = features.getState(args.feature_key);
          break;
        case "append_session":
          result = features.appendSession(args.feature_key, args.title ?? "", args.content ?? "", args.started_at ?? "", args.ended_at ?? null);
          break;
        case "record_decision":
          result = features.appendDecision(args.feature_key, args.title ?? "", args.body ?? "");
          break;
        case "check_handoff":
          result = new HandoffService(repos, project).check();
          break;
        case "update_feature_status":
          result = features.updateStatus(args.feature_key, args.status ?? "", args.main_session, args.title);
          break;
        default:
          throw new Error(`未知工具：${req.params.name}`);
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    } catch (e) {
      return {
        isError: true,
        content: [{ type: "text", text: `devguard 错误：${e instanceof Error ? e.message : String(e)}` }],
      };
    }
  });

  await server.connect(new StdioServerTransport());
}
