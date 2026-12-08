import type { Project } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { ArchiveService } from "./archiveService.js";

/** 功能状态聚合：磁盘档案 + db 元数据 → agent 一眼可读的状态视图。 */
export class FeatureService {
  constructor(
    private repos: Repositories,
    private project: Project,
  ) {}

  listFeatures() {
    const archive = new ArchiveService(this.project);
    const keys = [...new Set([...archive.listFeatureKeysOnDisk(), ...archive.listFeatureKeysInIndex()])].sort();
    return keys.map((key) => this.getState(key));
  }

  getState(key: string) {
    const archive = new ArchiveService(this.project);
    const meta = this.repos.getFeature(this.project.id, key);
    const onDisk = archive.listFeatureKeysOnDisk().includes(key);
    return {
      key,
      title: meta?.title ?? "",
      status: meta?.status ?? (onDisk ? "待澄清" : "未建档"),
      mainSession: meta?.mainSession ?? "",
      onDisk,
      sixFiles: onDisk ? archive.sixFileStatus(key) : null,
      openChecklistItems: onDisk ? archive.checklistUnchecked(key) : [],
      latestSession: this.repos.latestSession(this.project.id, key) ?? null,
      decisionCount: this.repos.listDecisions(this.project.id, key).length,
      updatedAt: meta?.updatedAt ?? null,
    };
  }

  /** 写入穿透：追加会话记录（文件 + db）。返回文件路径。 */
  appendSession(key: string, title: string, content: string, startedAt: string, endedAt: string | null): { path: string; seq: number } {
    const archive = new ArchiveService(this.project);
    archive.initFeature(key, title);
    const seq = this.repos.nextSessionSeq(this.project.id, key);
    const heading = `## S-${seq}：${title}`;
    const body = [`${heading}`, ``, `- 功能标识：${key}`, `- 开始时间：${startedAt}`, ``, content, ``].join("\n");
    const path = archive.appendToFile(key, "会话记录.md", body);
    this.repos.appendSession(this.project.id, key, seq, title, content, startedAt, endedAt);
    this.repos.upsertFeature(this.project.id, key, { title });
    return { path, seq };
  }

  /** 写入穿透：追加决策记录（文件 + db）。 */
  appendDecision(key: string, title: string, body: string): { path: string; seq: number } {
    const archive = new ArchiveService(this.project);
    archive.initFeature(key, key);
    const seq = this.repos.nextDecisionSeq(this.project.id, key);
    const text = [`## D-${seq}：${title}`, ``, body, ``].join("\n");
    const path = archive.appendToFile(key, "决策记录.md", text);
    this.repos.appendDecision(this.project.id, key, seq, title, body);
    return { path, seq };
  }

  updateStatus(key: string, status: string, mainSession?: string, title?: string) {
    return this.repos.upsertFeature(this.project.id, key, { status, mainSession, title });
  }
}
