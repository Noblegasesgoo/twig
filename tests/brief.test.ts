import { expect, it } from "vitest";
import { packBrief } from "../src/services/brief.js";

const task = { kind: "task", key: "refund", text: "退货核对", source: "task" };
const rule = { kind: "spec", key: "currency", required: true, text: "人民币", source: "spec", revision: 2 };
const base = { project: "shop", task: task.key };

it("紧凑 JSON 的实际长度包含引号、反斜杠、控制字符、四字节字符与计数器", () => {
  const text = '中𠮷🚀"\\\n\b\t\u0001'.repeat(600);
  const items = [task, rule, ...Array.from({length: 12}, (_, i) => ({ kind: "memory", key: String(i), source: "docs", text }))];
  for (const budget of [1024, 1111, 2048, 8192, 9999, 10000, 32768]) {
    const result = packBrief({ ...base, budget, items });
    expect(result.used).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(result.used).toBeLessThanOrEqual(budget);
    expect(result.items.every(i => !/[\uD800-\uDFFF]/u.test(i.text))).toBe(true);
    expect(result).toMatchObject({ truncated: true, incompleteRules: false, omitted: items.length - result.items.length });
    expect(result.items.slice(0, 2)).toMatchObject([task, rule]);
  }
});

it("长正文优先保留命中段落，重复候选去重，重打包保留截断和遗漏计数", () => {
  const hit = { kind: "memory", key: "one", text: "无".repeat(3000) + "拆单退款", source: "docs" };
  const other = { ...hit, key: "two", text: "发货" };
  const result = packBrief({ ...base, budget: 1024, query: "拆单", items: [other, hit, hit, task, rule] });
  expect(result.items[2]).toMatchObject({ key: "one", text: expect.stringContaining("拆单退款"), excerpt: true });
  expect(result.items.length + result.omitted).toBe(4);
  expect(packBrief({ ...result, query: "拆单", omitted: 3 })).toMatchObject({ omitted: 3, truncated: true });
});

it("规则缺失、预截断、预算裁切与源分页分别提示", () => {
  const items = [task, rule];
  expect(packBrief({ ...base, items })).toMatchObject({ incompleteRules: false, truncated: false, omitted: 0 });
  expect(packBrief({ ...base, items, truncated: true })).toMatchObject({ truncated: true, incompleteRules: false });
  expect(packBrief({ ...base, items, incompleteRules: true }).incompleteRules).toBe(true);
  for (const change of [{ text: "长".repeat(500) }, { source: "长".repeat(500) }, { excerpt: true }]) {
    const brief = packBrief({ ...base, budget: 1024, items: [task, { ...rule, ...change }] });
    expect(brief).toMatchObject({ truncated: true, incompleteRules: true });
  }
});

it("长规范不得挤掉其他规则和图谱缺失提示", () => {
  const warning = { kind: "warning", key: "none", source: "code_graph", text: "未匹配" };
  const result = packBrief({ ...base, budget: 1024,
    items: [task, { ...rule, text: "大".repeat(3000) }, { ...rule, key: "other" }, warning] });
  expect(result.items.map(i => i.key)).toEqual(["refund", "currency", "other", "none"]);
  expect(result.incompleteRules).toBe(true);
  expect(result.used).toBeLessThanOrEqual(result.budget);
});

it("小写转换改变字符串长度时，节选仍包含命中位置", () => {
  const text = "İ".repeat(600) + "特殊退款" + "后".repeat(2000);
  const result = packBrief({ ...base, budget: 1024, query: "特殊退款",
    items: [task, { kind: "memory", key: "old", text, source: "book" }] });
  expect(result.items[1].text).toContain("特殊退款");
});

it("预算无法重复完整任务键时保留状态与顶层原键，客户端二次组装也不丢失", () => {
  const key = "退".repeat(128);
  const result = packBrief({ project: "x".repeat(64), task: key, budget: 1024,
    items: [{ ...task, key, source: "team_task_check", revision: 1, text: "todo 退款处理" }, rule] });
  for (const brief of [result, packBrief(result)]) {
    expect(brief.task).toBe(key);
    expect(brief.items[0]).toMatchObject({ kind: "task", key: "$.task", revision: 1, text: "todo 退款处理" });
    expect(brief.items[0].reason).toContain("task");
    expect(brief.used).toBeLessThanOrEqual(1024);
    expect(brief.used).toBe(Buffer.byteLength(JSON.stringify(brief)));
  }
});
