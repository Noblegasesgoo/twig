import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { assertFeatureKey, type DecisionQuery } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { archiveBase } from "./archivePaths.js";
import { checkedPath, configuredPath, readText } from "./dataPaths.js";
import { readLocal } from "./collaboration.js";
import { ProjectResolver } from "./projectResolver.js";

export function parseDecisions(text: string) {
  const lines = text.split(/\r?\n/);
  const entries: { seq: number; title: string; line: number; body: string }[] = [];
  let fence = "";
  for (const [i, line] of lines.entries()) {
    const block = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (block?.[1].startsWith(fence) && line.trim() === block[1]) fence = "";
      continue;
    }
    if (block) { fence = block[1]; continue; }
    const m = line.match(/^#{2,3}\s+D-(\d+)(?:\s*[:：]\s*|\s+|$)(.*)$/i);
    if (!m) continue;
    const seq = Number(m[1]);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`决策序号无效，第 ${i + 1} 行`);
    entries.push({ seq, title: m[2].trim(), line: i + 1, body: "" });
  }
  for (const [i, entry] of entries.entries()) {
    entry.body = lines.slice(entry.line, (entries[i + 1]?.line ?? lines.length + 1) - 1).join("\n").trim();
  }
  return entries;
}

export function maxDecision(path: string, content?: string) {
  if (content === undefined && !existsSync(path)) return 0;
  return parseDecisions(content ?? readText(path)).reduce((max, d) => Math.max(max, d.seq), 0);
}

export function traceDecisions(root: string | undefined, query: DecisionQuery, active?: Repositories) {
  const { key, id, search } = query;
  if (key !== undefined) {
    if (typeof key !== "string") throw new Error("无效功能标识");
    assertFeatureKey(key);
  }
  if (id !== undefined && (!key || typeof id !== "string" || !/^D-[1-9]\d*$/.test(id))) {
    throw new Error("请同时指定功能 key 和 D-编号");
  }
  if (search !== undefined && typeof search !== "string") throw new Error("关键词必须为文本");
  const read = (repos: Repositories) => {
    const project = new ProjectResolver(repos).lookup(root);
    const base = archiveBase(project);
    const archiveRoot = configuredPath(project.archiveRoot, "archiveRoot");
    const dir = checkedPath(join(base, archiveRoot, "features"));
    const rows = repos.projectDecisions(project.id);
    const disk = existsSync(dir) ? readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory() || d.isSymbolicLink()).map(d => d.name) : [];
    const keys = new Set([...disk, ...rows.map(r => r.feature_key)]);
    const warnings: string[] = [];
    const items = [];
    for (const feature of [...keys].sort()) {
      if (key && key !== feature) continue;
      assertFeatureKey(feature);
      const path = `${archiveRoot}/features/${feature}/决策记录.md`;
      // 大小写不敏感卷也只按目录原名关联，避免不同 key 复用原文。
      const source = checkedPath(join(base, path));
      const entries = disk.includes(feature) && existsSync(source) ? parseDecisions(readText(source)) : [];
      const seen = new Set<number>();
      for (const entry of entries) {
        if (seen.has(entry.seq)) warnings.push(`${path} 存在重复 D-${entry.seq}，请按行号核对`);
        seen.add(entry.seq);
        items.push({ feature, id: "D-" + entry.seq, ...entry, path, source: "markdown" });
      }
      for (const row of rows) {
        if (row.feature_key !== feature || seen.has(row.seq)) continue;
        warnings.push(`${path} 缺少 D-${row.seq} 原文，仅显示数据库历史`);
        items.push({ feature, id: "D-" + row.seq, seq: row.seq, title: row.title, body: row.body,
          path: null, line: null, source: "database" });
      }
    }
    const needle = search?.toLowerCase();
    return { project: project.name, warnings, items: items.filter(i => (!id || i.id === id) &&
      (!needle || [i.title, i.body, i.feature, i.id].some(s => s.toLowerCase().includes(needle)))) };
  };
  return readLocal(read, active);
}
