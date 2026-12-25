import type { Command } from "commander";
import type { ScanOptions } from "./domain/teamScan.js";

export function registerTeamScan(team: Command): void {
  team.command("graph <repos...>")
    .description("本机查找调用链、文件依赖与上游影响，传入 alias=目录")
    .option("--query <text>", "按符号名、接口或相对路径查询")
    .option("--full", "提高大仓扫描上限，消耗更多时间与内存")
    .option("--incremental", "在本机持久化索引，按文件内容复用解析结果")
    .option("--indexed", "只读复用本机索引，缺失或过期时在内存中解析")
    .option("--clear-index", "仅清除这组仓库的本机图谱索引，可加 --json")
    .option("--repo <alias>", "仅从指定仓库开始查询，保留跨仓路径")
    .option("--kind <kind>", "仅从 file、symbol 或 endpoint 开始查询")
    .option("--cross-repo", "仅从直接跨仓关系的两端开始查询")
    .option("--focus <id>", "精确查询上次返回的节点 id")
    .option("--direction <direction>", "upstream 反查影响、downstream 查依赖、both 双向（默认）")
    .option("--depth <n>", "查询深度 1–8，默认 4", Number)
    .option("--limit <n>", "返回节点数 1–200，默认 60", Number)
    .option("--json", "输出节点、关系、匹配路径和统计")
    .option("--mermaid", "输出本地 Mermaid 流程图文本")
    .option("--html", "输出独立交互图谱 HTML，重定向到本机私有文件")
    .action(async (repos: string[], { json, mermaid, html, clearIndex, incremental, crossRepo, ...opts }) => {
      if (json && mermaid) throw new Error("--json 与 --mermaid 只能选一种");
      if (html && (json || mermaid)) throw new Error("--html、--json 和 --mermaid 只能选一种");
      if (clearIndex) {
        if (html || mermaid || incremental || crossRepo || Object.keys(opts).length) {
          throw new Error("--clear-index 仅可搭配仓库列表和 --json");
        }
        const { clearGraphCache } = await import("./services/teamGraphCache.js");
        const cleared = clearGraphCache(repos);
        return console.log(json ? JSON.stringify({ cleared }) : cleared ? "已清除此组仓库的图谱索引" : "此组仓库没有图谱索引");
      }
      const { codeGraph } = await import("./services/teamGraph.js");
      const report = codeGraph({ repos, cross_repo: crossRepo, ...opts }, incremental);
      if (html) {
        const { renderGraphHtml } = await import("./services/teamGraphHtml.js");
        return console.log(renderGraphHtml(report));
      }
      if (json) return console.log(JSON.stringify(report, null, 2));
      if (mermaid) return console.log(renderGraph(report));
      const { stats, roots, paths, nodes, edges } = report;
      console.log("本机静态分析 · 未上传 · 共享前请核对来源与权限");
      console.log(`索引 ${stats.files} 份文件、${stats.nodes} 个节点、${stats.edges} 条边 · ${stats.unresolved} 个关系未解析 · ${stats.skipped} 份解析跳过`);
      if (report.index) {
        const { parsed, reused, stored, mode } = report.index;
        const status = mode === "read-only" ? "只读" : stored ? "已保存" : "未保存";
        console.log(`本机索引 · ${status} · 解析 ${parsed} 份 · 复用 ${reused} 份`);
      }
      for (const r of report.repositories) console.log(`${r.repo} · 读取 ${r.files} 份 · 排除或跳过 ${r.skipped} 项${r.truncated ? " · 扫描截断" : ""}`);
      if (stats.indexTruncated) console.log("索引截断，建议缩小仓库范围");
      if (report.truncated) console.log("结果已截断，检查扫描范围、查询深度与节点上限");
      if (!report.matched) return console.log("没有匹配项，静态结果不能排除其他调用。");
      console.log(`匹配 ${report.matched} 项，展示 ${nodes.length} 个节点`);
      for (const node of nodes) console.log(`${roots.includes(node.id) ? "*" : " "} [${node.kind}] ${node.id}`);
      for (const path of paths) console.log(path.direction === "upstream"
        ? "上游影响 · " + path.ids.join(" ← ") : "下游依赖 · " + path.ids.join(" → "));
      for (const e of edges) console.log(`[${e.kind}/${e.evidence}] ${e.from} → ${e.to} · 第 ${e.line} 行`);
    });

  team.command("scan <repos...>")
    .description("本机只读扫描多个 alias=目录，预览待审核知识（不上传）")
    .option("--kind <kinds>", "逗号分隔类型 stack,rule,archive,api,table,impact")
    .option("--repo <alias>", "只显示指定仓库的条目")
    .option("--query <text>", "按关键字筛选标题、摘要和路径")
    .option("--full", "按批次遍历大仓库，不保留索引")
    .option("--incremental", "自动分片，使用本机私有索引复用未变化文件的提取结果")
    .option("--resume", "用相同仓库和筛选参数恢复中断扫描，重新核对文件内容")
    .option("--max-batches <n>", "新增解析达到指定批数后暂停，仅用于增量或续扫", Number)
    .option("--json", "输出完整 JSON 预览")
    .action(async (repos: string[], opts: ScanOptions & { json?: boolean }) => {
      const { scanTeam } = await import("./services/teamScan.js");
      const report = scanTeam(repos, opts);
      if (opts.json) return console.log(JSON.stringify(report, null, 2));
      console.log("本机预览 · 未上传 · 共享前请逐条复核内容与来源");
      if (report.scan) {
        const { complete, batches, parsed, reused } = report.scan;
        console.log(`${complete ? "扫描结束" : "已暂停"} · ${batches} 批 · 新解析 ${parsed} 份 · 复用 ${reused} 份`);
        if (!complete) return console.log("未输出部分预览。用原仓库和筛选参数加 --resume 继续。");
      }
      for (const r of report.repositories) {
        const reasons = [];
        if (r.limits?.bytes) reasons.push(`读取额度不足 ${r.limits.bytes} 个文件`);
        if (r.limits?.knowledge) reasons.push(`技术索引不足 ${r.limits.knowledge} 个文件`);
        if (r.limits?.depth) reasons.push(`目录过深 ${r.limits.depth} 处`);
        if (r.limits?.entries) reasons.push("遍历条目达上限");
        const warning = r.truncated ? " · 已截断 · " + reasons.join("，") : "";
        console.log(`${r.repo} · 计入 ${r.files} 个文件 · 跳过 ${r.skipped} 项${warning}`);
      }
      for (const item of report.items) {
        console.log(`\n[${item.kind}] ${item.title} · ${item.repo}/${item.source}\n${item.summary}`);
      }
      console.log(`\n共 ${report.items.length} 条候选知识`);
    });
}

// No user-supplied Mermaid identifiers, directives, HTML or URLs.
function renderGraph(report: ReturnType<typeof import("./services/teamGraph.js").codeGraph>) {
  const ids = new Map<string, string>();
  const lines = ["flowchart LR", "  %% Local static analysis only"];
  if (report.truncated) lines.push('  partial["Partial results"]');
  if (!report.nodes.length) lines.push('  empty["No matches"]');
  report.nodes.forEach(({ id }, i) => {
    const key = "n" + i;
    ids.set(id, key);
    const label = id.replace(/[^\p{L}\p{N} _.:$#{}()~+/-]/gu, "_");
    lines.push(`  ${key}["${label}"]`);
    if (report.roots.includes(id)) lines.push(`  style ${key} stroke:#33845a,stroke-width:3px`);
  });
  for (const e of report.edges) {
    lines.push(`  ${ids.get(e.from)} -->|${e.kind} · ${e.evidence} · L${e.line}| ${ids.get(e.to)}`);
  }
  return lines.join("\n");
}
