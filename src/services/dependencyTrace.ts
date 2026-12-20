import type { DependencyPath, Feature } from "../domain/types.js";
import { unreadyDependencies } from "./branchService.js";

const MAX_HOPS = 16;
const MAX_PATHS = 8;
const MAX_EDGES = 512;

// 拓扑剥离入度为零的节点。这些节点一定不在环上，只需展开第一次到达的路径。
// 剩余节点可能成环，不能直接按 key 去重，否则会漏掉跨分支的闭环。
function peel(graph: ReadonlyMap<string, string[]>) {
  const incoming = new Map<string, number>();
  for (const deps of graph.values()) {
    for (const dep of deps) incoming.set(dep, (incoming.get(dep) ?? 0) + 1);
  }
  const removed = new Set([...graph.keys()].filter(key => !incoming.has(key)));
  for (const key of removed) {
    for (const dep of graph.get(key)!) {
      const count = incoming.get(dep)! - 1;
      incoming.set(dep, count);
      if (!count && graph.has(dep)) removed.add(dep);
    }
  }
  return removed;
}

/** 对同一项目快照只构图一次。沿用开工判定，展示状态「排队中」不能用来反推原始原因。 */
export function dependencyTrace(features: readonly Pick<Feature, "key" | "status" | "dependsOn">[]) {
  const rows = new Map(features.map(f => [f.key, f]));
  const blocked = unreadyDependencies(features.flatMap(f => f.dependsOn), key => rows.get(key));
  const graph = new Map(features.map(f => [
    f.key, [...new Set(f.dependsOn.filter(dep => dep !== f.key && blocked.has(dep)))],
  ]));

  const acyclic = peel(graph);
  // 反向剥离环所依赖的无环分支，避免一个无关的下游环让共享上游重新被重复展开。
  if (graph.size > acyclic.size) {
    const reverse = new Map<string, string[]>();
    for (const key of graph.keys()) {
      if (!acyclic.has(key)) reverse.set(key, []);
    }
    for (const key of reverse.keys()) {
      for (const dep of graph.get(key)!) reverse.get(dep)?.push(key);
    }
    for (const key of peel(reverse)) acyclic.add(key);
  }

  return (key: string, blockedBy: readonly string[]): { paths: DependencyPath[]; omitted: number } => {
    const paths: DependencyPath[] = [];
    let limit: DependencyPath | undefined;
    let omitted = 0;
    function add(item: DependencyPath) {
      if (item.kind === "limit" && !limit) limit = item;
      else if (item.kind !== "limit" && paths.length < MAX_PATHS) paths.push(item);
      else omitted++;
    }

    // 广度优先保留最短见证。汇合不等于成环，只有当前路径上的重复节点才构成环。
    const queue = [[key]];
    const seen = new Set<string>();
    const cycles = new Set<string>();
    let edges = 0;
    search: for (let i = 0; i < queue.length; i++) {
      const path = queue[i];
      const current = path[path.length - 1];
      const deps = i === 0 ? blockedBy : graph.get(current)!;
      for (const dep of deps) {
        const next = [...path, dep];
        if (++edges > MAX_EDGES) {
          add({ kind: "limit", path: next });
          break search;
        }
        if (dep === current) continue;
        const start = path.indexOf(dep);
        if (start !== -1) {
          const ring = path.slice(start);
          // 全部完成的环不会自行阻塞；其外部依赖由同一轮遍历继续解释。
          if (ring.every(k => rows.get(k)?.status === "已完成")) continue;
          const id = JSON.stringify(ring.sort());
          if (!cycles.has(id)) add({ kind: "cycle", path: next });
          cycles.add(id);
          continue;
        }
        const terminal = !graph.get(dep)?.length;
        if (terminal || acyclic.has(dep)) {
          if (seen.has(dep)) continue;
          seen.add(dep);
        }
        if (terminal) {
          const row = rows.get(dep);
          if (!row) add({ kind: "missing", path: next });
          else if (row.status !== "已完成") add({ kind: "unfinished", path: next, status: row.status });
        } else if (path.length >= MAX_HOPS) {
          add({ kind: "limit", path: next });
        } else {
          queue.push(next);
        }
      }
    }
    // 优先展示已找到的根因，最后保留一条截断提示，不推测未探索的总数。
    if (limit) {
      if (paths.length === MAX_PATHS) {
        paths.pop();
        omitted++;
      }
      paths.push(limit);
    }
    return { paths, omitted };
  };
}
