import { createHash } from "node:crypto";

interface Experience {
  category: string;
  title: string;
  content: string;
  source: string;
  knowledge?: { key: string; revision: number };
}

function normalize(text: string) {
  const value = text.trim().replace(/\r\n?/g, "\n");
  // 保留缩进、字面量和路径中的空白，只合并普通单行文本的空格。
  return /[\n'"`/\\]/.test(value) ? value : value.replace(/[ \t]+/g, " ");
}

function identity(x: Experience) {
  return { category: x.category, title: normalize(x.title), content: normalize(x.content), source: x.source.trim() };
}

export function experienceFingerprint(x: Experience): string {
  // 保留既有存储键的两层摘要。知识换版只影响时效，不改变经验身份。
  const content = createHash("sha256").update(JSON.stringify(identity(x))).digest("hex");
  return createHash("sha256").update(JSON.stringify([content, x.knowledge?.key ?? null])).digest("hex");
}

// 中文用相邻双字，英文用单词。只用于提示，不参与去重。
function terms(text: string) {
  const result = new Set<string>();
  for (const word of text.toLowerCase().match(/\p{Script=Han}+|[\p{Script=Latin}\d_]+/gu) ?? []) {
    if (!/^\p{Script=Han}/u.test(word)) result.add(word);
    else {
      const chars = Array.from(word);
      if (chars.length === 1) result.add(word);
      for (let i = 1; i < chars.length; i++) result.add(chars[i - 1] + chars[i]);
    }
  }
  return result;
}

function similarity(a: string, b: string) {
  if (a === b) return a ? 1 : 0;
  const left = terms(a), right = terms(b);
  let common = 0;
  for (const term of left) if (right.has(term)) common++;
  return common < 2 ? 0 : 2 * common / (left.size + right.size);
}

const opposites = [
  [/禁止|严禁|不得|不要|不允许|不应该?|不建议|不推荐|不能|请勿|避免|\b(?:must not|should not|do not|don't|never|avoid)\b/i,
    /^(?:必须|允许|应该?|建议|推荐|可以|请|\b(?:must|should|always|please)\b)?/i],
  [/禁用|关闭|停用|\bdisable\b/i, /^(?:启用|开启|打开|\benable\b)/i],
];

function phrase(text: string) {
  return text.trim().replace(/[。.!！]$/, "").replace(/^[A-Z](?=[a-z]+\s)/, c => c.toLowerCase());
}

// 正反措辞之外的上下文和对象须一致。允许 “Use X” 对 “Do not use X”。
function opposes(a: string, b: string) {
  for (const [negative, positive] of opposites) {
    const match = negative.exec(a);
    if (!match || !b.startsWith(a.slice(0, match.index))) continue;
    const other = b.slice(match.index);
    const cue = positive.exec(other);
    if (!cue) continue;
    const target = phrase(a.slice(match.index + match[0].length));
    if (!target && !(match.index && cue[0])) continue;
    if (target === phrase(other.slice(cue[0].length))) return true;
  }
  return false;
}

export function experienceRelation(a: Experience, b: Experience): "duplicate" | "similar" | "conflict" | undefined {
  if (a.category !== b.category) return;
  const left = identity(a), right = identity(b);
  if (left.title === right.title && left.content === right.content && left.source === right.source &&
    a.knowledge?.key === b.knowledge?.key) return "duplicate";
  const relatedTitle = similarity(left.title, right.title) >= 0.6;
  if (relatedTitle && (opposes(left.content, right.content) || opposes(right.content, left.content))) return "conflict";
  const body = similarity(left.content, right.content);
  if (body >= 0.85 && (opposes(left.title, right.title) || opposes(right.title, left.title))) return "conflict";
  if (body >= 0.85 || (relatedTitle && body >= 0.5)) return "similar";
}

export function experienceScore(input: {
  reviewed: boolean;
  verified: boolean;
  current: boolean;
  corroborations: number;
}): { score: number; breakdown: string[] } {
  const { reviewed, verified, current, corroborations } = input;
  const members = Number.isSafeInteger(corroborations) && corroborations > 0 ? corroborations : 0;
  const parts: [string, number][] = [
    [reviewed ? "已审核" : "未审核", reviewed ? 35 : 0],
    [verified ? "绑定的团队任务已通过门禁" : "无绑定任务的门禁通过记录", verified ? 30 : 0],
    [current ? "未过期且绑定版本有效" : "已过期或绑定版本有变", current ? 25 : 0],
    [`${members} 位其他成员独立支持（最多计 2 位）`, Math.min(members, 2) * 5],
  ];
  return {
    score: parts.reduce((total, [, points]) => total + points, 0),
    breakdown: parts.map(([reason, points]) => `${reason} +${points}`),
  };
}
