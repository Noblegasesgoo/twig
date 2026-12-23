import { z } from "zod";
import type { CallTeam } from "./teamGitClient.js";

const ms = (value: number) => Math.round(value * 1000) / 1000;

const count = z.int().nonnegative();
const duration = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);

// CLI 和离线汇总使用同一份字段白名单。
export const watchMetricsSchema = z.strictObject({
  type: z.literal("watch-metrics"),
  status: z.enum(["completed", "stopped", "failed"]),
  elapsedMs: duration,
  toolCalls: count, toolFailures: count, toolMs: duration,
  emptyPages: count, changePages: count,
  changesEmitted: count, firstChangeMs: duration.nullable(),
  cursorSaves: count, cursorSaveMs: duration, retries: count,
}).refine(m => m.toolFailures + m.emptyPages + m.changePages <= m.toolCalls &&
  m.cursorSaves <= m.changesEmitted && m.changesEmitted <= 20 * m.changePages &&
  (m.firstChangeMs === null) === (m.changesEmitted === 0) &&
  (m.firstChangeMs ?? 0) <= m.elapsedMs && m.toolMs <= m.elapsedMs && m.cursorSaveMs <= m.elapsedMs);

// 只在显式启用时创建。只保留计数和单调时钟差值，不记录请求、事件或错误。
export class WatchMetrics {
  private readonly start = performance.now();
  private toolCalls = 0;
  private toolFailures = 0;
  private toolMs = 0;
  private emptyPages = 0;
  private changePages = 0;
  private changesEmitted = 0;
  private firstChangeMs: number | null = null;
  private saveStart = 0;
  private cursorSaves = 0;
  private cursorSaveMs = 0;
  private retries = 0;

  wrap(call: CallTeam): CallTeam {
    return async <T>(name: string, args?: Record<string, unknown>) => {
      this.toolCalls++;
      const began = performance.now();
      try { return await call<T>(name, args); }
      catch (error) {
        this.toolFailures++;
        throw error;
      } finally {
        this.toolMs += performance.now() - began;
      }
    };
  }

  page(count: number) {
    if (count) this.changePages++;
    else this.emptyPages++;
  }

  retry() { this.retries++; }

  emitted() {
    this.changesEmitted++;
    this.saveStart = performance.now();
    this.firstChangeMs ??= ms(this.saveStart - this.start);
  }

  saved() {
    this.cursorSaveMs += performance.now() - this.saveStart;
    this.cursorSaves++;
  }

  report(status: "completed" | "stopped" | "failed") {
    return watchMetricsSchema.parse({
      type: "watch-metrics", status, elapsedMs: ms(performance.now() - this.start),
      toolCalls: this.toolCalls, toolFailures: this.toolFailures, toolMs: ms(this.toolMs),
      emptyPages: this.emptyPages, changePages: this.changePages,
      changesEmitted: this.changesEmitted, firstChangeMs: this.firstChangeMs,
      cursorSaves: this.cursorSaves, cursorSaveMs: ms(this.cursorSaveMs), retries: this.retries,
    });
  }
}
