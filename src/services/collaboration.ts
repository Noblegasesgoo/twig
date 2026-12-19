import { createHash } from "node:crypto";
import { checkSession, resolveStaleLockHours, type Project } from "../domain/types.js";
import { Repositories } from "../storage/repositories.js";
import { schemaVersion, withSnapshot } from "../storage/db.js";
import { BranchService } from "./branchService.js";
import { FeatureService } from "./featureService.js";
import { readProjectFile } from "./projectResolver.js";
import { QualityService } from "./qualityService.js";

export function readLocal<T>(fn: (repos: Repositories) => T, active?: Repositories) {
  if (active) return active.read(() => fn(active));
  return withSnapshot((db, version) => {
    if (version < 6 || version > schemaVersion) throw new Error(`数据库 v${version} 不兼容，请运行 twig doctor`);
    return fn(new Repositories(db));
  });
}

// 只处理声明字符串，不解析符号链接，也不要求文件已存在。
export function normalizeScope(values: unknown) {
  if (!Array.isArray(values) || values.length > 64) throw new Error("请提供不超过 64 项的路径数组");
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.length > 512 || /[:*?"<>|\x00-\x1f\x7f]/.test(value)) {
      throw new Error("范围必须是 512 字以内的相对路径，不支持通配符或盘符");
    }
    const path = value.trim().normalize("NFC").replaceAll("\\", "/");
    const parts = path.split("/").filter(part => part && part !== ".");
    if (path.startsWith("/") || !parts.length || parts.some(part => part === ".." || part.trim() !== part || part.endsWith("."))) {
      throw new Error("请使用项目相对路径，禁止根目录和上级目录");
    }
    result.add(parts.join("/"));
  }
  return [...result].sort();
}

function overlaps(a: string, b: string) {
  const left = a.toLowerCase(), right = b.toLowerCase();
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
}

function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export class Collaboration {
  constructor(private repos: Repositories, private project: Project) {}

  private revision(key: string, lock: ReturnType<Repositories["scopedLocks"]>[number] | undefined, blockedBy?: string[]) {
    const id = this.project.id;
    const feature = this.repos.getFeature(id, key);
    return digest([this.project, key, lock, feature, feature?.dependsOn.map(d => this.repos.getFeature(id, d)?.status),
      blockedBy ?? new BranchService(this.repos, this.project).blockedBy(key, feature?.dependsOn ?? []), this.repos.latestSession(id, key)?.id]);
  }

  verify(key: string, session: string, revision: string, requireHolder = true) {
    checkSession(key, session);
    const live = this.repos.getProjectByRoot(this.project.rootPath);
    if (!live || digest(live) !== digest(this.project)) throw new Error("项目登记已变化，请刷新");
    const lock = this.repos.scopedLocks(this.project.id).find(l => l.key === key);
    if (revision !== this.revision(key, lock)) throw new Error("功能或锁已变化，请刷新后复核");
    if (lock ? lock.session !== session : requireHolder) {
      throw new Error(lock ? `主处理锁被 ${lock.session} 持有，请只读旁观` : "请先显式取锁");
    }
  }

  acquire(key: string, session: string, revision: string) {
    return this.repos.transaction(() => {
      this.verify(key, session, revision, false);
      return new FeatureService(this.repos, this.project).acquireLock(key, session);
    });
  }

  release(key: string, session: string, revision: string) {
    return this.repos.transaction(() => {
      this.verify(key, session, revision);
      return this.repos.releaseLock(this.project.id, key, session);
    });
  }

  transition(key: string, session: string, revision: string, status: string) {
    return this.repos.transaction(() => {
      this.verify(key, session, revision, false);
      const features = new FeatureService(this.repos, this.project);
      if (features.getState(key).blockedBy.length) throw new Error("依赖未就绪，请保持排队");
      return features.updateStatus(key, status);
    });
  }

  declare(key: string, session: string, values: unknown, revision?: string) {
    checkSession(key, session);
    const paths = normalizeScope(values);
    return this.repos.transaction(() => {
      if (revision !== undefined) this.verify(key, session, revision);
      this.repos.setScope(this.project.id, key, session, paths);
      return { key, session, paths };
    });
  }

  overview() {
    const p = this.project;
    const file = readProjectFile(p);
    const staleLockHours = resolveStaleLockHours(file.staleLockHours);
    const locks = this.repos.scopedLocks(p.id);
    const quality = new QualityService(this.repos, p);
    const latest = quality.latestRun();
    const features = new FeatureService(this.repos, p, staleLockHours).listFeatures().map(f => {
      const mine = locks.find(l => l.key === f.key);
      const paths = mine?.paths ?? [];
      const peers = locks.filter(l => l.key !== f.key);
      const unknown = peers.filter(l => !l.paths.length).map(({ key, session }) => ({ key, session }));
      const conflicts = peers.flatMap(l => paths.flatMap(path =>
        l.paths.filter(other => overlaps(path, other)).map(other => ({ path, other, key: l.key, session: l.session }))));
      const next = f.blockedBy.length ? `等待 ${f.blockedBy.join("、")} 完成后重新开工`
        : f.lock ? (f.lock.stale ? "已超时，请联系持锁者，禁止自动接管" : "旁观者只读接续，等待持锁者交接并显式释放")
        : f.status === "排队中" ? "依赖已就绪，请重新开工"
        : f.status === "已完成" ? "已完成，可查阅交接和决策" : "先只读接续并核对变化，再显式取锁";
      return { ...f, paths, unknown, conflicts, next, revision: this.revision(f.key, mine, f.blockedBy) };
    });
    return { name: p.name, rootPath: p.rootPath, archiveRoot: p.archiveRoot, archiveLocation: p.archiveLocation,
      staleLockHours, features, quality: latest && { ok: latest.ok, at: latest.createdAt, evidence: quality.evidence(latest.summary) },
      warning: file.name !== p.name || file.archiveRoot !== p.archiveRoot || file.specFile !== p.specFile ||
        file.archiveLocation !== p.archiveLocation ? "配置与登记不同，按登记读取。请先运行 twig doctor 核对后再初始化" : undefined };
  }
}
