import { assertProjectCurrent } from "./projectResolver.js";
import { ArchiveService } from "./archiveService.js";
import { SyncService } from "./syncService.js";
import { execFileSync } from "node:child_process";
import type { Feature, Project } from "../domain/types.js";
import { assertTaskType, assertWorkKey, checkSession } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";

export interface StartFeatureResult {
  queued: boolean;
  branch: string | null;
  /** 临时分支的源分支（仅新需求拉分支时有值） */
  base: string | null;
  blockers: string[];
  message: string;
}

/**
 * 临时分支命名分隔符：<源分支><分隔符><功能名>。
 * 2026-12-09 老板拍板：用 "-" 连接（规则原文的 "/" 因 git 禁止 ref X 与 X/... 共存（D/F 冲突）
 * 物理不可实现，源分支存在时 <源分支>/<功能名> 永远创建失败）。
 */
export const FEATURE_BRANCH_SEPARATOR = "-";

/** 临时分支名：<源分支><分隔符><功能名>，如 main-奖励配置、feature/财务工资报表开发-奖励配置 */
export function featureBranchName(base: string, key: string): string {
  return `${base}${FEATURE_BRANCH_SEPARATOR}${key}`;
}

/** 只读可达依赖。未完成/缺失的节点沿反向边传播阻塞；两个 Set 遍历都会处理新增项，环中每个节点只处理一次。 */
export function unreadyDependencies(keys: string[], lookup: (key: string) => Pick<Feature, "status" | "dependsOn"> | undefined) {
  const visit = new Set(keys);
  const blocked = new Set<string>();
  const dependents = new Map<string, string[]>();
  for (const key of visit) {
    const feature = lookup(key);
    if (feature?.status !== "已完成") {
      blocked.add(key);
      continue;
    }
    for (const dep of feature.dependsOn) {
      if (dep === key) continue;
      visit.add(dep);
      const parents = dependents.get(dep) ?? [];
      parents.push(key);
      dependents.set(dep, parents);
    }
  }
  for (const key of blocked) {
    for (const parent of dependents.get(key) ?? []) blocked.add(parent);
  }
  return blocked;
}

/**
 * 分支与排队服务：
 * - 新需求：开工前必须先与开发者确认源分支（base，未指定时默认当前分支），
 *   先获取主处理锁（锁被其他 Session 持有则直接失败，不产生任何副作用），
 *   成功后从源分支拉临时分支 <源分支><分隔符><key>，状态置「开发中」；
 * - 声明了 depends_on 的功能：任一依赖未「已完成」则进入「排队中」，不拉分支；
 * - 其他任务类型（延续/缺陷/重构等）：复用当前分支，仅登记与加锁。
 * twig 与 Agent 均不执行 git commit/push——提交永远由开发者本人完成。
 */
export class BranchService {
  constructor(
    private repos: Repositories,
    private project: Project,
  ) {}

  private git(args: string[], quiet = false): string {
    return execFileSync("git", ["-C", this.project.rootPath, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", quiet ? "pipe" : "inherit"],
    }).trim();
  }

  currentBranch(): string {
    return this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
  }

  private assertBranchExists(base: string): void {
    try {
      this.git(["rev-parse", "--verify", `${base}^{commit}`], true);
    } catch {
      throw new Error(`源分支不存在：${base}；开工前请先与开发者确认从哪个源分支拉临时分支`);
    }
  }

  private assertRefName(name: string): void {
    try {
      this.git(["check-ref-format", "--branch", name], true);
    } catch {
      throw new Error(`临时分支名不合法：${name}（源分支与功能 key 拼接后须符合 git ref 规范）`);
    }
  }

  startFeature(key: string, taskType: string, sessionId: string, title?: string, dependsOn: string[] = [], base?: string): StartFeatureResult {
    checkSession(key, sessionId);
    return this.repos.transaction(() => {
      new ArchiveService(this.project).assertFeatureDir(key);
      const holder = this.repos.getLock(this.project.id, key);
      if (holder && holder.sessionId !== sessionId) throw new Error(`主处理锁被 ${holder.sessionId} 持有，无法开工，请先协调`);
      const existing = dependsOn.length ? undefined : this.repos.getFeature(this.project.id, key);
      const deps = existing?.dependsOn ?? dependsOn;
      for (const dep of deps) assertWorkKey(dep);
      const blockers = this.blockedBy(key, deps);
      const retain = existing?.status === "排队中" || blockers.length > 0;
      const result = this.start(key, taskType, sessionId, title, retain ? deps : dependsOn, blockers, base);
      // 排队不会切换工作分支，也不得改变暂存区。
      const feature = this.repos.getFeature(this.project.id, key)!;
      try {
        if (result.base) assertProjectCurrent(this.project);
        new SyncService(this.repos, this.project).writeFeature(feature, !result.queued, title !== undefined);
      } catch (err) {
        if (!result.base) throw err;
        // Git 已切换分支，不能因数据库回滚而静默删除工作分支。
        throw new Error(`已切换到 ${result.branch}，但开工登记已回滚。修正档案后请在该分支按延续任务重新开工。${err}`);
      }
      return result;
    });
  }

  private start(key: string, taskType: string, sessionId: string, title: string | undefined, dependsOn: string[], blockers: string[], base?: string): StartFeatureResult {
    // 0. 入口枚举校验：错字/任意类型直接报错（首尾空白宽容剔除），防止静默落入"复用当前分支"
    const type = taskType.trim();
    assertTaskType(type);
    assertWorkKey(key); // 防路径穿越：非新需求类型不拼分支名，原有 check-ref-format 覆盖不到
    // 1. 依赖排队检查：任一依赖未「已完成」→ 排队，不拉分支
    if (blockers.length > 0) {
      this.repos.upsertFeature(this.project.id, key, {
        title,
        taskType: type,
        dependsOn,
        status: "排队中",
        mainSession: sessionId,
      });
      return {
        queued: true,
        branch: null,
        base: null,
        blockers,
        message: `依赖未就绪（${blockers.join("、")}），已登记为排队中；依赖合并完成、状态置「已完成」后重新调用 start_feature`,
      };
    }

    // 2. 新需求：先确认源分支，先取主处理锁，成功后再拉临时分支
    if (type === "新需求") {
      const source = base ?? this.currentBranch();
      const branch = featureBranchName(source, key);
      this.assertBranchExists(source);
      this.assertRefName(branch);
      const priorLock = this.repos.getLock(this.project.id, key);
      const lock = this.repos.acquireLock(this.project.id, key, sessionId);
      if (!lock.acquired) {
        throw new Error(
          `主处理锁被 ${lock.holder} 持有，无法开工：本次未创建分支、未切换分支、未写入登记。请先联系持有者协调；确认其失联后可先执行 lock release --force 释放锁，再重新 start-feature`,
        );
      }
      try {
        this.git(["checkout", "-b", branch, source]);
      } catch (e) {
        // 仅回滚本次新获取的锁；本 Session 原本就持锁（幂等重入）时不动既有锁
        if (!priorLock || priorLock.sessionId !== sessionId) {
          this.repos.releaseLock(this.project.id, key, sessionId);
        }
        const detail = (e as { stderr?: Buffer | string }).stderr?.toString().trim() || (e instanceof Error ? e.message : String(e));
        throw new Error(`创建临时分支 ${branch}（基于 ${source}）失败：${detail}（已回滚本次获取的主处理锁）`);
      }
      this.repos.upsertFeature(this.project.id, key, {
        title,
        taskType: type,
        dependsOn,
        branch,
        status: "开发中",
        mainSession: sessionId,
      });
      const baseNote = base ? "" : `（未指定源分支，默认基于当前分支 ${source}；开工前应先与开发者确认源分支）`;
      return {
        queued: false,
        branch,
        base: source,
        blockers: [],
        message: `已基于源分支 ${source} 创建临时分支 ${branch}${baseNote}，获得主处理锁（${sessionId}）；开发完成后由开发者本人提交并合回 ${source}`,
      };
    }

    // 3. 其他类型：复用当前分支
    const branch = this.currentBranch();
    const lock = this.repos.acquireLock(this.project.id, key, sessionId);
    if (!lock.acquired) throw new Error(`主处理锁被 ${lock.holder} 持有，请先协调`);
    this.repos.upsertFeature(this.project.id, key, {
      title,
      taskType: type,
      dependsOn,
      branch,
      status: "开发中",
      mainSession: sessionId,
    });
    return {
      queued: false,
      branch,
      base: null,
      blockers: [],
      message: `复用当前分支 ${branch}，获得主处理锁（${sessionId}）`,
    };
  }

  /** 依赖排队视图：某功能当前被哪些未完成依赖阻塞（供 list/get 状态展示）。 */
  blockedBy(key: string, deps = this.repos.getFeature(this.project.id, key)?.dependsOn ?? [], unready?: ReadonlySet<string>): string[] {
    const direct = deps.filter(dep => dep !== key);
    const blocked = unready ?? unreadyDependencies(direct, dep => this.repos.getFeature(this.project.id, dep));
    return direct.filter(dep => blocked.has(dep));
  }
}
