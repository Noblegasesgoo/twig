import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { codeGraph } from "../src/services/teamGraph.js";
import { renderGraphHtml } from "../src/services/teamGraphHtml.js";

function example(query?: string) {
  const dir = mkdtempSync(join(tmpdir(), "twig-graph-html-"));
  try {
    writeFileSync(join(dir, "order.ts"), "export function pay(){\n  check();\n  check();\n}\nfunction check(){return 'private-body'}");
    const report = codeGraph({ repos: ["store=" + dir], query });
    expect(renderGraphHtml(report)).not.toContain(dir);
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function data(html: string) {
  return JSON.parse(html.match(/<script id="data" type="application\/json">(.*?)<\/script>/s)![1]);
}

it("embeds only local display facts, including multiple call sites, and pins the script hash", () => {
  const report = example("pay");
  const html = renderGraphHtml(report);
  expect(data(html)).toMatchObject({ nodes: report.nodes, roots: report.roots, edges: report.edges });
  expect(report.edges.map(edge => edge.line)).toEqual([2, 3]);
  expect(html).not.toMatch(/private-body|https?:\/\/|<script[^>]*src=|innerHTML|\bfetch\(/);
  const script = html.match(/<script>(.*?)<\/script>/s)![1];
  const hash = createHash("sha256").update(script).digest("base64");
  expect(html).toContain("default-src 'none'; script-src 'sha256-" + hash + "'");
  expect(html).toContain('<svg id="graph"');
});

it("keeps hostile names inert and ignores fields outside the export contract", () => {
  const report = example();
  const name = "</ScRiPt><script>alert(1)</script> & $& $' {{script}}\u2028\u2029";
  Object.assign(report.nodes[0], { name, body: "hidden-source" });
  Object.assign(report, { truncated: true, index: { reused: 2, cache: "/private/cache" } });
  const html = renderGraphHtml(report);
  expect(html).not.toMatch(/alert\(1\)<|hidden-source|\/private\/cache|[\u2028\u2029]/);
  expect(html.match(/<\/script>/gi)).toHaveLength(2);
  expect(data(html).nodes[0].name).toBe(name);
  expect(data(html)).toMatchObject({ truncated: true, reused: 2 });
});

it("provides a useful empty state when there are no matches", () => {
  const html = renderGraphHtml(example("unknownSymbol"));
  expect(data(html)).toMatchObject({ nodes: [], edges: [], roots: [] });
  expect(html).toContain("没有匹配的节点");
});
