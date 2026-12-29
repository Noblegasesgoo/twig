import { realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { TeamChange, TeamChanges, TeamKnowledgePage, TeamMemoryPage, TeamPage, TeamStart,
  TeamTask, TeamTaskPage } from "../domain/types.js";
import { gitPosition, gitSummary, linkCommit, pendingCommits } from "./teamGit.js";
import { activeTask, credential, endpoint, Offline, withClient, type CallTeam } from "./teamGitClient.js";
import type { WatchMetrics } from "./teamWatchMetrics.js";
import { checkpoint, cursor, digestFields } from "./teamWatchState.js";

interface WatchOptions {
  url?: string;
  project: string;
  agent: string;
  feature?: string;
  once?: boolean;
  full?: boolean;
  inbox?: boolean;
  renew?: boolean;
  syncGit?: boolean;
  repo?: string;
  repoId?: string;
  interval?: string;
}

type Emit = (message: object) => Promise<void>;
type State = ReturnType<typeof checkpoint>;

// 输出交给消费端后才能推进位置。失效记忆只提示状态，不复述旧内容。
async function latest(call: CallTeam, change: TeamChange) {
  const { key } = change;
  if (change.type === "task") return (await call<TeamTaskPage>("team_task_list", { key })).items[0] ?? null;
  if (change.type === "memory") {
    const { scope, feature } = change;
    if (scope !== "project" && scope !== "feature") throw new Error("无效的共享记忆范围");
    const [item] = (await call<TeamMemoryPage>("team_memory_history", { key, scope, feature, limit: 1 })).items;
    return item?.status === "active" ? item : { status: item?.status ?? "missing" };
  }
  const { kind } = change;
  if (kind === "archive") return call("team_archive_read", { key });
  if (kind === "knowledge") return (await call<TeamKnowledgePage>("team_knowledge", { key })).items[0] ?? null;
  if (kind === "policy") return (await call<TeamKnowledgePage>("team_knowledge", { limit: 1 })).policy;
  if (kind !== "spec" && kind !== "decision" && kind !== "progress" && kind !== "handoff") return null;
  return (await call<TeamPage>("team_context", { key, kind })).items[0] ?? null;
}

function memoryAnchor(items: unknown[]) {
  const last = items.at(-1) as TeamMemoryPage["items"][number] | undefined;
  if (!last?.key || !Number.isSafeInteger(last.revision) || last.revision < 1) throw new Error("记忆分页位置无效");
  return { key: last.key, revision: last.revision };
}

async function snapshot(start: TeamStart, opts: WatchOptions, emit: Emit) {
  const sections = [
    ["archives", "team_archive_index", {}],
    ["specs", "team_context", { kind: "spec" }],
    ["decisions", "team_context", { kind: "decision" }],
    ["progress", "team_context", { kind: "progress", key: opts.feature }],
    ["handoffs", "team_context", { kind: "handoff", key: opts.feature }],
    ["memories", "team_memory_search", { scope: "project" }],
    ["featureMemories", "team_memory_search", { scope: "feature", feature: opts.feature }],
    ["tasks", "team_task_list", { key: opts.feature }],
    ["myTasks", "team_task_list", { mine: true }],
    ["knowledge", "team_knowledge", {}],
    ["experiences", "team_experiences", {}],
  ] as const;
  const more = sections.flatMap(([section, tool, filters]) => {
    const page = start[section];
    if (!page) return [];
    const mine = "nextBefore" in page;
    const pos = mine ? page.nextBefore : page.nextOffset;
    if (pos == null) return [];
    const anchor = tool === "team_memory_search" ? memoryAnchor(page.items) : undefined;
    return [{ section, tool, filters, mine, pos, anchor }];
  });
  await emit({ type: "context", data: start, more: more.map(item => item.section),
    ...(more.length && !opts.full ? { resume: "--full" } : {}) });
  return { cursor: start.changeCursor, pages: opts.full ? more : [] };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

// 重连只更新身份与时钟，保留已输出的首页游标和未完成的翻页位置。
async function resumeSnapshot(call: CallTeam, pending: Snapshot, emit: Emit, signal: AbortSignal) {
  while (pending.pages.length && !signal.aborted) {
    const { section, tool, filters, mine, pos, anchor } = pending.pages[0];
    const page = await call<{ items: unknown[]; nextBefore: number | null; nextOffset: number | null }>(tool,
      { ...filters, ...(anchor || mine ? { before: anchor ?? pos } : { offset: pos }), limit: 20 });
    let next = mine ? page.nextBefore : page.nextOffset;
    // A memory page starts below the previous event, independent of live-list offsets.
    // Retain the cumulative count in the public JSONL output.
    const last = anchor && next !== null ? memoryAnchor(page.items) : undefined;
    if (anchor && last && next !== null) {
      if (next !== page.items.length || (last.key === anchor.key && last.revision === anchor.revision)) {
        throw new Error("记忆分页位置未正常推进");
      }
      next += pos;
    }
    if (next !== null && (!Number.isSafeInteger(next) || (mine ? next >= pos : next <= pos))) {
      throw new Error("团队上下文分页位置无效");
    }
    await emit({ type: "context-page", section, items: page.items, next });
    if (next === null) pending.pages.shift();
    else {
      pending.pages[0].pos = next;
      pending.pages[0].anchor = last;
    }
  }
}

function gitBatch(opts: WatchOptions, task: TeamTask, state: State, lease: string) {
  const repo = realpathSync(opts.repo!);
  if (task.scope?.length && (!opts.repoId || !task.scope.some(item => item.startsWith(opts.repoId + "/")))) {
    throw new Error("自动关联需指定任务范围内的 --repo-id");
  }
  const binding = digestFields(repo, opts.repoId, lease);
  const current = gitPosition(repo);
  const prior = state.position!.git;
  const commits = prior?.binding === binding ? pendingCommits(repo, prior, current) : undefined;
  return { repo, binding, current, commits };
}

async function updateTask(call: CallTeam, opts: WatchOptions, state: State, now: () => number, emit: Emit, signal: AbortSignal) {
  if (!opts.feature || !(opts.renew || opts.syncGit)) return;
  let task = await activeTask(call, opts.feature, opts.project);
  if (signal.aborted) return;
  const lease = credential("TWIG_TEAM_LEASE");
  // 两个开关同时启用时，先检查工作分支，避免已切换任务仍写入续租事件。
  const batch = opts.syncGit ? gitBatch(opts, task, state, lease) : undefined;
  if (opts.renew && Date.parse(task.expiresAt!) - now() <= 300_000) {
    const renewed = await call<TeamTask>("team_task_write", { action: "renew", key: task.key,
      expectedRevision: task.revision, lease, ttlSeconds: 900 });
    if (renewed?.project !== task.project || renewed.key !== task.key || renewed.revision !== task.revision + 1 ||
      renewed.state !== "active" || !renewed.expiresAt || !Number.isFinite(Date.parse(renewed.expiresAt))) {
      throw new Error("团队任务续租回执无效，请核对任务后重试");
    }
    task = renewed;
    await emit({ type: "renewed", revision: task.revision, expiresAt: task.expiresAt });
  }
  if (!batch || signal.aborted) return;
  const { repo, binding, current, commits } = batch;
  if (!commits) {
    await emit({ type: "git-baseline", commit: current.commit });
    state.save({ ...state.position!, git: { binding, ...current } });
    return;
  }
  for (const commit of commits) {
    if (signal.aborted) return;
    const summary = gitSummary(repo, commit, opts.repoId, task.scope);
    // 批次内可能在等待远端写入或消费端输出时切分支、重写历史。
    pendingCommits(repo, current, gitPosition(repo));
    task = await linkCommit(call, task, summary);
    await emit({ type: "git-linked", summary, revision: task.revision });
    state.save({ ...state.position!, git: { binding, ...current, commit } });
  }
}

export async function watchTeam(opts: WatchOptions, emit: Emit, signal: AbortSignal, metrics?: WatchMetrics) {
  const url = endpoint(opts.url);
  const interval = opts.interval ?? "15";
  if (!/^[0-9]{1,2}$/.test(interval) || +interval < 2 || +interval > 60) throw new Error("轮询间隔应为 2 至 60 秒");
  if (!opts.agent || !/^[a-z0-9_-]{1,64}$/.test(opts.agent)) throw new Error("请指定有效的 --agent");
  if (opts.syncGit || opts.renew) {
    if (!opts.feature) throw new Error("续租或同步提交需指定 --feature");
    credential("TWIG_TEAM_LEASE");
  }
  if (opts.syncGit && !opts.repo) throw new Error("--sync-git 需明确指定 --repo");
  if (opts.repoId !== undefined && !/^[a-z0-9_-]{1,64}$/.test(opts.repoId)) throw new Error("无效的仓库别名");
  let state: State | undefined;
  let pending: Snapshot | undefined;
  let member: string | undefined;
  let inboxRevision: number | undefined;
  let nextInboxPoll = 0;
  let retry = 1;
  const wait = (seconds: number) => sleep(seconds * 1000, undefined, { signal }).catch(error => {
    if (!signal.aborted) throw error;
  });
  while (!signal.aborted) {
    try {
      await withClient(url, opts.project, async request => {
        const call = metrics?.wrap(request) ?? request;
        const began = performance.now();
        const start = await call<TeamStart>("team_start", { feature: opts.feature });
        if (start.project !== opts.project || !start.member || (member && start.member !== member) ||
          !cursor.safeParse(start.changeCursor).success) throw new Error("团队身份或游标无效");
        member = start.member;
        const asOf = Date.parse(start.asOf);
        if (!Number.isFinite(asOf)) throw new Error("团队服务时间无效");
        const now = () => asOf + (performance.now() - began);
        if (!state) {
          state = checkpoint(digestFields(url, opts.project, member, opts.agent, opts.feature));
          pending = await snapshot(start, opts, emit);
        }
        if (pending) {
          await resumeSnapshot(call, pending, emit, signal);
          if (signal.aborted) return;
          if (!state.position) state.save({ cursor: pending.cursor });
          pending = undefined;
        }
        // 恢复旧库后本地游标可能已失效，须先验证再允许自动写入。
        const saved = state.position!.cursor;
        if ((opts.renew || opts.syncGit) && saved && saved !== start.changeCursor) {
          await call("team_changes", { after: saved, limit: 1 });
        }
        while (!signal.aborted) {
          await updateTask(call, opts, state, now, emit, signal);
          if (signal.aborted) return;
          const after = state.position!.cursor;
          const page = await call<TeamChanges>("team_changes", { after, limit: 20 });
          if (page.nextCursor !== (page.items.at(-1)?.cursor ?? after) ||
            (page.hasMore && !page.items.length) || (page.items.length && page.nextCursor === after)) {
            throw new Error("团队变更游标未正常推进");
          }
          const seen = new Set([after]);
          for (const { cursor: value } of page.items) {
            if (!value || !cursor.safeParse(value).success || seen.has(value)) throw new Error("变更游标无效或重复");
            seen.add(value);
          }
          metrics?.page(page.items.length);
          for (const event of page.items) {
            if (signal.aborted) return;
            const current = await latest(call, event);
            await emit({ type: "change", event, current });
            metrics?.emitted();
            state.save({ ...state.position!, cursor: event.cursor });
            metrics?.saved();
          }
          // 即使公开流持续有积压，也要按间隔轮询收件箱。单轮模式只在追平时查询一次。
          if (opts.inbox && !signal.aborted && (!page.hasMore || (!opts.once && performance.now() >= nextInboxPoll))) {
            const inbox = await call<{ member: string; revision: number; unread: number }>("team_inbox_status");
            if (signal.aborted) return;
            if (inbox?.member !== member || !Number.isSafeInteger(inbox.revision) || inbox.revision < 0 ||
              !Number.isSafeInteger(inbox.unread) || inbox.unread < 0) throw new Error("成员或未读消息状态无效");
            if (inboxRevision === undefined ? inbox.unread > 0 : inboxRevision !== inbox.revision) {
              await emit({ type: "inbox", unread: inbox.unread, revision: inbox.revision });
            }
            inboxRevision = inbox.revision;
            nextInboxPoll = performance.now() + +interval * 1000;
          }
          retry = 1;
          if (!page.hasMore) {
            if (opts.once) return;
            await wait(+interval);
          }
        }
      }, signal);
      return;
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof Offline) || opts.once) throw error;
      await emit({ type: "offline", retrySeconds: retry });
      metrics?.retry();
      await wait(retry);
      retry = Math.min(60, retry * 2);
    }
  }
}
