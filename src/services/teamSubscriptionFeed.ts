import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { TeamSubscriptionEvents } from "../domain/types.js";
import type { CallTeam } from "./teamGitClient.js";
import { cursor } from "./teamWatchState.js";

// 自动确认只能越过可识别的公开变更。拒绝携带正文等额外字段的响应。
const base = {
  cursor: cursor.unwrap(), key: z.string().min(1), author: z.string().min(1),
  revision: z.int().positive(), createdAt: z.string().min(1),
};
const event = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("record"),
    kind: z.enum(["spec", "decision", "progress", "handoff", "knowledge", "policy", "proposal", "gate", "archive"]) }),
  z.strictObject({ ...base, type: z.literal("memory"), scope: z.enum(["project", "feature"]),
    feature: z.string().trim().min(1).optional(), action: z.enum(["write", "invalidate"]), expiresAt: z.string().optional() })
    .refine(item => (item.scope === "feature") === (item.feature !== undefined)),
  z.strictObject({ ...base, type: z.literal("task"), taskCursor: z.int().positive(),
    action: z.enum(["create", "claim", "renew", "progress", "release", "handoff", "complete"]),
    to: z.string().trim().min(1).optional(), unblocked: z.array(z.string()) })
    .refine(item => (item.action === "handoff") === (item.to !== undefined)),
]);
const pageSchema: z.ZodType<TeamSubscriptionEvents> = z.strictObject({
  name: z.string(), revision: z.int().positive(), after: cursor, nextCursor: cursor,
  items: z.array(event).max(20), hasMore: z.boolean(),
});

// Only the opt-in CLI follower advances the subscription. A failed output or competing
// consumer stops the loop. A crash between output and acknowledgement can replay a page.
export async function followSubscription(call: CallTeam, name: string, limit: number,
  emit: (page: TeamSubscriptionEvents) => Promise<void>, signal: AbortSignal) {
  let position: { revision: number; after: string | null } | undefined;
  while (!signal.aborted) {
    const page = await call<TeamSubscriptionEvents>("team_subscription_events", { name, limit });
    if (signal.aborted) return;
    if (!pageSchema.safeParse(page).success || page.name !== name) throw new Error("订阅页无效，未确认");
    const { revision, after, nextCursor, items, hasMore } = page;
    const seen = new Set([after, ...items.map(item => item.cursor)]);
    // 过滤可能略去末项。仅当所有扫描名额都已占用或末游标在结果中时，才要求其等于最后一项。
    if (items.length > limit || seen.size !== items.length + 1 ||
      (items.length && (items.length === limit || seen.has(nextCursor)) && items.at(-1)!.cursor !== nextCursor) ||
      ((nextCursor === after || !nextCursor) && (items.length || hasMore || nextCursor !== after))) {
      throw new Error("订阅页无效，未确认");
    }
    if (position && (position.revision !== revision || position.after !== after)) {
      throw new Error("订阅已被其他会话修改，请重新检查订阅");
    }
    position = { revision, after };
    if (nextCursor !== after) {
      await emit(page);
      if (signal.aborted) return;
      const ack = await call<{ name: string; revision: number; after: string; removed: boolean }>("team_subscription_write", {
        name, action: "ack", expectedRevision: revision, after, cursor: nextCursor,
      });
      if (ack?.name !== name || ack.removed !== false ||
        !Number.isSafeInteger(ack.revision) || ack.revision <= revision || ack.after !== nextCursor) {
        throw new Error("订阅确认结果异常，请重新检查订阅");
      }
      position = ack;
    }
    if (!hasMore) await sleep(5000, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}
