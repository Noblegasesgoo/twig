import { requirePermission } from "./teamPermissions.js";
import { z } from "zod";
import type { TeamMessage, TeamMessagePage } from "../domain/types.js";
import { StagedFiles } from "./stagedFiles.js";
import { TeamError, digest, id, key, parse, safe } from "./teamAdmin.js";
import { TeamGovernance } from "./teamGovernance.js";
import { libraryText } from "./teamLibrary.js";

const messageId = z.string().regex(/^[a-f0-9]{64}$/);
const maxContent = 2048;
const send = z.strictObject({
  project: id, to: id.describe("同项目的另一位已授权成员"),
  content: libraryText(maxContent).refine(value => value.length <= maxContent)
    .describe("正文限 2048 个 UTF-16 代码单元，仅发可共享内容，勿附凭证或对话记录"),
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe("同项目同发送人的唯一请求号，重试原样传回"),
  feature: key.optional().describe("回复时默认继承原消息的功能标识"),
  agent: id.optional().describe("收件人的路由标签，不能隔离同一成员的不同 Agent"),
  replyTo: messageId.optional().describe("同项目、同功能、同一对成员之间的消息 id"),
});
const list = z.strictObject({
  project: id, box: z.enum(["inbox", "sent"]).optional().describe("默认 inbox"),
  unread: z.boolean().optional().describe("传 true 仅列出收件人尚未确认的消息"),
  agent: id.optional(), feature: key.optional(),
  before: messageId.optional().describe("原样传上页 nextBefore，保持同一信箱和筛选条件"),
  limit: z.int().min(1).max(20).optional().describe("默认 10"),
});
const ack = z.strictObject({ project: id, id: messageId });
const status = z.strictObject({ project: id });
export const messageInputs = { send, list, ack, status };

export function checkPrivateText(credentials: string | string[], ...values: (string | undefined)[]) {
  const secrets = (Array.isArray(credentials) ? credentials : [credentials]).flatMap(value => [value, digest(value)]);
  // 分字段检查，避免正文末尾的 Bearer 与下一字段拼成凭证，或把 task- 当成 sk-。
  for (const text of values) {
    if (text === undefined) continue;
    if (secrets.some(secret => text.includes(secret)) || !libraryText(text.length).safeParse(text).success ||
      /(?:^|[^\w-])[\w-]{43}(?![\w-])|\bbearer\s+\S+|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/i.test(text) ||
      /(?:password|secret|token|api[_-]?key)["']\s*[:=]\s*\S+/i.test(text))
      throw new TeamError("invalid");
  }
}

export abstract class TeamMessages extends TeamGovernance {
  // 私有记录本身保留作者和时间。公共审计中不写入成员的通信或订阅活动。
  protected privateWrite<T>(apply: (staged: StagedFiles) => T): T {
    return safe(() => {
      const staged = new StagedFiles();
      try {
        return this.repos.write(() => {
          const result = apply(staged);
          staged.publish();
          return result;
        });
      } catch (error) {
        staged.rollback();
        throw error;
      }
    });
  }

  // 一次成功的首次投递或确认才会追加计数。team_start 无需逐条解析项目历史消息。
  private unreadState(project: string, member: string) {
    const [row] = this.repos.library(project, "unread", { key: member });
    if (!row) return { count: 0, revision: 0 };
    const { count } = JSON.parse(row.content);
    if (!Number.isSafeInteger(count) || count < 0) throw new TeamError("internal");
    return { count, revision: row.revision };
  }

  protected unreadMessages(project: string, member: string): number {
    return this.unreadState(project, member).count;
  }

  inboxStatus(token: string, input: unknown) {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project } = parse(status, input);
      const role = this.repos.role(project, member);
      if (!role) throw new TeamError("forbidden");
      const { count, revision } = this.unreadState(project, member);
      return { member, role, unread: count, revision };
    }));
  }

  private updateUnread(staged: StagedFiles, project: string, member: string, actor: string, delta: 1 | -1) {
    const { count, revision } = this.unreadState(project, member);
    if (count + delta < 0) throw new TeamError("internal");
    this.appendLibrary(staged, project, "unread", member, revision, { count: count + delta }, actor);
  }

  private message(project: string, member: string, id: string, box: "inbox" | "sent" | "either") {
    return this.repos.messageRows(project, member, { id, box, limit: 1 })?.[0];
  }

  sendMessage(token: string, input: unknown): TeamMessage {
    return this.privateWrite(staged => {
      const from = this.member(token);
      const cmd = parse(send, input);
      const { project, to, content, requestId, agent, replyTo } = cmd;
      requirePermission(this.repos, project, from, "messages");
      if (to === from || !this.repos.activeRole(project, to)) throw new TeamError("invalid");
      checkPrivateText(token, content, cmd.feature, agent);
      if (requestId.includes(token) || requestId === digest(token)) throw new TeamError("invalid");

      let { feature } = cmd;
      if (replyTo) {
        const parent = this.message(project, from, replyTo, "either");
        if (!parent || (parent.from !== to && parent.to !== to) ||
          (feature !== undefined && feature !== parent.feature)) throw new TeamError("invalid");
        feature = parent.feature;
      }
      // 同一写锁中核对请求和当前授权。请求号不进入正文、归档或返回值。
      const id = digest(JSON.stringify([project, from, requestId]));
      const previous = this.message(project, from, id, "sent");
      if (previous) {
        if (previous.to !== to || previous.content !== content || previous.feature !== feature ||
          previous.agent !== agent || previous.replyTo !== replyTo) throw new TeamError("conflict");
        return previous;
      }
      this.appendLibrary(staged, project, "message", id, 0, { to, content, feature, agent, replyTo }, from);
      this.updateUnread(staged, project, to, from, 1);
      const saved = this.message(project, from, id, "sent");
      if (!saved) throw new TeamError("internal");
      return saved;
    });
  }

  messages(token: string, input: unknown): TeamMessagePage {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, box = "inbox", limit = 10, ...filters } = parse(list, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      const rows = this.repos.messageRows(project, member, { ...filters, box, limit: limit + 1 });
      if (!rows) throw new TeamError("invalid");
      return { items: rows.slice(0, limit), nextBefore: rows.length > limit ? rows[limit - 1].id : null };
    }));
  }

  acknowledgeMessage(token: string, input: unknown): TeamMessage {
    return this.privateWrite(staged => {
      const member = this.member(token);
      const { project, id } = parse(ack, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      const message = this.message(project, member, id, "inbox");
      if (!message) throw new TeamError("forbidden");
      if (message.readAt) return message;
      this.appendLibrary(staged, project, "receipt", id, 0, {}, member);
      this.updateUnread(staged, project, member, member, -1);
      const saved = this.message(project, member, id, "inbox");
      if (!saved?.readAt) throw new TeamError("internal");
      return saved;
    });
  }
}
