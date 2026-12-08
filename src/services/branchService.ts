import { execFileSync } from "node:child_process";
import type { Project } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";

export interface StartFeatureResult {
  queued: boolean;
  branch: string | null;
  blockers: string[];
  message: string;
}

/**
 * 分支与排队服务：
 * - 新需求：从当前开发分支拉子分支 feature/<key>，获取主处理锁，状态置「开发中」；
 * - 声明了 depends_on 的功能：任一依赖未「已完成」则进入「排队中」，不拉分支；
 * - 其他任务类型（延续/缺陷/重构等）：复用当前分支，仅登记与加锁。
 * devguard 与 Agent 均不执行 git commit/push——提交永远由开发者本人完成。
 */
export class BranchService {
  constructor(
    private repos: Repositories,
    private project: Project,
  ) {}

  currentBranch(): string {
    return execFileSync("git", ["-C", this.project.rootPath, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
    }).trim();
  }

  startFeature(key: string, taskType: string, sessionId: string, title?: string, dependsOn: string[] = []): StartFeatureResult {
    // 1. 依赖排队检查：任一依赖未「已完成」→ 排队，不拉分支
    const blockers = dependsOn.filter((d) => {
      if (d === key) return false;
      const dep = this.repos.getFeature(this.project.id, d);
      return dep ? dep.status !== "已完成" : false; // 未登记的依赖不阻塞（视为新独立需求）
    });
    if (blockers.length > 0) {
      this.repos.upsertFeature(this.project.id, key, {
        title,
        taskType,
        dependsOn,
        status: "排队中",
        mainSession: sessionId,
      });
      return {
        queued: true,
        branch: null,
        blockers,
        message: `依赖未就绪（${blockers.join("、")}），已登记为排队中；依赖合并完成、状态置「已完成」后重新调用 start_feature`,
      };
    }

    // 2. 新需求：从当前开发分支拉子分支
    if (taskType === "新需求") {
      const branch = `feature/${key}`;
      const base = this.currentBranch();
      execFileSync("git", ["-C", this.project.rootPath, "checkout", "-b", branch, base], { stdio: ["ignore", "pipe", "pipe"] });
      const lock = this.repos.acquireLock(this.project.id, key, sessionId);
      this.repos.upsertFeature(this.project.id, key, {
        title,
        taskType,
        dependsOn,
        branch,
        status: "开发中",
        mainSession: sessionId,
      });
      return {
        queued: false,
        branch,
        blockers: [],
        message: lock.acquired
          ? `已基于 ${base} 创建子分支 ${branch}，获得主处理锁（${sessionId}）；开发完成后由开发者本人提交合并`
          : `分支 ${branch} 已创建，但主处理锁被 ${lock.holder} 持有，请先协调`,
      };
    }

    // 3. 其他类型：复用当前分支
    const branch = this.currentBranch();
    const lock = this.repos.acquireLock(this.project.id, key, sessionId);
    this.repos.upsertFeature(this.project.id, key, {
      title,
      taskType,
      dependsOn,
      branch,
      status: "开发中",
      mainSession: sessionId,
    });
    return {
      queued: false,
      branch,
      blockers: [],
      message: lock.acquired
        ? `复用当前分支 ${branch}，获得主处理锁（${sessionId}）`
        : `复用当前分支 ${branch}，但主处理锁被 ${lock.holder} 持有，请先协调`,
    };
  }

  /** 依赖排队视图：某功能当前被哪些未完成依赖阻塞（供 list/get 状态展示）。 */
  blockedBy(key: string): string[] {
    const meta = this.repos.getFeature(this.project.id, key);
    if (!meta) return [];
    return meta.dependsOn.filter((d) => {
      if (d === key) return false;
      const dep = this.repos.getFeature(this.project.id, d);
      return dep ? dep.status !== "已完成" : false;
    });
  }
}
