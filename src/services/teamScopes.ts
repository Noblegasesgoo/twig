import { z } from "zod";
import type { TeamScopeConflict } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";

// 仅解析团队约定的逻辑路径，绝不访问服务端或调用方的文件系统。
const path = z.string().normalize().max(512).refine(value => {
  const [alias, ...parts] = value.split("/");
  if (!/^[a-z0-9_-]{1,64}$/.test(alias) || !parts.length) return false;
  return parts.every(part => part.length > 0 && part === part.trim() && !part.endsWith(".")
    && !/[\\:*?"<>|%\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(part));
});

// 对大小写不敏感的文件系统作保守处理，保留展示时的原始大小写。
const comparable = (value: string) => value.toUpperCase().toLowerCase().normalize();
export const taskScope = z.array(path).min(1).max(32)
  .refine(paths => new Set(paths.map(comparable)).size === paths.length)
  .describe("1–32 个 仓库别名/相对路径，如 app/src 或 app/README.md，目录覆盖子路径");

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

// 每个冲突任务返回一个命中的范围。写入只需首项，预检可多取一项以标记截断。
export function scopeConflicts(repos: TeamRepositories, project: string, scope: string[] | undefined,
  now: string, limit: number, excludeKey?: string): TeamScopeConflict[] {
  if (!scope?.length) return [];
  const proposed = scope.map(comparable);
  const conflicts: TeamScopeConflict[] = [];
  for (const task of repos.activeLeases(project, now, true)) {
    const { key, owner, expiresAt } = task;
    if (key === excludeKey || !owner || !expiresAt) continue;
    const path = task.scope?.find(value => {
      const held = comparable(value);
      return proposed.some(candidate => overlaps(held, candidate));
    });
    if (path) conflicts.push({ key, owner, expiresAt, path });
    if (conflicts.length === limit) break;
  }
  return conflicts;
}
