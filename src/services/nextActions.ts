import type { NextAction } from "../domain/types.js";
import type { FeatureService } from "./featureService.js";

// 顺序也是清单的优先级。这里只解释当前快照，不改变功能、依赖或锁。
export const actionLabels = {
  continue: "我持锁", review: "可复核接手", restart: "可重新开工", clarify: "待确认",
  blocked: "受阻", held: "已持锁", done: "已完成",
} satisfies Record<NextAction, string>;

type FeatureState = ReturnType<FeatureService["listSummaries"]>[number];

export function recommend(f: FeatureState, session?: string): { action: NextAction; next: string } {
  const mine = f.lock !== null && f.lock.sessionId === session;
  if (f.blockedBy.length || f.status === "阻塞") {
    const reason = f.blockedBy.length ? `等待 ${f.blockedBy.join("、")} 完成后刷新核对` : "先核对并解除手动阻塞";
    return { action: "blocked", next: f.lock ? `${reason}，与持锁会话 ${f.lock.sessionId} 核对进度` : reason };
  }
  if (f.lock) {
    if (!mine) return { action: "held", next: f.lock.stale ? "已超时，请联系持锁者，禁止自动接管"
      : "旁观者只读接续，等待持锁者交接并显式释放" };
    const next = f.status === "已完成" ? "核对交接记录后显式释放锁"
      : f.status === "排队中" ? "核对依赖和原任务参数后重新开工"
      : !f.onDisk ? "先用 twig doctor 核对缺失的功能档案"
      : f.status === "开发中" || f.status === "验证中" ? "先用 twig resume 核对交接和差异，再继续处理"
      : "先核对需求和功能状态，再继续处理";
    return { action: "continue", next: (f.lock.stale ? "锁已超时，请确认会话身份。" : "") + next };
  }
  if (f.status === "排队中") return { action: "restart", next: "依赖已就绪，核对原任务参数后重新开工，不能直接取锁" };
  if (f.status === "已完成") return { action: "done", next: "已完成，可查阅交接和决策" };
  if (f.status === "开发中" || f.status === "验证中") {
    return { action: "review", next: f.onDisk ? "先只读接续并核对变化，再显式取锁" : "先用 twig doctor 核对缺失的功能档案" };
  }
  return { action: "clarify", next: "先核对功能登记和需求，确认后再开工" };
}
