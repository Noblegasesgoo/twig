import { readText } from "./dataPaths.js";
import { maxDecision } from "./decisionService.js";
import { archiveTransaction, type ArchiveWrites } from "./archiveTransaction.js";
import { join, relative } from "node:path";
import type { Feature, Project } from "../domain/types.js";
import { assertWorkKey, assertFeatureStatus, FEATURE_STATUSES, resolveStaleLockHours, SPEC_UPGRADE_FEATURE_KEY } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { ArchiveService } from "./archiveService.js";
import { SyncService } from "./syncService.js";
import { BranchService, unreadyDependencies } from "./branchService.js";

export { ArchiveConflictError } from "./archiveTransaction.js";

/** 只计数字会话标题，不把日期式会话 ID 或代码示例当作序号。 */
export function maxSession(path: string, content = readText(path)) {
  let max = 0;
  let fence = "";
  for (const line of content.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    if (marker) { fence = marker; continue; }
    const heading = line.match(/^ {0,3}#{2,3}\s+S-(\d+)(?:[:：\s]|$)/i);
    if (heading) max = Math.max(max, Number(heading[1]));
  }
  return max;
}

/**
 * 锁已持有时长（毫秒）。acquired_at 兼容三种格式：
 * 1. 新格式：epoch 毫秒字符串（acquireLock 显式写入），时区无关；
 * 2. ISO 8601 UTC（如 "2026-12-10T08:00:00.000Z"），时区无关；
 * 3. 旧格式：SQLite datetime('now','localtime') 的 "YYYY-MM-DD HH:MM:SS"——写入机器本地时区信息已丢失，
 *    无法区分时按读取机器本地时区解释（维持换机前行为）。
 * 无法解析返回 0（视为刚获取）。
 */
export function lockTimestamp(acquiredAt: string): number {
  let parsed: number;
  if (/^\d{10,16}$/.test(acquiredAt)) {
    parsed = Number(acquiredAt);
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(acquiredAt)) {
    parsed = Date.parse(acquiredAt);
  } else {
    parsed = new Date(acquiredAt.replace(" ", "T")).getTime();
  }
  return parsed;
}

export function lockHeldMs(acquiredAt: string, now: number = Date.now()): number {
  const parsed = lockTimestamp(acquiredAt);
  return Number.isNaN(parsed) ? 0 : Math.max(0, now - parsed);
}

/** 锁已持有时长的人话格式：不足两天用小时，否则用「X 天 Y 小时」 */
export function formatHeldAge(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours < 48) return `${hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10} 小时`;
  const days = Math.floor(hours / 24);
  const rest = Math.round(hours % 24);
  return rest > 0 ? `${days} 天 ${rest} 小时` : `${days} 天`;
}

/** 功能状态聚合：磁盘档案 + db 元数据 → agent 一眼可读的状态视图。 */
export class FeatureService {
  private sync: SyncService;
  private staleLockHours: number;

  constructor(
    private repos: Repositories,
    private project: Project,
    staleLockHours?: number,
  ) {
    this.sync = new SyncService(repos, project);
    this.staleLockHours = resolveStaleLockHours(staleLockHours);
  }

  listFeatures() {
    return this.listSummaries().map(state => this.withDetails(state));
  }

  /** 列队时只读状态，不加载会话、决策或验收清单正文。每个项目只扫描一次功能目录。 */
  listSummaries(rows = this.repos.listFeatures(this.project.id), index = new ArchiveService(this.project).indexRows()) {
    const archive = new ArchiveService(this.project);
    const onDisk = new Set(archive.listFeatureKeysOnDisk());
    const locks = new Map(this.repos.listLocks(this.project.id).map(l => [l.featureKey, l]));
    const features = new Map(rows.map(f => [f.key, f]));
    const unready = unreadyDependencies(rows.flatMap(f => f.dependsOn), key => features.get(key));
    const keys = [
      ...new Set([...onDisk, ...index.keys(), ...features.keys(), ...locks.keys()]),
    ]
      .filter((key) => key !== SPEC_UPGRADE_FEATURE_KEY) // 保留 key：规范升级决策记录载体，不是真实功能
      .sort();
    return keys.map(key => this.summary(key, features.get(key), onDisk.has(key), locks.get(key), index, unready));
  }

  getState(key: string, unready?: ReadonlySet<string>) {
    const archive = new ArchiveService(this.project);
    const meta = this.repos.getFeature(this.project.id, key);
    const onDisk = archive.listFeatureKeysOnDisk().includes(key);
    const lock = this.repos.getLock(this.project.id, key);
    return this.withDetails(this.summary(key, meta, onDisk, lock, archive.indexRows(), unready));
  }

  private summary(key: string, meta: Feature | undefined, onDisk: boolean, lock: ReturnType<Repositories["getLock"]>,
    index: ReturnType<ArchiveService["indexRows"]>, unready?: ReadonlySet<string>) {
    const blockedBy = new BranchService(this.repos, this.project).blockedBy(key, meta?.dependsOn ?? [], unready);
    const fallback = meta ? undefined : index.get(key);
    const heldMs = lock ? lockHeldMs(lock.acquiredAt) : 0;
    const status =
      blockedBy.length > 0 ? "排队中" : (meta?.status ?? fallback?.status ?? (onDisk ? "待澄清" : "未建档"));
    return {
      key,
      title: meta?.title ?? fallback?.title ?? "",
      status,
      taskType: meta?.taskType ?? "",
      branch: meta?.branch ?? "",
      dependsOn: meta?.dependsOn ?? [],
      blockedBy,
      mainSession: meta?.mainSession ?? "",
      onDisk,
      lock: lock
        ? {
            sessionId: lock.sessionId,
            acquiredAt: lock.acquiredAt,
            heldMs,
            stale: heldMs / 3_600_000 > this.staleLockHours,
          }
        : null,
      updatedAt: meta?.updatedAt ?? null,
    };
  }

  withDetails(state: ReturnType<FeatureService["listSummaries"]>[number]) {
    const { key, onDisk } = state;
    const archive = new ArchiveService(this.project);
    return {
      ...state,
      sixFiles: onDisk ? archive.sixFileStatus(key) : null,
      openChecklistItems: onDisk ? archive.checklistUnchecked(key) : [],
      latestSession: this.repos.latestSession(this.project.id, key) ?? null,
      decisionCount: this.repos.listDecisions(this.project.id, key).length,
    };
  }

  /** 看板提交时重新核验项目、读取同一版本并写入。成功提交后才触碰 Git 索引。 */
  saveArchiveFile(rel: string, content: string, previous?: string, verifyTarget?: () => void) {
    const archive = new ArchiveService(this.project);
    const { result: path } = archiveTransaction(this.repos, writes => {
      verifyTarget?.();
      const path = archive.writeArchiveFile(rel, content, writes, previous);
      this.sync.recordFile(path);
      return path;
    });
    return { path, staged: archive.gitAdd([path]) };
  }

  private editFeature<T>(key: string, title: string, edit: (archive: ArchiveService, writes: ArchiveWrites, feature?: Feature) => T) {
    const archive = new ArchiveService(this.project);
    const { result, paths } = archiveTransaction(this.repos, writes => {
      archive.assertFeatureDir(key);
      const dirty = archive.unstagedMarkdown();
      const feature = this.repos.getFeature(this.project.id, key);
      archive.initFeature(key, feature?.title ?? title, { state: feature, seedOnly: true, stage: false, writes });
      const value = edit(archive, writes, feature);
      for (const path of writes.paths()) this.sync.recordFile(path);
      return { value, dirty };
    });
    archive.gitAdd(paths.filter(path => !result.dirty.includes(relative(archive.root, path))));
    return result.value;
  }

  /** 写入穿透：追加会话记录（文件 + db + 同步基线）。seq 由库原子分配，返回文件路径。 */
  appendSession(key: string, title: string, content: string, startedAt: string, endedAt: string | null): { path: string; seq: number } {
    return this.editFeature(key, title, (archive, writes, feature) => {
      const file = join(archive.featureDir(key), "会话记录.md");
      const before = readText(file);
      const entry = this.repos.appendSession(this.project.id, key, title, content, startedAt, endedAt,
        maxSession(file, before));
      const seq = entry.seq;
      const heading = `## S-${seq}：${title}`;
      const body = [`${heading}`, ``, `- 功能标识：${key}`, `- 开始时间：${startedAt}`, ``, content, ``].join("\n");
      const path = archive.appendToFile(key, "会话记录.md", body, writes, before);
      this.repos.upsertFeature(this.project.id, key, feature ? {} : { title });
      return { path, seq };
    });
  }

  /** 写入穿透：追加决策记录（文件 + db + 同步基线）。seq 由库原子分配。 */
  appendDecision(key: string, title: string, body: string): { path: string; seq: number } {
    return this.editFeature(key, key, (archive, writes) => {
      const file = join(archive.featureDir(key), "决策记录.md");
      const before = readText(file);
      const seq = this.repos.appendDecision(this.project.id, key, title, body,
        maxDecision(file, before)).seq;
      const text = [`## D-${seq}：${title}`, ``, body, ``].join("\n");
      const path = archive.appendToFile(key, "决策记录.md", text, writes, before);
      return { path, seq };
    });
  }

  /** 更新功能状态：枚举校验（错字直接报错，首尾空白宽容剔除），防笔误使依赖队列永久排队 */
  updateStatus(key: string, status: string, mainSession?: string, title?: string) {
    const s = status.trim();
    assertFeatureStatus(s);
    assertWorkKey(key);
    return this.repos.transaction(() => {
      const feature = this.repos.upsertFeature(this.project.id, key, { status: s, mainSession, title });
      this.sync.writeFeature(feature, true, title !== undefined);
      return feature;
    });
  }

  /** 获取主处理锁：同一功能同一时刻只允许一个 Session。持有者重入返回 acquired=true。 */
  acquireLock(key: string, sessionId: string) {
    return this.repos.transaction(() => {
      new ArchiveService(this.project).assertFeatureDir(key);
      const id = this.project.id;
      // 只限制新锁。依赖变化后，已有锁仍按原规则处理重入和冲突。
      if (!this.repos.getLock(id, key)) {
        const status = this.repos.getFeature(id, key)?.status ?? new ArchiveService(this.project).indexStatus(key);
        if (status === "排队中" || new BranchService(this.repos, this.project).blockedBy(key).length) {
          throw new Error("请核对依赖后重新开工");
        }
      }
      return this.repos.acquireLock(id, key, sessionId);
    });
  }

  releaseLock(key: string, sessionId: string) {
    return this.repos.releaseLock(this.project.id, key, sessionId);
  }

  /** 功能标记"已完成"或锁持有者失联时的强制释放（需在会话记录中说明理由）。 */
  forceReleaseLock(key: string) {
    this.repos.forceReleaseLock(this.project.id, key);
  }

  /**
   * 换机状态重建（init 步骤）：扫描 features/ 目录与开发索引，把 db 中无记录的功能 key
   * 回写为 db 元数据（title/status 取自开发索引行；索引缺失/损坏时降级为默认标题 + 待澄清）。
   * db 已有记录一律不动（db 为准）；档案记录的会话仅供追溯，不继承另一台机器的会话、锁或分支。
   * 幂等：重复执行只补新出现的 key。
   */
  rebuildFromArchive(): {
    restored: { key: string; title: string; status: string }[];
    skipped: string[];
    notes: string[];
  } {
    const archive = new ArchiveService(this.project);
    const rows = archive.indexRows();
    const disk = new Set(archive.listFeatureKeysOnDisk());
    const keys = [...new Set([...disk, ...rows.keys()])].sort();
    const restored: { key: string; title: string; status: string }[] = [];
    const skipped: string[] = [];
    const notes: string[] = [];
    for (const key of keys) {
      if (key === SPEC_UPGRADE_FEATURE_KEY) {
        // 保留 key 兜底：升级决策记录载体（含存量六件套目录），一律不回写为功能
        skipped.push(key);
        continue;
      }
      try {
        if (disk.has(key)) assertWorkKey(key);
        else archive.assertFeatureDir(key);
      } catch (err) {
        notes.push(`跳过非法功能键或目录 ${key}：${err}`);
        skipped.push(key);
        continue;
      }
      if (this.repos.getFeature(this.project.id, key)) {
        skipped.push(key);
        continue;
      }
      const row = rows.get(key);
      const raw = row?.status ?? "";
      const status = (FEATURE_STATUSES as readonly string[]).includes(raw) ? raw : "待澄清";
      if (row?.status && status !== row.status) {
        notes.push(`${key}：索引状态「${row.status}」非法，回落为「待澄清」`);
      }
      if (!row) notes.push(`${key}：开发索引无该行，按默认标题/待澄清 回写`);
      if (!this.repos.insertMissingFeature(this.project.id, key, row?.title ?? key, status)) {
        skipped.push(key);
        continue;
      }
      restored.push({ key, title: row?.title ?? key, status });
    }
    if (restored.length > 0) {
      notes.push("不会继承主处理 Session、锁或登记分支。请核对本地分支，用自己的会话取锁后再执行 update-status --session");
    }
    return { restored, skipped, notes };
  }

  /**
   * 写入穿透：结构化更新验收清单（勾选/取消勾选/追加），重写 features/<key>/验收清单.md
   * （文件为源，checkbox 格式与模板一致）并刷新同步基线。
   * 定位方式：纯数字按条目序号（1 起）；其余按文本子串模糊匹配，多个候选时报错列出全部候选。
   */
  updateChecklist(
    key: string,
    ops: { check?: string[]; uncheck?: string[]; append?: string[] },
  ): { path: string; updated: number; appended: number; items: ReturnType<ArchiveService["checklistItems"]> } {
    return this.editFeature(key, key, (archive, writes) => {
      const target = join(archive.featureDir(key), "验收清单.md");
      const before = readText(target);
      const lines = before.split("\n");
      const eol = before.includes("\r\n") ? "\r\n" : "\n";
      const items = archive.checklistItems(key, before);
      const apply = (spec: string, checked: boolean) => {
        const item = this.resolveChecklistItem(items, spec);
        lines[item.lineIndex] = lines[item.lineIndex].replace(/- \[[ xX]\]/, checked ? "- [x]" : "- [ ]");
        item.checked = checked;
      };
      for (const s of ops.check ?? []) apply(s, true);
      for (const s of ops.uncheck ?? []) apply(s, false);
      const appended = (ops.append ?? []).map((t) => t.trim()).filter(Boolean);
      let content = lines.join("\n");
      for (const text of appended) {
        content += content.endsWith("\n") || content === "" ? `- [ ] ${text}${eol}` : `${eol}- [ ] ${text}${eol}`;
      }
      writes.write(target, before, content);
      return { path: target, updated: (ops.check?.length ?? 0) + (ops.uncheck?.length ?? 0), appended: appended.length, items: archive.checklistItems(key, content) };
    });
  }

  private resolveChecklistItem(
    items: { index: number; lineIndex: number; text: string; checked: boolean }[],
    spec: string,
  ) {
    const s = spec.trim();
    if (/^\d+$/.test(s)) {
      const item = items.find((i) => i.index === Number(s));
      if (!item) throw new Error(`验收清单无第 ${s} 项（共 ${items.length} 项）`);
      return item;
    }
    const candidates = items.filter((i) => i.text.includes(s));
    if (candidates.length === 0) {
      throw new Error(`验收清单无匹配「${s}」的条目`);
    }
    if (candidates.length > 1) {
      throw new Error(`「${s}」匹配到多个验收项，请用序号或更完整文本：\n${candidates.map((c) => `  ${c.index}. ${c.text}`).join("\n")}`);
    }
    return candidates[0];
  }

  /** 疑似僵尸锁清单：持有超过阈值（.twig.json 的 staleLockHours，默认 24 小时）的主处理锁，纯查询不改结构。 */
  staleLocks(): { key: string; sessionId: string; acquiredAt: string; heldMs: number }[] {
    return this.repos
      .listLocks(this.project.id)
      .map((l) => ({ key: l.featureKey, sessionId: l.sessionId, acquiredAt: l.acquiredAt, heldMs: lockHeldMs(l.acquiredAt) }))
      .filter((l) => l.heldMs / 3_600_000 > this.staleLockHours);
  }
}
