import { describe, expect, it } from "vitest";
import { dependencyTrace } from "../src/services/dependencyTrace.js";

function feature(key: string, dependsOn: string[] = [], status = "已完成") {
  return { key, dependsOn, status };
}

describe("排队原因", () => {
  it("沿已完成及仍排队的中间节点找到真正未完成的上游，保留原始状态", () => {
    const trace = dependencyTrace([
      feature("页面", ["接口"]), feature("接口", ["服务"], "排队中"),
      feature("服务", ["模型"]), feature("模型", [], "验证中"),
    ]);
    expect(trace("页面", ["接口"])).toEqual({
      paths: [{ kind: "unfinished", path: ["页面", "接口", "服务", "模型"], status: "验证中" }],
      omitted: 0,
    });
    expect(trace("服务", ["模型"]).paths[0].path).toEqual(["服务", "模型"]);
    expect(trace("页面", [])).toEqual({ paths: [], omitted: 0 });
  });

  it("未完成环与未登记依赖并存，闭环包含入口，忽略自依赖", () => {
    const trace = dependencyTrace([
      feature("A", ["A", "B"], "排队中"), feature("B", ["A", "X"], "排队中"),
    ]);
    expect(trace("A", ["B"]).paths).toEqual([
      { kind: "cycle", path: ["A", "B", "A"] },
      { kind: "missing", path: ["A", "B", "X"] },
    ]);
    expect(trace("B", ["A"]).paths).toEqual([{ kind: "cycle", path: ["B", "A", "B"] }]);
  });

  it("全部完成的环仅显示环外阻塞，排队解除后不单独报警", () => {
    const ring = [feature("A", ["B"]), feature("B", ["A", "X"])];
    expect(dependencyTrace(ring)("C", ["A", "B"]).paths).toEqual([
      { kind: "missing", path: ["C", "B", "X"] },
    ]);
    expect(dependencyTrace([...ring, feature("X")])("C", [])).toEqual({ paths: [], omitted: 0 });
  });

  it("分叉汇合保留最短见证，不把共享依赖判成环", () => {
    const trace = dependencyTrace([
      feature("A", ["B", "C"]), feature("B", ["D", "E"]), feature("C", ["X"]),
      feature("D", ["X"]), feature("E", ["E"], "开发中"),
    ]);
    expect(trace("A", ["B", "C"]).paths).toEqual([
      { kind: "unfinished", path: ["A", "B", "E"], status: "开发中" },
      { kind: "missing", path: ["A", "C", "X"] },
    ]);
  });

  it("九层共享依赖仅展开一次，19 个节点的菱形图可在预算内找到缺失登记", () => {
    const root = feature("root", ["a0", "b0"], "排队中");
    const rows = [root];
    for (let i = 0; i < 9; i++) {
      const deps = i === 8 ? ["missing"] : ["a" + (i + 1), "b" + (i + 1)];
      rows.push(feature("a" + i, deps), feature("b" + i, deps));
    }
    const expected = {
      paths: [{ kind: "missing", path: ["root", "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "missing"] }],
      omitted: 0,
    };
    expect(dependencyTrace(rows)("root", root.dependsOn)).toEqual(expected);
    // 下游环也依赖这张图，不能影响 root 自身的追溯。
    rows.push(feature("X", ["root", "Y"], "排队中"), feature("Y", ["X"], "排队中"));
    expect(dependencyTrace(rows)("root", root.dependsOn)).toEqual(expected);
  });

  it("跨分支的真实环仍能闭合，环外的共享依赖保留最短路径", () => {
    const trace = dependencyTrace([
      feature("A", ["B", "C"]), feature("B", ["D", "E"]), feature("C", ["B", "E"]),
      feature("D", ["C"], "开发中"), feature("E", ["missing"]),
    ]);
    expect(trace("A", ["B", "C"]).paths).toEqual([
      { kind: "missing", path: ["A", "B", "E", "missing"] },
      { kind: "cycle", path: ["A", "B", "D", "C", "B"] },
    ]);
  });

  it("同一深度先遇到截断时，仍优先展示真实根因", () => {
    const chain = Array.from({ length: 15 }, (_, i) => feature(String(i), [String(i + 1)]));
    const forks = Array.from({ length: 10 }, (_, i) => feature("fork" + i, ["deep"]));
    const trace = dependencyTrace([...chain, feature("15", [...forks.map(f => f.key), "missing"]), ...forks]);
    const { paths } = trace("0", ["1"]);
    expect(paths[0].kind).toBe("missing");
    expect(paths[0].path.at(-1)).toBe("missing");
    expect(paths.at(-1)?.kind).toBe("limit");
  });

  it("多个入口指向同一未完成环，仅展示一次", () => {
    const trace = dependencyTrace([
      feature("B", ["C"], "排队中"), feature("C", ["B"], "开发中"),
    ]);
    expect(trace("A", ["B", "C"]).paths).toEqual([{ kind: "cycle", path: ["A", "B", "C", "B"] }]);
  });

  it("稠密分叉触发遍历预算时，已满的列表仍显示截断提示", () => {
    const keys = Array.from({ length: 30 }, (_, i) => String(i));
    const trace = dependencyTrace(keys.map(k => feature(k, [...keys, "未知-" + k])));
    const { paths, omitted } = trace("A", keys);
    expect(paths).toHaveLength(8);
    expect(paths[7].kind).toBe("limit");
    expect(omitted).toBeGreaterThan(0);
  });

  it("深链迭代截断，宽图明确省略数，结果稳定", () => {
    const trace = dependencyTrace(Array.from({ length: 10000 }, (_, i) => feature(String(i), [String(i + 1)])));
    expect(trace("0", ["1"]).paths).toEqual([
      { kind: "limit", path: Array.from({ length: 17 }, (_, i) => String(i)) },
    ]);
    const wide = Array.from({ length: 30 }, (_, i) => "missing-" + i);
    const result = trace("A", wide);
    expect(result.paths).toHaveLength(8);
    expect(result.omitted).toBe(22);
    expect(trace("A", wide)).toEqual(result);
  });
});
