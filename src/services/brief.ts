import { z } from "zod";
import type { Brief, BriefItem } from "../domain/brief.js";

// Validate the original value before trimming, identically across CLI and both MCP transports.
export const briefTerm = z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f-\x9f\u2028\u2029]+$/)
  .refine(text => !!text.trim() && !/\p{Cs}/u.test(text));

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const weights = new Map(Object.entries({
  progress: 78, handoff: 76, code: 72, checklist: 66, featureMemory: 62,
  experience: 50, session: 48, decision: 44, memory: 40, knowledge: 36,
}));

function words(text: string) {
  const tokens = new Set<string>();
  for (const [word] of text.toLowerCase().matchAll(/[a-z0-9_]+|[\p{Script=Han}]+/gu)) {
    if (tokens.size >= 32) break;
    const chars = Array.from(word);
    if (chars.length < 2) continue;
    if (/^[a-z0-9_]/.test(word)) tokens.add(word);
    else for (let i = 1; i < chars.length && tokens.size < 32; i++) tokens.add(chars[i-1] + chars[i]);
  }
  return tokens;
}

function rank(items: BriefItem[], task: string, query: string) {
  const title = items.find(i => i.kind === "task" || i.kind === "feature")?.text.split("\n", 2).join(" ") ?? "";
  const terms = words(query + " " + task + " " + title);
  const seen = new Set<string>();
  return items.flatMap(item => {
    const id = JSON.stringify([item.kind, item.key, item.source, item.revision, item.text]);
    if (seen.has(id)) return [];
    seen.add(id);
    const text = (item.key + " " + item.text + " " + item.source).toLowerCase();
    const exact = !!query && text.includes(query);
    const hits = [...terms].filter(term => text.includes(term)).length;
    const primary = item.kind === "task" || item.kind === "feature";
    const score = primary ? 500 : item.required ? 300 : item.kind === "warning" ? 250 :
      (weights.get(item.kind) ?? 30) + (exact ? 100 : 0) + Math.min(30, hits * 6) + (item.key === task ? 20 : 0);
    const reason = primary ? (item.key !== task && item.key === "$.task" ? "任务状态，键见 task" : "任务状态")
      : item.kind === "warning" ? "需核对" : item.required ? "适用规则" : exact ? "查询匹配"
      : item.key === task ? "同一任务" : hits ? "关键词相关" : item.kind === "code" ? "代码关联" : "补充背景";
    return [{ item: { ...item, reason }, score }];
  }).sort((a, b) => b.score - a.score).map(row => row.item);
}

// Count escaped JSON, not JS code units. Slice by Unicode scalar to preserve non-BMP text.
function fit(item: BriefItem, bytes: number, query: string): BriefItem | undefined {
  if (size(item) <= bytes) return item;
  const clipped = { ...item, excerpt: true, text: "" };
  const room = bytes - size(clipped);
  if (room < 24) return;
  const hit = query && item.kind !== "task" && item.kind !== "feature" ? item.text.toLowerCase().indexOf(query) : -1;
  // Lowercasing can expand a scalar (İ → i + combining dot). Map the hit back before slicing.
  let offset = 0, folded = 0;
  if (hit > 0) for (const char of item.text) {
    folded += char.toLowerCase().length;
    if (folded > hit) break;
    offset += char.length;
  }
  // Only the window around the hit can fit. Do not expand a whole large file into an array.
  let left = Math.max(0, offset - room * 2), right = Math.min(item.text.length, offset + room * 2);
  if (/[\uDC00-\uDFFF]/.test(item.text.charAt(left))) left--;
  if (/[\uDC00-\uDFFF]/.test(item.text.charAt(right))) right++;
  const chars = Array.from(item.text.slice(left, right));
  const center = Array.from(item.text.slice(left, offset)).length;
  let lo = 0, hi = Math.min(room, chars.length);
  while (lo < hi) {
    const n = Math.ceil((lo + hi) / 2);
    const start = Math.max(0, Math.min(center - Math.floor(n / 4), chars.length - n));
    const text = chars.slice(start, start + n).join("");
    if (size(text) - 2 <= room) { lo = n; clipped.text = text; }
    else hi = n - 1;
  }
  if (clipped.text.trim()) return clipped;
}

export function packBrief(input: Pick<Brief, "project" | "task" | "items">
  & Partial<Pick<Brief, "budget" | "incompleteRules" | "truncated" | "omitted">> & { query?: string }): Brief {
  const { project, task, budget = 8192, omitted = 0 } = input;
  if (!Number.isInteger(budget) || budget < 1024 || budget > 32768) throw new Error("简报预算越界");
  const query = input.query?.trim().toLowerCase() ?? "";
  const rows = rank(input.items, task, query);
  // Reserve the widest counters and flags, then spend leftover space expanding excerpts in rank order.
  const out: Brief = { project, task, budget, used: budget, truncated: false, incompleteRules: false,
    omitted: omitted + rows.length, items: [] };
  let remaining = budget - size(out);
  if (remaining < 0) throw new Error("项目或任务标识超出简报预算");
  const selected = new Map<BriefItem, BriefItem>();
  const share = Math.floor(budget / 4);
  const priority = (i: BriefItem) => i.required || i.kind === "warning";
  const important = rows.filter(priority);
  let fullCost = important.reduce((sum, i) => sum + size(i) + 1, 0);
  let pending = important.length;
  for (const row of rows) {
    const room = remaining - (selected.size ? 1 : 0);
    if (room <= 0) break;
    // If rules and warnings fit, keep them intact. Otherwise share space before expanding any one.
    let cap = share;
    if (priority(row)) {
      cap = fullCost <= room + 1 ? room : Math.floor(room / pending);
      fullCost -= size(row) + 1;
      pending--;
    }
    let item = fit(row, Math.min(room, Math.max(cap, size({ ...row, text: "" }) + 96)), query);
    if (!item && (row.kind === "task" || row.kind === "feature")) {
      // The full key is already in the envelope. Keep the status even at the smallest budget.
      item = fit({ ...row, key: "$.task", reason: "任务状态，键见 task" }, room, query);
      if (!item) throw new Error("预算无法容纳任务状态，请增加简报预算");
    }
    if (!item) continue;
    remaining = room - size(item);
    selected.set(row, item);
  }
  for (const [row, item] of selected) {
    const expanded = row !== item && remaining ? fit(row, remaining + size(item), query) ?? item : item;
    remaining -= size(expanded) - size(item);
    out.items.push(expanded);
    out.omitted--;
  }
  out.truncated = !!input.truncated || out.omitted > 0 || out.items.some(i => i.excerpt);
  out.incompleteRules = !!input.incompleteRules || rows.some(i => i.required && !selected.has(i))
    || out.items.some(i => i.required && i.excerpt);
  while (out.used !== size(out)) out.used = size(out);
  return out;
}
