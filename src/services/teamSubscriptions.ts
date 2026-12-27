import { z } from "zod";
import type { TeamChange, TeamSubscription, TeamSubscriptionEvents } from "../domain/types.js";
import { TeamError, id, key, parse, safe } from "./teamAdmin.js";
import { TeamMessages, checkPrivateText } from "./teamMessages.js";

const maxSubscriptions = 20;
const maxScan = 20;
const cursor = z.string().regex(/^[0-9a-f]{32}$/);
const list = z.strictObject({ project: id });
const events = z.strictObject({
  project: id, name: id,
  limit: z.int().min(1).max(maxScan).optional().describe("扫描的公开事件数，默认 10。过滤后可能为空，仍按 nextCursor 确认"),
});
const write = z.strictObject({
  project: id, name: id, action: z.enum(["set", "remove", "ack"]),
  expectedRevision: z.int().nonnegative().describe("新建或删除后重建传 0，否则传该订阅的最新 revision"),
  types: z.array(z.enum(["record", "task", "memory"])).min(1).max(3)
    .refine(values => new Set(values).size === values.length).optional().describe("set 必填。新建和改变条件时从当前项目快照末尾开始"),
  feature: key.optional().describe("仅 set 可选，精确匹配任务、进度、交接、档案和功能记忆。任务也包含解除该任务阻塞的上游完成事件"),
  after: cursor.nullish().describe("ack 必填，原样传本页 after，包括 null"),
  cursor: cursor.optional().describe("ack 必填，处理完本页后传前进了的 nextCursor"),
}).refine(input => {
  if (input.action === "set") return !!input.types && input.after === undefined && input.cursor === undefined;
  if (input.types !== undefined || input.feature !== undefined) return false;
  return input.action === "ack" ? input.after !== undefined && input.cursor !== undefined
    : input.after === undefined && input.cursor === undefined;
});
export const subscriptionInputs = { list, write, events };

function matches(change: TeamChange, { types, feature }: TeamSubscription): boolean {
  if (!types.includes(change.type)) return false;
  if (feature === undefined) return true;
  switch (change.type) {
    // 最后一项依赖完成时，只有上游产生事件，下游没有自己的新修订。
    case "task": return change.key === feature || (change.action === "complete" && change.unblocked.includes(feature));
    case "memory": return change.scope === "feature" && change.feature === feature;
    case "record": return (change.kind === "progress" || change.kind === "handoff" || change.kind === "archive") && change.key === feature;
  }
}

export abstract class TeamSubscriptions extends TeamMessages {
  // One bounded snapshot per project member. A removed name needs no tombstone:
  // the next snapshot revision is always newer than any of its previous incarnations.
  private subscriptionState(project: string, member: string) {
    const [row] = this.repos.library(project, "subscription", { key: member });
    if (row && row.author !== member) throw new TeamError("internal");
    const items: TeamSubscription[] = row ? JSON.parse(row.content) : [];
    return { items, revision: row?.revision ?? 0 };
  }

  protected subscriptionCount(project: string, member: string): number {
    return this.subscriptionState(project, member).items.length;
  }

  subscriptions(token: string, input: unknown): { items: TeamSubscription[] } {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project } = parse(list, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      return { items: this.subscriptionState(project, member).items };
    }));
  }

  writeSubscription(token: string, input: unknown) {
    return this.privateWrite(staged => {
      const member = this.member(token);
      const { project, name, action, expectedRevision, types, feature, after, cursor } = parse(write, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      const state = this.subscriptionState(project, member);
      const current = state.items.find(item => item.name === name);
      if ((current?.revision ?? 0) !== expectedRevision) throw new TeamError("conflict");
      const items = state.items.filter(item => item.name !== name);
      const revision = state.revision + 1;
      let next: TeamSubscription | undefined;
      if (action === "set") {
        if (items.length >= maxSubscriptions) throw new TeamError("conflict");
        checkPrivateText(token, name, feature);
        // 表单会按控件顺序提交类型。相同条件重新保存不能丢弃尚未确认的变更。
        if (current && current.feature === feature && current.types.length === types!.length &&
          current.types.every(type => types!.includes(type))) {
          return { name, revision: current.revision, after: current.after, removed: false };
        }
        next = { name, types: types!, ...(feature && { feature }), revision, after: this.repos.changeCursor(project) };
      } else {
        if (!current) throw new TeamError("invalid");
        if (action === "ack") {
          if (after !== current.after) throw new TeamError("conflict");
          // Every row in this window is a possible page end for a legal limit.
          // Re-read in the write transaction so concurrent appends cannot invalidate an earlier short page.
          const rows = this.repos.changes(project, current.after, maxScan);
          if (!rows?.some(row => row.cursor === cursor)) throw new TeamError("invalid");
          next = { ...current, revision, after: cursor! };
        }
      }
      if (next) items.unshift(next);
      this.appendLibrary(staged, project, "subscription", member, state.revision, items, member);
      return { name, revision, after: next?.after ?? null, removed: !next };
    });
  }

  subscriptionEvents(token: string, input: unknown): TeamSubscriptionEvents {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project, name, limit = 10 } = parse(events, input);
      if (!this.repos.role(project, member)) throw new TeamError("forbidden");
      const current = this.subscriptionState(project, member).items.find(item => item.name === name);
      if (!current) throw new TeamError("invalid");
      const { revision, after } = current;
      const rows = this.repos.changes(project, after, limit + 1);
      if (!rows) throw new TeamError("invalid");
      // Advance over examined rows, including those filtered out of the response.
      const page = rows.slice(0, limit);
      return { name, revision, after, items: page.filter(change => matches(change, current)),
        nextCursor: page.at(-1)?.cursor ?? after, hasMore: rows.length > limit };
    }));
  }
}
