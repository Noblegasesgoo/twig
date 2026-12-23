// Run after npm run build. Only validated metric fields may reach stdout.
import { createInterface } from "node:readline";
import { watchMetricsSchema } from "../dist/services/teamWatchMetrics.js";

function distribution(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const at = fraction => values[Math.ceil(values.length * fraction) - 1];
  return { p50: at(0.5), p95: at(0.95) };
}

function summarize(rows) {
  const totals = {};
  for (const key of ["toolCalls", "toolFailures", "toolMs", "emptyPages", "changePages",
    "changesEmitted", "cursorSaves", "cursorSaveMs", "retries"]) {
    const sum = rows.reduce((total, row) => total + row[key], 0);
    if (sum > Number.MAX_SAFE_INTEGER) throw new Error();
    totals[key] = Number(sum.toFixed(3));
  }
  return {
    status: rows[0].status, hasChanges: rows[0].changesEmitted > 0, sessions: rows.length, totals,
    elapsedMs: distribution(rows.map(row => row.elapsedMs)),
    firstChangeMs: distribution(rows.map(row => row.firstChangeMs).filter(ms => ms !== null)),
  };
}

async function main(args) {
  const extract = args.length === 1 && args[0] === "--extract";
  if (args.length && !extract) throw new Error();
  const reports = [];
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let value;
    try { value = JSON.parse(line); }
    catch {
      if (extract) continue;
      throw new Error();
    }
    if (extract && value?.type !== "watch-metrics") continue;
    if (reports.length >= 10_000) throw new Error();
    reports.push(watchMetricsSchema.parse(value));
  }
  if (!reports.length) throw new Error();
  if (extract) {
    for (const report of reports) console.log(JSON.stringify(report));
  } else {
    const groups = Map.groupBy(reports, row => row.status + ":" + (row.changesEmitted > 0));
    console.log(JSON.stringify({ sessions: reports.length, groups: Array.from(groups.values(), summarize) }));
  }
}

try { await main(process.argv.slice(2)); }
catch {
  // 解析错误可能包含令牌、路径或原始响应，不能直接转发。
  console.error("Usage: node scripts/watch-summary.mjs [--extract] < input (1–10000 valid watch-metrics records)");
  process.exitCode = 1;
}
