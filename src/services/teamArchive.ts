import { z } from "zod";
import { FEATURE_STATUSES, type TeamArchive, type TeamArchivePage, type TeamStoredRecord } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { id, key, nonblank, TeamError } from "./teamAdmin.js";
import { checkPrivateText } from "./teamMessages.js";
import { requirePermission } from "./teamPermissions.js";
import { currentTask, verifiedLease } from "./teamTasks.js";
import { loadTemplate, render } from "./specService.js";
import { syncProgressStatus } from "./archiveService.js";

// The team stores a single immutable revision per feature. Keys are data, never paths.
const names = {
  requirements: "需求与方案", contract: "功能契约", progress: "当前进度",
  decisions: "决策记录", checklist: "验收清单", sessions: "会话记录",
} satisfies Record<keyof TeamArchive["documents"], string>;
const fields = Object.keys(names) as (keyof typeof names)[];
const markdown = nonblank(32768);
const documents = z.strictObject({
  requirements: markdown, contract: markdown, progress: markdown,
  decisions: markdown, checklist: markdown, sessions: markdown,
});
const title = nonblank(256).regex(/^[^\r\n\u2028\u2029]+$/);
const status = z.enum(FEATURE_STATUSES);
const snapshot = z.strictObject({ title, status, documents });

export const archiveInputs = {
  index: z.strictObject({
    project: id, offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(20).optional(),
  }),
  read: z.strictObject({ project: id, key, revision: z.int().positive().optional() }),
  write: z.strictObject({
    project: id, key, expectedRevision: z.int().nonnegative(),
    title: title.optional(), status: status.optional(), documents: documents.partial().optional(),
    lease: nonblank(128).optional().describe("关联同键任务时，须传持有人当前的有效租约，勿写入正文"),
  }),
};

export function archivePage(repos: TeamRepositories, project: string, offset: number, limit: number, feature?: string): TeamArchivePage {
  const rows = repos.archiveEntries(project, offset, limit + 1, feature);
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

export function readSnapshot(row: TeamStoredRecord): TeamArchive {
  const { project, key, revision, author, createdAt } = row;
  return { project, key, revision, author, createdAt, ...snapshot.parse(JSON.parse(row.content)) };
}

export function saveArchive(repos: TeamRepositories, author: string, token: string, fileId: string,
  input: z.infer<typeof archiveInputs.write>): TeamStoredRecord {
  const { project, key, lease, expectedRevision, documents: changes } = input;
  const access = requirePermission(repos, project, author, "records");
  if ((!expectedRevision && !input.title) || (changes && !fields.some(k => changes[k] !== undefined)) ||
      (!changes && !input.title && !input.status)) throw new TeamError("invalid");
  const createdAt = new Date().toISOString();
  const [head] = repos.taskHeads({ project, key }, 0, 1);
  if (head) {
    if (!access.effective.includes("tasks")) throw new TeamError("forbidden");
    if (!verifiedLease(repos, currentTask(head, createdAt), author, lease)) throw new TeamError("conflict");
  } else if (lease !== undefined) throw new TeamError("invalid");

  const row = repos.archiveRecord(project, key);
  if ((row?.revision ?? 0) !== expectedRevision) throw new TeamError("conflict");
  const prior = row && readSnapshot(row);
  const nextTitle = input.title ?? prior?.title;
  if (!nextTitle) throw new TeamError("invalid");
  const nextStatus = input.status ?? prior?.status ?? "待澄清";
  const next = {} as TeamArchive["documents"];
  for (const field of fields) {
    const label = names[field];
    let text = changes?.[field] ?? prior?.documents[field] ??
      render(loadTemplate(`archive/${label}.md`), { feature_key: key, feature_name: nextTitle });
    // Keep generated headers aligned without rewriting the user's own headings or body.
    if (prior && changes?.[field] === undefined && nextTitle !== prior.title &&
        field !== "decisions" && field !== "sessions") {
      const header = `# ${prior.title} ${label}`;
      if (text.startsWith(header + "\n") || text.startsWith(header + "\r\n")) {
        text = `# ${nextTitle} ${label}` + text.slice(header.length);
      }
    }
    next[field] = text;
  }
  checkPrivateText(lease ? [token, lease] : [token], key, nextTitle, ...Object.values(next));
  next.progress = syncProgressStatus(next.progress, nextStatus);
  const data = { title: nextTitle, status: nextStatus, documents: next };
  if (!snapshot.safeParse(data).success) throw new TeamError("invalid");
  const record: TeamStoredRecord = { project, key, kind: "archive", author, createdAt,
    revision: expectedRevision + 1, content: JSON.stringify(data) };
  repos.append(record, fileId);
  return record;
}
