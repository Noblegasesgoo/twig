import { expect, it } from "vitest";
import { experienceFingerprint, experienceRelation, experienceScore } from "../src/services/teamExperienceRules.js";

const example = {
  category: "rule", title: "通知去重", content: "退款通知必须按订单号去重", source: "api/src/Notify.ts",
};

it("normalizes surrounding whitespace, ordinary prose spacing and CRLF consistently", () => {
  const a = { ...example, title: "  Before   merge ", content: "run tests\r\ncheck results\r\n" };
  const b = { ...example, title: "Before merge", content: "run tests\ncheck results" };
  expect(experienceFingerprint(a)).toMatch(/^[a-f0-9]{64}$/);
  expect(experienceFingerprint(a)).toBe(experienceFingerprint(b));
  expect(experienceRelation(a, b)).toBe("duplicate");
  expect(experienceRelation({ ...a, content: "run  tests" }, { ...b, content: "run tests" })).toBe("duplicate");
});

it("keeps category, field boundaries, source and code distinctions in exact identity", () => {
  const pairs = [
    [{ category: "rule" }, { category: "pitfall" }],
    [{ title: "a:b", content: "c" }, { title: "a", content: "b:c" }],
    [{ source: "src/App.ts" }, { source: "src/app.ts" }],
    [{ source: "src/a  b" }, { source: "src/a b" }],
    [{ content: "use C++" }, { content: "use C#" }],
    [{ content: "a <= B" }, { content: "a < B" }],
    [{ content: "run src/A.ts" }, { content: "run src/a.ts" }],
    [{ content: 'log("a  b")' }, { content: 'log("a b")' }],
    [{ content: "if x:\n  run()" }, { content: "if x:\nrun()" }],
  ];
  for (const [left, right] of pairs) {
    const a = { ...example, ...left }, b = { ...example, ...right };
    expect(experienceFingerprint(a)).not.toBe(experienceFingerprint(b));
    expect(experienceRelation(a, b)).not.toBe("duplicate");
  }
});

it("includes the linked knowledge key in exact identity but ignores its revision", () => {
  const linked = { ...example, knowledge: { key: "a".repeat(64), revision: 1 } };
  const updated = { ...linked, knowledge: { ...linked.knowledge, revision: 2 } };
  expect(experienceFingerprint(linked)).toBe(experienceFingerprint(updated));
  expect(experienceRelation(linked, updated)).toBe("duplicate");
  for (const other of [example, { ...example, knowledge: { key: "b".repeat(64), revision: 1 } }]) {
    expect(experienceFingerprint(linked)).not.toBe(experienceFingerprint(other));
    expect(experienceRelation(linked, other)).toBe("similar");
  }
});

it("hints at related wording without treating shared metadata alone as evidence", () => {
  expect(experienceRelation(example, { ...example, source: "api/test.ts" })).toBe("similar");
  expect(experienceRelation(example, { ...example, content: "退款通知需要按订单号去重。" })).toBe("similar");
  expect(experienceRelation({ ...example, content: "Run all tests before merge" },
    { ...example, content: "run tests before merging" })).toBe("similar");
  expect(experienceRelation(example, { ...example, category: "pitfall" })).toBeUndefined();
  expect(experienceRelation(example, { ...example, content: "使用短期租约" })).toBeUndefined();
  expect(experienceRelation({ ...example, content: "use A" }, { ...example, content: "use B" })).toBeUndefined();
});

it.each([
  ["退款通知必须按订单号去重", "退款通知不得按订单号去重。"],
  ["允许重复发送", "不允许重复发送"],
  ["启用本地缓存", "禁用本地缓存"],
  ["缓存应开启", "缓存应关闭"],
  ["Always run tests.", "Never run tests"],
  ["Use Redis", "Do not use Redis."],
  ["Requests must use TLS", "Requests must not use TLS"],
  ["Disable cache", "Enable cache"],
])("flags opposing advice in either order: %s / %s", (a, b) => {
  const left = { ...example, content: a }, right = { ...example, content: b };
  expect(experienceRelation(left, right)).toBe("conflict");
  expect(experienceRelation(right, left)).toBe("conflict");
  expect(experienceRelation({ ...example, title: a }, { ...example, title: b })).toBe("conflict");
});

it.each([
  ["生产环境启用缓存", "测试环境禁用缓存"],
  ["允许", "禁止"],
  ["必须校验订单号", "禁止校验退款号"],
  ["必须开启日志", "禁止开启日志，除非得到授权"],
  ["Do not log keys", "Never log keys"],
  ["Use src/App.ts", "Do not use src/app.ts"],
  ["Please enable logging", "Please disable tracing"],
])("does not infer opposition from a cue alone: %s / %s", (a, b) => {
  expect(experienceRelation({ ...example, content: a }, { ...example, content: b })).not.toBe("conflict");
});

it("compares long repetitive inputs including the last token", () => {
  const prefix = "任务验证 must run tests ".repeat(4000);
  const a = { ...example, content: prefix + "production" };
  const b = { ...example, content: prefix + "staging" };
  expect(experienceRelation(a, b)).toBe("similar");
});

it("explains the contribution of each signal and caps independent support", () => {
  const base = { reviewed: false, verified: false, current: false, corroborations: 0 };
  expect(experienceScore(base).score).toBe(0);
  expect(experienceScore({ ...base, reviewed: true }).score).toBe(35);
  expect(experienceScore({ ...base, verified: true }).score).toBe(30);
  expect(experienceScore({ ...base, current: true }).score).toBe(25);
  expect(experienceScore({ ...base, corroborations: 1 }).score).toBe(5);
  expect(experienceScore({ ...base, corroborations: 2 }).score).toBe(10);
  expect(experienceScore({ reviewed: true, verified: true, current: true, corroborations: 999 })).toEqual({
    score: 100,
    breakdown: ["已审核 +35", "绑定的团队任务已通过门禁 +30", "未过期且绑定版本有效 +25", "999 位其他成员独立支持（最多计 2 位） +10"],
  });
  for (const corroborations of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(experienceScore({ ...base, corroborations })).toEqual(experienceScore(base));
  }
});
