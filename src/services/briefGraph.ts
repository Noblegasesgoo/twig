import type { BriefItem } from "../domain/brief.js";
import { codeGraph } from "./teamGraph.js";
import { safeScanText, scanRoots } from "./teamScan.js";

// Pick one search term before scanning. A method or path in a title is usually
// more specific than a ticket number or the words in a hyphenated task key.
function graphTerm(hints: string[]) {
  let best = "", rank = 0;
  for (const hint of hints) {
    for (const [term] of hint.slice(0, 1024).matchAll(/[a-zA-Z_$][\w$]*(?:[./][\w$-]+)*|[\p{Script=Han}]+/gu)) {
      if (term.length > 256 || !safeScanText(term)) continue;
      const score = /[./]|[a-z][A-Z]/.test(term) ? 5
        : /^(?:add|fix|feat|feature|task|issue|bug|update|test|refactor|the|for|and|with|api|ui)$/i.test(term) ? 1
        : /^[A-Za-z]/.test(term) && term.length >= 3 ? 4 : term.length >= 2 ? 3 : 2;
      if (score > rank) { best = term; rank = score; }
    }
  }
  return best;
}

export function briefGraph(options: { repos: string[]; symbol?: string; indexed?: boolean; full?: boolean },
  hints: string[]): { items: BriefItem[]; truncated: boolean } {
  const { repos, symbol, indexed, full } = options;
  const query = symbol ?? graphTerm(hints);
  const items: BriefItem[] = [];
  function warn(key: string, text: string) {
    items.push({ kind: "warning", key, text, source: "code_graph" });
  }
  if (!query) {
    scanRoots(repos);
    warn("code-query", "缺少可用于代码关联的提示，请指定 symbol");
    return { items, truncated: false };
  }
  const graph = codeGraph({ repos, query, indexed, full, depth: 6, limit: 24 });
  if (!graph.matched) warn("code-match", "本地代码图谱未匹配到相关符号或路径，请核对仓库或指定 symbol");
  if (graph.truncated) warn("code-limit", "本地代码图谱扫描或关联路径已截断，请缩小范围或单独查询 code_graph");

  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const linked = new Set<string>();
  for (const { from, to, kind, evidence, line } of graph.edges) {
    const caller = byId.get(from)!;
    linked.add(from);
    linked.add(to);
    items.push({ kind: "code", key: caller.name, text: `${kind} (${evidence}) → ${to}`,
      source: `${caller.repo}/${caller.source}:${line}` });
  }
  for (const id of graph.roots) {
    if (linked.has(id)) continue;
    const node = byId.get(id)!;
    items.push({ kind: "code", key: node.name, text: `${node.kind} 匹配，未发现关联边`,
      source: `${node.repo}/${node.source}:${node.line}` });
  }
  return { items, truncated: graph.truncated };
}
