/** 领域模型：devguard 各层共用的纯类型定义。 */

export interface Project {
  id: number;
  name: string;
  /** 仓库根目录绝对路径 */
  rootPath: string;
  /** 档案根目录（相对 rootPath），如 doc/development */
  archiveRoot: string;
  /** 规范文件相对 rootPath 的路径 */
  specFile: string;
  createdAt: string;
}

export interface Feature {
  id: number;
  projectId: number;
  key: string;
  title: string;
  status: string;
  mainSession: string;
  updatedAt: string;
}

export interface SessionEntry {
  id: number;
  projectId: number;
  featureKey: string;
  seq: number;
  title: string;
  content: string;
  startedAt: string;
  endedAt: string | null;
}

export interface DecisionEntry {
  id: number;
  projectId: number;
  featureKey: string;
  seq: number;
  title: string;
  body: string;
  createdAt: string;
}

export interface SpecVersion {
  id: number;
  projectId: number;
  version: string;
  content: string;
  createdAt: string;
}

export type IssueLevel = "error" | "warn";

export interface HandoffIssue {
  level: IssueLevel;
  check: string;
  message: string;
}

export interface HandoffReport {
  project: string;
  checkedAt: string;
  ok: boolean;
  errors: number;
  warnings: number;
  issues: HandoffIssue[];
}

/** 仓库内 .devguard.json 的项目配置（随仓库走，便于多人/多机共享路径映射） */
export interface ProjectFile {
  name: string;
  archiveRoot: string;
  specFile: string;
  /** 质量命令（可选），如 { "test": "mvn test", "build": "mvn package" } */
  qualityCommands?: Record<string, string>;
}

export const SIX_FILES = [
  "功能契约.md",
  "当前进度.md",
  "需求与方案.md",
  "决策记录.md",
  "会话记录.md",
  "验收清单.md",
] as const;

export type SixFile = (typeof SIX_FILES)[number];
