import { z } from "zod";
import type { TeamAutoClaimInput, TeamTaskWriteInput } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { TeamError, id, key, nonblank } from "./teamAdmin.js";
import { checkPrivateText } from "./teamMessages.js";
import { scopeConflicts, taskScope } from "./teamScopes.js";
import { claimable, currentTask } from "./teamTasks.js";

const session = key.describe("可共享的会话标识，必须与领取时一致");
const candidate = z.strictObject({ key, expectedRevision: z.int().positive(), scope: taskScope });
export const editInputs = {
  editCheck: z.strictObject({
    project: id, key, scope: taskScope, session,
    lease: nonblank(128).optional().describe("仅用于验证当前会话的租约，省略时 canEdit 恒为 false"),
  }),
  autoClaim: z.strictObject({
    project: id, session, optIn: z.literal(true).describe("仅在明确同意自动领取时传 true"),
    plan: z.strictObject({ key, planHash: z.string().regex(/^[a-f0-9]{64}$/) }).optional()
      .describe("仅按调度自动领取时传回计划标识和摘要，写入前复核暂停条件"),
    candidates: z.array(candidate).min(1).max(20)
      .refine(items => new Set(items.map(item => item.key)).size === items.length)
      .describe("按优先顺序提供 1–20 个不同的已有任务，可只指定一个"),
    ttlSeconds: z.int().min(30).max(3600).optional().describe("默认 900 秒"),
  }),
};

// 在写锁内先检查整份清单。上次响应丢失后重试，即使原任务的版本已过时，也不能再领下一项。
export function selectClaim(repos: TeamRepositories, input: TeamAutoClaimInput, token: string, author: string,
  allowed: (scope: string[]) => boolean): TeamTaskWriteInput {
  const { project, session, candidates, ttlSeconds } = input;
  checkPrivateText(token, session, ...candidates.flatMap(item => [item.key, ...item.scope]));
  const now = new Date().toISOString();
  const available = candidates.filter(({ key, expectedRevision, scope }) => {
    const [head] = repos.taskHeads({ project, key }, 0, 1);
    if (!head) return false;
    const task = currentTask(head, now);
    if (task.owner === author && task.session === session) throw new TeamError("conflict");
    return task.revision === expectedRevision && claimable(task, author) && allowed(scope);
  });
  const selected = available.find(item => !scopeConflicts(repos, project, item.scope, now, 1).length);
  if (!selected) throw new TeamError("conflict");
  return { project, action: "claim", session, ttlSeconds, ...selected };
}
