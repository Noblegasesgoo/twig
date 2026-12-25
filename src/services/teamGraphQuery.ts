import type { GraphEdge, GraphNode, GraphOptions } from "../domain/teamGraph.js";

type Direction = "upstream" | "downstream";
type Path = { direction: Direction; ids: string[] };
type Adjacency = Map<string, GraphEdge[]>;

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function indexEdges(edges: GraphEdge[], key: "from" | "to"): Adjacency {
  const index: Adjacency = new Map();
  for (const edge of edges) {
    const list = index.get(edge[key]);
    if (list) list.push(edge);
    else index.set(edge[key], [edge]);
  }
  return index;
}

function walk(roots: string[], indexes: Map<Direction, Adjacency>, depth: number, limit: number) {
  const selected = new Set(roots);
  const evidence = new Set<GraphEdge>();
  const paths: Path[] = [];
  let truncated = false;

  // 两个方向共享节点预算和 BFS 队列，各自去重。沿调用链到达汇合点时不能改走反向边。
  const visited = new Map<Direction, Set<string>>();
  const queue: Path[] = [];
  for (const direction of indexes.keys()) {
    visited.set(direction, new Set(roots));
    for (const id of roots) queue.push({ direction, ids: [id] });
  }
  for (const { direction, ids } of queue) {
    const seen = visited.get(direction)!;
    const adjacent = indexes.get(direction)!.get(ids[ids.length - 1]);
    if (!adjacent) continue;
    for (const edge of adjacent) {
      const next = direction === "upstream" ? edge.from : edge.to;
      if (seen.has(next)) continue;
      if (ids.length > depth || (selected.size >= limit && !selected.has(next))) {
        truncated = true;
        continue;
      }
      seen.add(next);
      selected.add(next);
      evidence.add(edge);
      const path = { direction, ids: [...ids, next] };
      paths.push(path);
      queue.push(path);
    }
  }
  return { selected, evidence, paths, truncated };
}

export function queryGraph(nodes: GraphNode[], edges: GraphEdge[], opts: GraphOptions) {
  const { query, focus, direction = "both", depth = 4, limit = 60 } = opts;
  const byId = new Map(nodes.map(node => [node.id, node]));
  const preview = query === undefined && focus === undefined && !opts.repo && !opts.kind && !opts.cross_repo;
  // Restrict only the starting points. Traversal still sees callers and dependencies
  // from other repositories, even when a single alias or node kind is requested.
  const boundary = opts.cross_repo ? new Set<string>() : undefined;
  if (boundary) {
    for (const edge of edges) {
      const from = byId.get(edge.from), to = byId.get(edge.to);
      if (from && to && from.repo !== to.repo) {
        boundary.add(from.id);
        boundary.add(to.id);
      }
    }
  }
  const needle = query?.toLowerCase() ?? "";
  const matches: { id: string; exact: boolean }[] = [];
  if (focus !== undefined) {
    if (byId.has(focus)) matches.push({ id: focus, exact: true });
  } else if (!preview) {
    for (const node of nodes) {
      if ((opts.repo && node.repo !== opts.repo) || (opts.kind && node.kind !== opts.kind)
          || (boundary && !boundary.has(node.id))) continue;
      const name = node.name.toLowerCase();
      const source = (node.repo + "/" + node.source).toLowerCase();
      if (name.includes(needle) || source.includes(needle)) {
        matches.push({ id: node.id, exact: name === needle || source === needle });
      }
    }
  }
  const matched = preview ? nodes.length : matches.length;
  if (!matched) return { roots: [], nodes: [], edges: [], paths: [], truncated: false, matched };

  // 扫描顺序不参与同距最短路径的选择。过滤掉端点缺失的边后在副本上排序。
  const ordered = edges.filter(e => byId.has(e.from) && byId.has(e.to)).sort((a, b) =>
    compare(a.from, b.from) || compare(a.to, b.to) || a.line - b.line ||
    compare(a.kind, b.kind) || compare(a.evidence, b.evidence));
  const roots: string[] = [];
  let selected = new Set<string>();
  let evidence = new Set<GraphEdge>();
  let paths: Path[] = [];
  let truncated = false;
  if (preview) {
    for (const { from, to } of ordered) {
      if (selected.size >= limit) break;
      selected.add(from);
      if (selected.size < limit) selected.add(to);
    }
    if (selected.size < limit) {
      for (const id of [...byId.keys()].sort()) {
        selected.add(id);
        if (selected.size >= limit) break;
      }
    }
    truncated = selected.size < matched;
  } else {
    const indexes = new Map<Direction, Adjacency>();
    if (direction !== "downstream") indexes.set("upstream", indexEdges(ordered, "to"));
    if (direction !== "upstream") indexes.set("downstream", indexEdges(ordered, "from"));
    const connected = (id: string) => indexes.get("upstream")?.has(id) || indexes.get("downstream")?.has(id);
    matches.sort((a, b) => Number(b.exact) - Number(a.exact) ||
      Number(!connected(a.id)) - Number(!connected(b.id)) || compare(a.id, b.id));

    // 宽泛匹配先为邻接节点预留半页。若有空位，再补入未展示的命中并重算最短路径。
    const cap = Math.ceil(limit / 2);
    const neighbors = new Set<string>();
    for (const { id } of matches) {
      if (neighbors.has(id)) continue;
      roots.push(id);
      if (roots.length === cap) break;
      if (matched > cap) {
        for (const edge of indexes.get("upstream")?.get(id) ?? []) neighbors.add(edge.from);
        for (const edge of indexes.get("downstream")?.get(id) ?? []) neighbors.add(edge.to);
      }
    }
    let result = walk(roots, indexes, depth, limit);
    const spare = limit - result.selected.size;
    if (spare && roots.length < matched) {
      const more = matches.filter(m => !result.selected.has(m.id)).slice(0, spare);
      if (more.length) {
        for (const match of more) roots.push(match.id);
        result = walk(roots, indexes, depth, limit);
      }
    }
    ({ selected, evidence, paths, truncated } = result);
    truncated ||= roots.length < matched;
  }

  // 每个方向每个非根节点至多一条路径，见证边最多 2 × limit。剩余空间保留闭环和其他调用点。
  for (const edge of ordered) {
    if (!selected.has(edge.from) || !selected.has(edge.to) || evidence.has(edge)) continue;
    if (evidence.size >= 4 * limit) {
      truncated = true;
      break;
    }
    evidence.add(edge);
  }
  return { roots, nodes: [...selected].map(id => byId.get(id)!), edges: [...evidence], paths, truncated, matched };
}
