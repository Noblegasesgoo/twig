import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "../src/domain/teamGraph.js";
import { queryGraph } from "../src/services/teamGraphQuery.js";

function node(id: string, name = id, repo = "app"): GraphNode {
  return { id, name, repo, source: id + ".ts", line: 1, kind: "symbol" };
}

function call(from: string, to: string, line = 1): GraphEdge {
  return { from, to, line, kind: "calls", evidence: "local" };
}

describe("本地代码图查询", () => {
  it("预览优先展示有边的节点，再补入孤立节点，不修改输入", () => {
    const nodes = [node("z"), node("a"), node("b")];
    const edges = [call("z", "missing"), call("b", "z")];
    expect(queryGraph(nodes, edges, { limit: 2 })).toEqual({
      roots: [], nodes: [node("b"), node("z")], edges: [call("b", "z")], paths: [],
      matched: 3, truncated: true,
    });
    expect(queryGraph(nodes, edges, {})).toMatchObject({ nodes: [node("b"), node("z"), node("a")], truncated: false });
    expect(nodes.map(n => n.id)).toEqual(["z", "a", "b"]);
    expect(edges.map(e => e.from)).toEqual(["z", "b"]);
    expect(queryGraph([], [], {})).toEqual({ roots: [], nodes: [], edges: [], paths: [], matched: 0, truncated: false });
  });

  it("同名符号按仓库区分，支持名称或仓库路径子串，精确 ID 区分大小写", () => {
    const nodes = [node("a", "fetchAll"), node("c", "fetch", "WEB"), node("b", "Fetch")];
    expect(queryGraph(nodes, [], { query: "FETCH" }).roots).toEqual(["b", "c", "a"]);
    expect(queryGraph(nodes, [], { query: "eB/C." }).roots).toEqual(["c"]);
    expect(queryGraph(nodes, [], { focus: "b" }).roots).toEqual(["b"]);
    for (const opts of [{ focus: "B" }, { query: "missing" }]) {
      expect(queryGraph(nodes, [], opts)).toEqual({
        roots: [], nodes: [], edges: [], paths: [], matched: 0, truncated: false,
      });
    }
  });

  it("双向分别查找影响和调用，不从汇合点转向，不自动关联文件和符号", () => {
    const nodes = ["root", "api", "db", "ui", "side", "other"].map(id => node(id));
    nodes.push({ ...node("file"), kind: "file", source: "root.ts" }, { ...node("lib"), kind: "file" });
    const edges = [
      call("ui", "api"), call("api", "root"), call("root", "db"), call("side", "db"), call("api", "other"),
      { ...call("file", "lib"), kind: "imports" as const },
    ];
    const result = queryGraph(nodes, edges, { focus: "root" });
    expect(result.paths).toEqual([
      { direction: "upstream", ids: ["root", "api"] },
      { direction: "downstream", ids: ["root", "db"] },
      { direction: "upstream", ids: ["root", "api", "ui"] },
    ]);
    expect(result.nodes.map(n => n.id)).toEqual(["root", "api", "db", "ui"]);
    expect(result.truncated).toBe(false);
    expect(queryGraph(nodes, edges, { focus: "root", direction: "upstream" }).paths)
      .toEqual(result.paths.filter(p => p.direction === "upstream"));
    expect(queryGraph(nodes, edges, { focus: "file" }).paths).toEqual([{ direction: "downstream", ids: ["file", "lib"] }]);
  });

  it("多起点共享最短路径，等长时按 ID 稳定选择，保留其余边及闭环", () => {
    const nodes = ["a", "b", "c", "d", "e"].map(id => node(id, id < "c" ? "start" : id));
    const edges = [call("a", "c"), call("b", "d"), call("c", "d"), call("b", "c"), call("d", "e"), call("e", "a")];
    const opts = { query: "start", direction: "downstream" as const, depth: 2 };
    const result = queryGraph(nodes, edges, opts);
    expect(result).toEqual(queryGraph([...nodes].reverse(), [...edges].reverse(), opts));
    expect(result.paths).toEqual([
      { direction: "downstream", ids: ["a", "c"] },
      { direction: "downstream", ids: ["b", "d"] },
      { direction: "downstream", ids: ["b", "d", "e"] },
    ]);
    expect(result.edges).toHaveLength(edges.length);
    expect(result.edges).toContainEqual(call("e", "a"));
    expect(result.truncated).toBe(false);
  });

  it("成环节点可以从两个方向抵达，递归和回边不重复展开", () => {
    const nodes = ["a", "b", "c"].map(id => node(id));
    const edges = [call("a", "a"), call("a", "b"), call("b", "c"), call("c", "a")];
    const result = queryGraph(nodes, edges, { focus: "a" });
    expect(result.paths.map(p => p.ids.join(""))).toEqual(["ac", "ab", "acb", "abc"]);
    expect(result.edges).toHaveLength(4);
    expect(result.truncated).toBe(false);
  });

  it("宽泛查询优先为路径保留名额，剩余空位补入孤立命中", () => {
    const nodes = ["a", "b", "c", "d", "e", "f"].map(id => node(id, "match"));
    const edges = [call("b", "d"), call("d", "e")];
    const result = queryGraph(nodes, edges, { query: "match", direction: "downstream", limit: 4 });
    expect(result).toMatchObject({ roots: ["b", "a"], matched: 6, truncated: true });
    expect(result.paths.map(p => p.ids)).toEqual([["b", "d"], ["b", "d", "e"]]);
    const sparse = queryGraph(nodes, edges.slice(0, 1), { query: "match", limit: 4 });
    expect(sparse.roots).toEqual(["b", "a", "c"]);
    expect(sparse.paths).toEqual([{ direction: "downstream", ids: ["b", "d"] }]);
    expect(result.nodes).toHaveLength(4);
    expect(queryGraph(nodes, edges, { query: "match", limit: 1 })).toMatchObject({
      nodes: [node("b", "match")], paths: [], edges: [], truncated: true,
    });
  });

  it("深度按边数计算，超出默认四跳才截断", () => {
    const nodes = Array.from({ length: 10_000 }, (_, i) => node(String(i)));
    const edges = nodes.slice(1).map((n, i) => call(String(i), n.id));
    const result = queryGraph(nodes, edges, { focus: "0" });
    expect(result.paths.at(-1)?.ids).toEqual(["0", "1", "2", "3", "4"]);
    expect(result.truncated).toBe(true);
    expect(queryGraph(nodes, edges, { focus: "0", depth: 8 }).paths).toHaveLength(8);
    expect(queryGraph(nodes, edges.slice(0, 4), { focus: "0" }).truncated).toBe(false);
    expect(queryGraph(nodes, edges, {}).nodes).toHaveLength(60);
  });

  it("稠密图限制边数，先保留每条返回路径的全部证据，节点满额时仍能闭环", () => {
    const nodes = Array.from({ length: 12 }, (_, i) => node(String(i)));
    const edges = nodes.flatMap(a => nodes.map(b => call(a.id, b.id)));
    const result = queryGraph(nodes, edges, { focus: "9", limit: 10 });
    expect(result.truncated).toBe(true);
    expect(result.nodes).toHaveLength(10);
    expect(result.edges).toHaveLength(40);
    expect(result.paths).toHaveLength(18);
    const selected = new Set(result.nodes.map(n => n.id));
    for (const { from, to } of result.edges) expect(selected.has(from) && selected.has(to)).toBe(true);
    for (const { ids, direction } of result.paths) {
      const order = direction === "upstream" ? [...ids].reverse() : ids;
      for (let i = 1; i < order.length; i++) expect(result.edges).toContainEqual(call(order[i - 1], order[i]));
    }
  });
});
