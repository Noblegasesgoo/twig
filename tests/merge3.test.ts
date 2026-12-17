import { describe, expect, it } from "vitest";
import { diffHunks, merge3 } from "../src/services/merge3.js";

const LABELS = { local: "本地修改（基于 v1）", incoming: "twig 模板 v2" };

describe("diffHunks（LCS 行级变更块）", () => {
  it("相邻增删合并为同一块，间隔一行匹配则分为两块", () => {
    const base = ["a", "b", "c", "d", "e"].map((l) => `-${l}`);
    const other = ["-a", "-b1", "-b2", "-c", "-d", "-e9"];
    const hunks = diffHunks(base, other);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({ baseStart: 1, baseEnd: 2 });
    expect(hunks[0].lines).toEqual(["-b1", "-b2"]);
    expect(hunks[1]).toMatchObject({ baseStart: 4, baseEnd: 5 });
    expect(hunks[1].lines).toEqual(["-e9"]);
  });

  it("纯插入为基线零宽区间（baseStart == baseEnd）", () => {
    const hunks = diffHunks(["a", "b"], ["a", "x", "b"]);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({ baseStart: 1, baseEnd: 1, lines: ["x"] });
  });

  it("完全一致时无变更块", () => {
    expect(diffHunks(["a", "b"], ["a", "b"])).toHaveLength(0);
  });
});

describe("merge3（三方行级合并）", () => {
  it("两侧不相交的修改同时落入，无冲突", () => {
    const base = ["H", "a", "b", "c", "T"];
    const local = ["H", "a", "本地改", "c", "T"];
    const incoming = ["H", "a", "b", "模板改", "T"];
    const r = merge3(base, local, incoming, LABELS);
    expect(r.conflicts).toHaveLength(0);
    expect(r.lines).toEqual(["H", "a", "本地改", "模板改", "T"]);
  });

  it("纯插入（零宽 hunk）与整段替换共存：插入落在替换前的正确位置", () => {
    const base = ["H", "x", "T"];
    const local = ["H", "新插入", "x", "T"]; // 在 x 前插入
    const incoming = ["H", "y", "T"]; // x → y
    const r = merge3(base, local, incoming, LABELS);
    expect(r.conflicts).toHaveLength(0);
    expect(r.lines).toEqual(["H", "新插入", "y", "T"]);
  });

  it("两侧同改（同区间同内容）只落入一次，不算冲突", () => {
    const base = ["H", "old", "T"];
    const r = merge3(base, ["H", "same", "T"], ["H", "same", "T"], LABELS);
    expect(r.conflicts).toHaveLength(0);
    expect(r.lines).toEqual(["H", "same", "T"]);
  });

  it("同域不同改：生成显式冲突块，两侧内容并存于标记内", () => {
    const base = ["H", "old", "T"];
    const r = merge3(base, ["H", "local", "T"], ["H", "incoming", "T"], LABELS);
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toMatchObject({ baseStart: 1, baseEnd: 2 });
    expect(r.lines).toEqual(["H", "<<<<<<< 本地修改（基于 v1）", "local", "=======", "incoming", ">>>>>>> twig 模板 v2", "T"]);
  });

  it("一方删除、一方修改同一区域同样构成冲突（删除侧为空视图）", () => {
    const base = ["H", "old", "T"];
    const r = merge3(base, ["H", "T"], ["H", "modified", "T"], LABELS);
    expect(r.conflicts).toHaveLength(1);
    expect(r.lines).toEqual(["H", "<<<<<<< 本地修改（基于 v1）", "=======", "modified", ">>>>>>> twig 模板 v2", "T"]);
  });

  it("相互衔接的相邻变更并为一个冲突域，不静默拆分取舍", () => {
    const base = ["H", "a", "b", "c", "T"];
    const local = ["H", "本地a", "本地b", "c", "T"]; // 改 [1,3)
    const incoming = ["H", "a", "模板b", "模板c", "T"]; // 改 [2,4)
    const r = merge3(base, local, incoming, LABELS);
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toMatchObject({ baseStart: 1, baseEnd: 4 });
    const text = r.lines.join("\n");
    expect(text).toContain("本地a");
    expect(text).toContain("模板c");
  });

  it("末尾追加与尾部换行保持原样（split/join 往返一致）", () => {
    const base = "H\na\n".split("\n");
    const local = "H\na\n本地尾行\n".split("\n");
    const incoming = "H\n模板首行\na\n".split("\n");
    const r = merge3(base, local, incoming, LABELS);
    expect(r.conflicts).toHaveLength(0);
    expect(r.lines.join("\n")).toBe("H\n模板首行\na\n本地尾行\n");
  });
});

it("CRLF 只影响输出格式；同点相同插入去重，不同插入并存", () => {
  const base = ["A", "B", ""];
  const local = ["A\r", "X\r", "B\r", "\r", ""];
  const merged = merge3(base, local, ["A", "X", "B2", ""], LABELS);
  expect(merged.conflicts).toHaveLength(0);
  expect(merge3(base, ["A\r", "X\r", "B\r", ""], ["A", "X", "B", ""], LABELS).lines.join("\n"))
    .toBe("A\r\nX\r\nB\r\n");
  expect(merge3(base, ["A", "X", "B", ""], ["A", "Y", "B", ""], LABELS).lines)
    .toEqual(["A", "X", "Y", "B", ""]);
});
