import { z } from "zod";
import { FEATURE_STATUSES, type ArchiveField, type TeamArchive, type TeamArchiveHistory, type TeamArchiveIndex, type TeamArchivePage,
  type TeamFeatureContext, type TeamPermissions, type TeamStoredRecord, type TeamTask } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { id, key, nonblank, TeamError } from "./teamAdmin.js";
import { checkPrivateText } from "./teamMessages.js";
import { requirePermission } from "./teamPermissions.js";
import { claimable, currentTask, verifiedLease } from "./teamTasks.js";
import { archiveEdits, editDocuments } from "./teamArchiveEdits.js";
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
const feature = z.strictObject({ project: id, key });
const lease = nonblank(128).optional().describe("关联同键任务时，须传持有人当前的有效租约，勿写入正文");

export const archiveInputs = {
  feature,
  history: feature.extend({
    before: z.int().positive().optional(), limit: z.int().min(1).max(20).optional(),
  }),
  patch: feature.extend({
    expectedRevision: z.int().positive(), lease, status: status.optional(), operations: archiveEdits,
  }),
  index: z.strictObject({
    project: id, offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(20).optional(),
  }),
  read: z.strictObject({ project: id, key, revision: z.int().positive().optional() }),
  write: z.strictObject({
    project: id, key, expectedRevision: z.int().nonnegative(),
    title: title.optional(), status: status.optional(), documents: documents.partial().optional(),
    lease,
  }),
};

export function archivePage(repos: TeamRepositories, project: string, offset: number, limit: number, feature?: string): TeamArchivePage {
  const rows = repos.archiveEntries(project, offset, limit + 1, { key: feature });
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

// Filter only the latest metadata. Keyset batches avoid repeatedly skipping the same
// rows, and JS folding gives the same literal search as the workbench on all stores.
function filteredEntries(repos: TeamRepositories, project: string, offset: number, limit: number,
  q?: string, status?: TeamArchive["status"]): TeamArchivePage {
  const search = q?.toLowerCase();
  const batchSize = 128;
  const items: TeamArchivePage["items"] = [];
  let after: string | undefined;
  let matches = 0;
  for (;;) {
    const batch = repos.archiveEntries(project, 0, batchSize, { afterKey: after });
    for (const row of batch) {
      if (status && status !== row.status) continue;
      if (search && !row.key.toLowerCase().includes(search) && !row.title.toLowerCase().includes(search)) continue;
      if (++matches <= offset) continue;
      if (items.length === limit) return { items, nextOffset: offset + limit };
      items.push(row);
    }
    if (batch.length < batchSize) return { items, nextOffset: null };
    after = batch.at(-1)!.key;
  }
}

export function readArchiveIndex(repos: TeamRepositories, project: string, offset: number, limit: number,
  q?: string, status?: TeamArchive["status"]): TeamArchiveIndex {
  const [spec] = repos.records({ project, kind: "spec", key: "workflow" }, true, 0, 1);
  const page = q || status ? filteredEntries(repos, project, offset, limit, q, status)
    : archivePage(repos, project, offset, limit);
  return { project, spec: spec ?? null, ...page };
}

export function readArchive(repos: TeamRepositories, project: string, key: string, revision?: number): TeamArchive {
  const row = repos.archiveRecord(project, key, revision);
  if (!row) throw new TeamError("not_found");
  return readSnapshot(row);
}

export function readSnapshot(row: TeamStoredRecord): TeamArchive {
  const { project, key, revision, author, createdAt } = row;
  return { project, key, revision, author, createdAt, ...snapshot.parse(JSON.parse(row.content)) };
}

export function archiveWriteMode(access: TeamPermissions, task: TeamTask | null, exists: boolean): TeamFeatureContext["write"]["mode"] {
  if (!access.effective.includes("records") || (task && !access.effective.includes("tasks"))) return "read_only";
  if (!task) return exists ? "update" : "create";
  if (task.state === "active" && task.owner === access.member) return "lease_required";
  return claimable(task, access.member) ? "claim_required" : "blocked";
}

function changedFields(current: Pick<TeamArchive, "title" | "status" | "documents">, prior?: TeamArchive): ArchiveField[] {
  const changed: ArchiveField[] = [];
  if (current.title !== prior?.title) changed.push("title");
  if (current.status !== prior?.status) changed.push("status");
  for (const field of fields) if (current.documents[field] !== prior?.documents[field]) changed.push(field);
  return changed;
}

export function revisionPage(repos: TeamRepositories, input: z.infer<typeof archiveInputs.history>): TeamArchiveHistory {
  const { project, key, before, limit = 10 } = input;
  // Fetch the predecessor of the last displayed revision too, including across page boundaries.
  const rows = repos.archiveRevisions(project, key, before, limit + 1).map(readSnapshot);
  const items = rows.slice(0, limit).map((row, i) => {
    const { key, title, status, revision, author, createdAt } = row;
    return { key, title, status, revision, author, createdAt, changed: changedFields(row, rows[i + 1]) };
  });
  return { items, nextBefore: rows.length > limit ? items[limit - 1].revision : null };
}

type SaveInput = z.infer<typeof archiveInputs.write> | z.infer<typeof archiveInputs.patch>;
export function saveArchive(repos: TeamRepositories, author: string, token: string, fileId: string,
  input: SaveInput): TeamStoredRecord {
  const { project, key, lease, expectedRevision } = input;
  const access = requirePermission(repos, project, author, "records");
  if (!("operations" in input)) {
    const { title, documents } = input;
    if ((!expectedRevision && !title) || (documents && !fields.some(k => documents[k] !== undefined)) ||
        (!documents && !title && !input.status)) throw new TeamError("invalid");
  }
  const createdAt = new Date().toISOString();
  const [head] = repos.taskHeads({ project, key }, 0, 1);
  if (head) {
    if (!access.effective.includes("tasks")) throw new TeamError("forbidden");
    if (!verifiedLease(repos, currentTask(head, createdAt), author, lease)) throw new TeamError("conflict");
  } else if (lease !== undefined) throw new TeamError("invalid");

  const row = repos.archiveRecord(project, key);
  if ((row?.revision ?? 0) !== expectedRevision) throw new TeamError("conflict");
  const prior = row && readSnapshot(row);
  const nextTitle = ("title" in input ? input.title : undefined) ?? prior?.title;
  if (!nextTitle) throw new TeamError("invalid");
  const nextStatus = input.status ?? prior?.status ?? "待澄清";
  let changes: Partial<TeamArchive["documents"]> | undefined;
  if ("operations" in input) {
    if (!prior) throw new TeamError("conflict");
    const edited = editDocuments(prior.documents, input.operations, author, createdAt);
    // 状态由 status 维护。不可默默丢弃与它冲突的原文替换后仍提交批次中其他操作。
    if (edited.progress !== syncProgressStatus(edited.progress, prior.status) &&
        edited.progress !== syncProgressStatus(edited.progress, nextStatus)) throw new TeamError("invalid");
    changes = edited;
  } else changes = input.documents;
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
  if ("operations" in input && !changedFields(data, prior).length) throw new TeamError("invalid");
  if (!snapshot.safeParse(data).success) throw new TeamError("invalid");
  const record: TeamStoredRecord = { project, key, kind: "archive", author, createdAt,
    revision: expectedRevision + 1, content: JSON.stringify(data) };
  repos.append(record, fileId);
  return record;
}
