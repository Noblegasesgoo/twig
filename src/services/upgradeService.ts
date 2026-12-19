import type { SpecUpgradeProjectResult, UpgradeOptions } from "../domain/types.js";
import { schemaVersion, withSnapshot } from "../storage/db.js";
import { Repositories } from "../storage/repositories.js";
import { ProjectResolver } from "./projectResolver.js";
import { SpecService } from "./specService.js";

/** CLI 与 MCP 的只读预演及带指纹执行。首次访问只读快照，不触发 openDb 或项目刷新。 */
export function plannedUpgrade(
  opts: UpgradeOptions & { all?: boolean; root?: string },
  writable: () => Repositories,
  active?: Repositories,
) {
  if (opts.dryRun && opts.plan !== undefined) throw new Error("预演不能同时执行计划");
  if (!opts.dryRun && (typeof opts.plan !== "string" || !/^[a-f0-9]{64}(,[a-f0-9]{64})*$/.test(opts.plan))) {
    throw new Error("无效计划，请重新预演（--dry-run）");
  }
  function run(repos: Repositories): SpecUpgradeProjectResult[] {
    const projects = opts.all ? repos.listProjects() : [new ProjectResolver(repos).lookup(opts.root)];
    return projects.map(p => {
      const item = { name: p.name, rootPath: p.rootPath };
      try {
        const check = new SpecService(repos).upgradeRegistered(p, { ...opts, dryRun: true, plan: undefined });
        if (opts.dryRun) return { ...item, ok: true, result: check };
        if (!opts.plan!.split(",").includes(check.plan!)) {
          return { ...item, ok: true, result: { upgraded: false, fromVersion: check.fromVersion,
            version: check.fromVersion, status: "输入已变化，已跳过，请重新预演（--dry-run）" } };
        }
        const live = writable();
        const current = live.getProjectByRoot(p.rootPath);
        if (!current) throw new Error("登记已变化");
        // 重新从当前库、模板和文件计算指纹，绝不执行缓存的合并内容。
        return { ...item, ok: true, result: new SpecService(live).upgradeRegistered(current, opts) };
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        return { ...item, ok: false, error: opts.dryRun ? reason : `${reason}，已跳过，请重新预演（--dry-run）` };
      }
    });
  }
  const results = active ? run(active) : withSnapshot((db, version) => {
    if (version < 6 || version > schemaVersion) throw new Error(`数据库版本 v${version} 不兼容，请运行 twig doctor`);
    return run(new Repositories(db));
  });
  const summary = {
    total: results.length,
    changes: results.filter(r => r.result?.wouldUpgrade || r.result?.upgraded).length,
    overrides: results.filter(r => r.result?.localEditsOverridden).length,
    conflicts: results.reduce((n, r) => n + (r.result?.conflictCount ?? 0), 0),
    latest: results.filter(r => r.result?.status === "已是最新").length,
    skipped: results.filter(r => r.result?.status.includes("跳过") || r.error?.startsWith("目录不存在")).length,
    failed: results.filter(r => !r.ok && !r.error?.startsWith("目录不存在")).length,
  };
  const plan = opts.dryRun ? results.flatMap(r => r.result?.plan ?? []).join(",") : undefined;
  return { dryRun: !!opts.dryRun, results, summary, plan };
}
