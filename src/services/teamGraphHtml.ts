import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

type Report = ReturnType<typeof import("./teamGraph.js").codeGraph>;

export function renderGraphHtml(report: Report): string {
  const template = readFileSync(new URL("../../templates/graph/report.html", import.meta.url), "utf8");
  const script = readFileSync(new URL("../../templates/graph/view.js", import.meta.url), "utf8").replace(/\r\n?/g, "\n");
  const hash = createHash("sha256").update(script).digest("base64");
  // Only export display facts. Keep scan inputs, cache metadata and future fields out of the page.
  const { roots, nodes, edges, truncated, stats } = report;
  const data = JSON.stringify({
    roots, truncated, files: stats.files, unresolved: stats.unresolved, skipped: stats.skipped,
    reused: report.index?.reused,
    nodes: nodes.map(({ id, name, kind, repo, source, line }) => ({ id, name, kind, repo, source, line })),
    edges: edges.map(({ from, to, kind, evidence, line }) => ({ from, to, kind, evidence, line })),
  }).replace(/[<>&\u2028\u2029]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  // Insert the JSON last. A file name can contain replacement patterns such as $&.
  return template.replace("{{hash}}", hash).replace("{{script}}", () => script).replace("{{data}}", () => data);
}
