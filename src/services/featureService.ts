import type { Project } from "../domain/types.js";
import { assertFeatureStatus } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { ArchiveService } from "./archiveService.js";
import { SyncService } from "./syncService.js";
import { BranchService } from "./branchService.js";

/** 功能状态聚合：磁盘档案 + db 元数据 → agent 一眼可读的状态视图。 */
export class FeatureService {
  private sync: SyncService;

  constructor(
    private repos: Repositories,
    private project: Project,
  ) {
    this.sync = new SyncService(repos, project);
  }

  listFeatures() {
    const archive = new ArchiveService(this.project);
    const dbKeys = this.repos.listFeatures(this.project.id).map((f) => f.key);
    const keys = [
      ...new Set([...archive.listFeatureKeysOnDisk(), ...archive.listFeatureKeysInIndex(), ...dbKeys]),
    ].sort();
    return keys.map((key) => this.getState(key));
  }

  getState(key: string) {
    const archive = new ArchiveService(this.project);
    const meta = this.repos.getFeature(this.project.id, key);
    const onDisk = archive.listFeatureKeysOnDisk().includes(key);
    const lock = this.repos.getLock(this.project.id, key);
    const blockedBy = new BranchService(this.repos, this.project).blockedBy(key);
    const indexStatus = archive.indexStatus(key);
    const status =
      blockedBy.length > 0 ? "排队中" : (meta?.status ?? indexStatus ?? (onDisk ? "待澄清" : "未建档"));
    return {
      key,
      title: meta?.title ?? "",
      status,
      taskType: meta?.taskType ?? "",
      branch: meta?.branch ?? "",
      dependsOn: meta?.dependsOn ?? [],
      blockedBy,
      mainSession: meta?.mainSession ?? "",
      onDisk,
      lock: lock ? { sessionId: lock.sessionId, acquiredAt: lock.acquiredAt } : null,
      sixFiles: onDisk ? archive.sixFileStatus(key) : null,
      openChecklistItems: onDisk ? archive.checklistUnchecked(key) : [],
      latestSession: this.repos.latestSession(this.project.id, key) ?? null,
      decisionCount: this.repos.listDecisions(this.project.id, key).length,
      updatedAt: meta?.updatedAt ?? null,
    };
  }

  /** 写入穿透：追加会话记录（文件 + db + 同步基线）。返回文件路径。 */
  appendSession(key: string, title: string, content: string, startedAt: string, endedAt: string | null): { path: string; seq: number } {
    const archive = new ArchiveService(this.project);
    archive.initFeature(key, title);
    const seq = this.repos.nextSessionSeq(this.project.id, key);
    const heading = `## S-${seq}：${title}`;
    const body = [`${heading}`, ``, `- 功能标识：${key}`, `- 开始时间：${startedAt}`, ``, content, ``].join("\n");
    const path = archive.appendToFile(key, "会话记录.md", body);
    this.repos.appendSession(this.project.id, key, seq, title, content, startedAt, endedAt);
    this.repos.upsertFeature(this.project.id, key, { title });
    this.sync.recordFile(path);
    return { path, seq };
  }

  /** 写入穿透：追加决策记录（文件 + db + 同步基线）。 */
  appendDecision(key: string, title: string, body: string): { path: string; seq: number } {
    const archive = new ArchiveService(this.project);
    archive.initFeature(key, key);
    const seq = this.repos.nextDecisionSeq(this.project.id, key);
    const text = [`## D-${seq}：${title}`, ``, body, ``].join("\n");
    const path = archive.appendToFile(key, "决策记录.md", text);
    this.repos.appendDecision(this.project.id, key, seq, title, body);
    this.sync.recordFile(path);
    return { path, seq };
  }

  /** 更新功能状态：枚举校验（错字直接报错，首尾空白宽容剔除），防笔误使依赖队列永久排队 */
  updateStatus(key: string, status: string, mainSession?: string, title?: string) {
    const s = status.trim();
    assertFeatureStatus(s);
    return this.repos.upsertFeature(this.project.id, key, { status: s, mainSession, title });
  }

  /** 获取主处理锁：同一功能同一时刻只允许一个 Session。持有者重入返回 acquired=true。 */
  acquireLock(key: string, sessionId: string) {
    return this.repos.acquireLock(this.project.id, key, sessionId);
  }

  releaseLock(key: string, sessionId: string) {
    return this.repos.releaseLock(this.project.id, key, sessionId);
  }

  /** 功能标记"已完成"或锁持有者失联时的强制释放（需在会话记录中说明理由）。 */
  forceReleaseLock(key: string) {
    this.repos.forceReleaseLock(this.project.id, key);
  }
}
