import { createHash } from "node:crypto";
import { assertFeatureKey, assertSessionId, checkSession, resolveStaleLockHours, type NextAction, type Project } from "../domain/types.js";
import { Repositories } from "../storage/repositories.js";
import { schemaVersion, withSnapshot } from "../storage/db.js";
import { ArchiveService } from "./archiveService.js";
import { BranchService } from "./branchService.js";
import { dependencyTrace } from "./dependencyTrace.js";
import { FeatureService } from "./featureService.js";
import { actionLabels, recommend } from "./nextActions.js";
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

function compareScope(paths: string[], peers: ReturnType<Repositories["scopedLocks"]>) {
  const unknown = peers.filter(l => !l.paths.length).map(({ key, session }) => ({ key, session }));
  const conflicts = peers.flatMap(l => paths.flatMap(path =>
    l.paths.filter(other => overlaps(path, other)).map(other => ({ path, other, key: l.key, session: l.session }))));
  return { paths, conflicts, unknown };
}

function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export class Collaboration {
  constructor(private repos: Repositories, private project: Project) {}

  private revision(key: string, lock: ReturnType<Repositories["scopedLocks"]>[number] | undefined, blockedBy?: string[], index?: ReturnType<ArchiveService["indexRows"]>) {
    const id = this.project.id;
    const feature = this.repos.getFeature(id, key);
    const registration = feature ?? (index ?? new ArchiveService(this.project).indexRows()).get(key);
    return digest([this.project, key, lock, registration, feature?.dependsOn.map(d => this.repos.getFeature(id, d)?.status),
      blockedBy ?? new BranchService(this.repos, this.project).blockedBy(key, feature?.dependsOn ?? []), this.repos.latestSessionId(id, key)]);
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

  private snapshot() {
    const p = this.project;
    const file = readProjectFile(p);
    const staleLockHours = resolveStaleLockHours(file.staleLockHours);
    const locks = this.repos.scopedLocks(p.id);
    const byKey = new Map(locks.map(l => [l.key, l]));
    const rows = this.repos.listFeatures(p.id);
    const trace = dependencyTrace(rows);
    const service = new FeatureService(this.repos, p, staleLockHours);
    const index = new ArchiveService(p).indexRows();
    const states = service.listSummaries(rows, index);
    const waiting = new Map<string, string[]>();
    for (const f of states) {
      for (const dep of new Set(f.blockedBy)) {
        if (!waiting.has(dep)) waiting.set(dep, []);
        waiting.get(dep)!.push(f.key);
      }
    }
    const details = (f: typeof states[number], session?: string) => ({
      ...recommend(f, session), waitingOnMe: waiting.get(f.key) ?? [], trace: trace(f.key, f.blockedBy),
      revision: this.revision(f.key, byKey.get(f.key), f.blockedBy, index),
    });
    const warning = file.name !== p.name || file.archiveRoot !== p.archiveRoot || file.specFile !== p.specFile ||
      file.archiveLocation !== p.archiveLocation ? "配置与登记不同，按登记读取。请先运行 twig doctor 核对后再初始化" : undefined;
    return { service, locks, byKey, states, details, staleLockHours, warning };
  }

  nextActions(opts: { session?: string; key?: string; paths?: unknown } = {}) {
    const { key, session } = opts;
    if (session !== undefined) assertSessionId(session);
    if (key !== undefined) assertFeatureKey(key);
    const paths = opts.paths === undefined ? [] : normalizeScope(opts.paths);
    const { states, details, locks, warning } = this.snapshot();
    const selected = key === undefined ? states : states.filter(f => f.key === key);
    if (key !== undefined && !selected.length) throw new Error(`找不到功能 ${key}，请核对项目和功能 key`);

    // 只投影行动所需的字段，避免向 Agent 发送交接正文、清单内容和锁内部标识。
    const order = Object.keys(actionLabels) as NextAction[];
    const counts = Object.fromEntries(order.map(action => [action, 0])) as Record<NextAction, number>;
    const items = selected.map(f => {
      const info = details(f, session);
      counts[info.action]++;
      return { key: f.key, title: f.title, status: f.status, branch: f.branch, onDisk: f.onDisk,
        holder: f.lock?.sessionId ?? null, stale: f.lock?.stale ?? false, blockedBy: f.blockedBy,
        taskType: f.taskType, dependsOn: f.dependsOn, ...info };
    }).sort((a, b) => order.indexOf(a.action) - order.indexOf(b.action));
    // 只有目标功能且会话匹配时才排除自身。即使是同一会话，其他功能的声明仍需考虑。
    const scope = paths.length ? compareScope(paths, locks.filter(l => l.key !== key || l.session !== session)) : undefined;
    return { project: this.project.name, session: session ?? null, warning, counts, items, scope };
  }

  overview() {
    const p = this.project;
    const { service, states, details, byKey, locks, staleLockHours, warning } = this.snapshot();
    const quality = new QualityService(this.repos, p);
    const latest = quality.latestRun();
    const features = states.map(f => ({ ...service.withDetails(f), ...details(f),
      ...compareScope(byKey.get(f.key)?.paths ?? [], locks.filter(l => l.key !== f.key)) }));
    return { name: p.name, rootPath: p.rootPath, archiveRoot: p.archiveRoot, archiveLocation: p.archiveLocation,
      staleLockHours, features, quality: latest && { ok: latest.ok, at: latest.createdAt, evidence: quality.evidence(latest.summary) },
      warning };
  }
}
