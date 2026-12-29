import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { BriefItem } from "../domain/brief.js";
import { assertFeatureKey, SPEC_UPGRADE_FEATURE_KEY } from "../domain/types.js";
import { schemaVersion } from "../storage/db.js";
import type { Repositories } from "../storage/repositories.js";
import { pendingConflicts } from "./merge3.js";
import { ArchiveService, parseIndexLine } from "./archiveService.js";
import { BranchService } from "./branchService.js";
import { briefTerm, packBrief } from "./brief.js";
import { briefGraph } from "./briefGraph.js";
import { readLocal } from "./collaboration.js";
import { checkedPath, configuredPath, readText } from "./dataPaths.js";
import { parseDecisions } from "./decisionService.js";
import { ProjectResolver } from "./projectResolver.js";
import { safeScanText } from "./teamScan.js";

const path = z.string().min(1).max(4096).refine(s => !!s.trim() && !/[\x00-\x1f]/.test(s));
const invalidText = /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Cs}]/u;
const term = briefTerm.transform(s => s.trim());
const input = z.strictObject({
  root: path.optional(), feature_key: z.string().min(1).max(128), query: term.optional(),
  budget: z.int().min(1024).max(32768).optional(), repos: z.array(path).min(1).max(16).optional(),
  symbol: term.optional(), indexed: z.boolean().optional(), full: z.boolean().optional(),
}).refine(o => o.repos || (o.symbol === undefined && o.indexed === undefined && o.full === undefined));

function safe(line: string) {
  // Avoid retrying the scanner's dotted-credential pattern at every position
  // in a long base64-like run. No such run is needed for a prose brief.
  return !invalidText.test(line) && !/[\w+-]{128}/.test(line) && safeScanText(line)
    && !/(?:^|[^\w.])\/(?:private|tmp|var|root|etc|opt|mnt|Volumes|usr)\/|-----BEGIN [A-Z0-9 ]{0,40}KEY-----/i.test(line);
}

// Keep physical line numbers for citations. A Markdown example cannot create
// a task, a session or a pending check. Drop entire PEM blocks, not just markers.
function* visibleLines(lines: string[]) {
  let fence = "", privateKey = false, comment = false;
  for (const [i, raw] of lines.entries()) {
    let line = raw;
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(line)) privateKey = true;
    if (privateKey) {
      if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/i.test(line)) privateKey = false;
      continue;
    }
    if (!fence && (comment || line.includes("<!--"))) {
      let visible = "", start = 0;
      while (start < line.length) {
        const next = line.indexOf(comment ? "-->" : "<!--", start);
        if (!comment) visible += line.slice(start, next < 0 ? undefined : next);
        if (next < 0) break;
        start = next + (comment ? 3 : 4);
        comment = !comment;
      }
      line = visible;
    }
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
    } else if (marker) fence = marker;
    else if (line.trim()) yield { line, index: i };
  }
}

// Elevate project-specific edits above long paragraphs from the stock workflow.
// Preserve original order among selected lines and explicitly flag omissions.
function excerpt(text: string, query: string, kind: string, template?: Set<string>) {
  const raw = text.split(/\r?\n/);
  const lines = Array.from(visibleLines(raw), ({ line }) => line.trim());
  const recent = kind === "progress" || kind === "contract" || kind === "session";
  const picks = lines.map((line, index) => ({
    line, index, score: (query && line.toLowerCase().includes(query) ? 16 : 0)
      + (template && !template.has(line) ? 8 : 0)
      + (recent && index >= lines.length - 4 ? 4 : 0)
      + (/执行底线|当前状态|当前任务|下一步|阻塞|允许改动|质量命令/.test(line) ? 3 : 0)
      + (/禁止|必须|允许|风险|验收|不得|\b(?:must|never)\b/i.test(line) ? 2 : 0)
      + (/^#/.test(line) ? 0 : 1),
  })).filter(({ line }) => safe(line) && !/^[-\d. ]*<[^>]+>$/.test(line))
    .sort((a, b) => b.score - a.score || (recent ? b.index - a.index : a.index - b.index))
    .slice(0, 6).sort((a, b) => a.index - b.index);
  return { text: picks.map(p => p.line).join("\n"), excerpt: picks.length < raw.filter(s => s.trim()).length };
}

function collect(repos: Repositories, { root, feature_key: key, query }: z.infer<typeof input>) {
  const version = repos.version;
  if (version < 6 || version > schemaVersion) throw new Error("数据库版本不兼容，请运行 twig doctor");
  const project = new ProjectResolver(repos).lookup(root);
  const spec = configuredPath(project.specFile, "specFile");
  const dir = configuredPath(project.archiveRoot, "archiveRoot");
  const archive = new ArchiveService(project);
  const folder = `${dir}/features/${key}`;
  const items: BriefItem[] = [];
  let truncated = false, incompleteRules = false;
  const needle = query?.toLowerCase() ?? "";
  function warn(source: string, text: string, required = false) {
    if (required) incompleteRules = true;
    items.push({ kind: "warning", key: "请核对", source, text, required });
  }
  function read(source: string, required = false, optional = false) {
    try {
      const file = checkedPath(join(archive.baseDir, source));
      if (existsSync(file)) {
        const text = readText(file, 1024 * 1024);
        if (text.trim()) return text;
      } else if (optional) return "";
    } catch {
      truncated = true;
      warn(source, "档案过大、路径不安全或无法读取", required);
      return "";
    }
    warn(source, "档案缺失或为空", required);
    return "";
  }
  function add(kind: string, key: string, source: string, body: string, required = false, template?: Set<string>) {
    if (!body) return;
    const short = excerpt(body, needle, kind, template);
    if (short.excerpt) {
      truncated = true;
      if (required) incompleteRules = true;
    }
    if (short.text) items.push({ kind, key, source, text: short.text,
      ...(required && { required }), ...(short.excerpt && { excerpt: true }) });
    else warn(source, "无可安全摘录的内容", required);
  }

  const feature = repos.getFeature(project.id, key);
  let onDisk = false, unavailable = "功能档案缺失，请核对功能标识和契约";
  try { onDisk = archive.listFeatureKeysOnDisk().includes(key); }
  catch { unavailable = "功能目录路径不安全或无法读取"; }
  const index = `${dir}/开发索引.md`;
  let row: ReturnType<typeof parseIndexLine>;
  let indexLine = 0;
  if (!feature) {
    for (const { line, index: i } of visibleLines(read(index, false, true).split(/\r?\n/))) {
      const candidate = parseIndexLine(line);
      if (candidate?.key === key) { row = candidate; indexLine = i + 1; break; }
    }
  }
  if (!feature && !onDisk && !row) throw new Error("功能尚未登记或建档，请核对功能标识");
  const title = feature?.title || row?.title || key;
  const blocked = new BranchService(repos, project).blockedBy(key, feature?.dependsOn ?? []);
  const status = blocked.length ? "排队中" : feature?.status || row?.status || (onDisk ? "待澄清" : "未建档");
  // These fields are independent. Free-form titles cannot displace state or
  // turn the rest of the header into a fenced code block.
  const details = [title];
  if (feature?.branch) details.push("分支 " + feature.branch);
  if (blocked.length) details.push("阻塞 " + blocked.join("、"));
  const fields = details.filter(safe);
  const state = safe(status) ? status : "状态待核对";
  const partial = fields.length !== details.length || state !== status;
  truncated ||= partial;
  items.push({ kind: "feature", key, source: feature ? "sqlite:features" : row ? index + ":" + indexLine : folder,
    text: [state, ...fields].join("\n"), ...(partial && { excerpt: true }) });

  // A read must not refresh the registration or migrate managed archives.
  const config = [".twig.json", ".devguard.json"].find(name => existsSync(join(project.rootPath, name)));
  if (config) {
    try {
      const data = JSON.parse(readText(join(project.rootPath, config), 1024 * 1024));
      const fields = ["archiveLocation", "archiveRoot", "specFile", "name"] as const;
      if (!data || typeof data !== "object" || Array.isArray(data) ||
          fields.some(k => Object.hasOwn(data, k) && data[k] !== project[k])) {
        warn(config, "项目配置与登记不一致，按登记位置读取，请核对规范", true);
      }
    } catch { warn(config, "无法校验项目配置，按登记位置读取，请核对规范", true); }
  }
  const snapshot = repos.latestSpec(project.id);
  const template = snapshot?.template ? new Set(snapshot.template.split(/\r?\n/).map(s => s.trim())) : undefined;
  const rules = read(spec, true);
  if (pendingConflicts(rules.replace(/^\uFEFF/, ""))) {
    truncated = true;
    warn(spec, "开发规范存在未裁决冲突，已跳过摘录，请先核对原文", true);
  } else add("spec", "开发规范", spec, rules, true, template);
  const convention = `${dir}/项目约定.md`;
  add("convention", "项目约定", convention, read(convention, true, true), true);
  // Match directory spelling exactly even on a case-insensitive volume.
  if (!onDisk) warn(folder, unavailable, true);
  else {
    const contract = `${folder}/功能契约.md`, progress = `${folder}/当前进度.md`;
    add("contract", "功能契约", contract, read(contract, true), true);
    add("progress", "当前进度", progress, read(progress));
    const checklist = `${folder}/验收清单.md`;
    for (const { line, index: i } of visibleLines(read(checklist).split(/\r?\n/))) {
      const match = line.match(/^\s*[-*+]\s+\[ \]\s*(.+)$/);
      if (match) add("checklist", "待验收", `${checklist}:${i + 1}`, match[1]);
    }
  }

  const record = `${folder}/决策记录.md`;
  let written: ReturnType<typeof parseDecisions> = [];
  if (onDisk) {
    try { written = parseDecisions(read(record)); }
    catch { warn(record, "决策编号异常，仅展示数据库历史"); }
  }
  const seen = new Set(written.map(d => d.seq));
  for (const d of written.reverse()) add("decision", `D-${d.seq}`, `${record}:${d.line}`, d.title + "\n" + d.body);
  for (const d of repos.listDecisions(project.id, key).reverse()) {
    if (!seen.has(d.seq)) add("decision", `D-${d.seq}`, "sqlite:decisions", d.title + "\n" + d.body);
  }

  const handoff = version >= 7 ? repos.latestHandoff(project.id, key) : undefined;
  let handoffSeq: number | undefined;
  if (handoff) {
    try {
      const { progress, blockers, next } = z.object({ progress: z.string(), blockers: z.string().optional(),
        next: z.string() }).parse(JSON.parse(handoff.note));
      add("handoff", `S-${handoff.seq}`, "sqlite:feature_handoffs",
        [`进展：${progress}`, blockers && `阻塞：${blockers}`, `下一步：${next}`].filter(Boolean).join("\n"));
      handoffSeq = handoff.seq;
    } catch { warn("sqlite:feature_handoffs", "交接记录损坏，请核对会话档案"); }
  }
  const latest = repos.latestSession(project.id, key);
  const sessions = `${folder}/会话记录.md`;
  const log = onDisk ? read(sessions, false, true).split(/\r?\n/) : [];
  let last: { seq: number; index: number } | undefined;
  const visible = Array.from(visibleLines(log));
  for (const { line, index } of visible) {
    const heading = line.match(/^ {0,3}#{2,3}\s+S-(\d+)(?:[：:\s]|$)/i);
    if (!heading) continue;
    const seq = Number(heading[1]);
    if (Number.isSafeInteger(seq) && seq > 0) last = { seq, index };
  }
  if (last && last.seq >= (latest?.seq ?? 0) && last.seq !== handoffSeq) {
    const { seq, index } = last;
    add("session", `S-${seq}`, `${sessions}:${index + 1}`,
      visible.filter(l => l.index >= index).map(l => l.line).join("\n"));
  } else if (latest && latest.seq !== handoffSeq) {
    add("session", `S-${latest.seq}`, "sqlite:sessions", latest.title + "\n" + latest.content);
  }
  return { project: project.name, title: safe(title) ? title : "", items, truncated, incompleteRules };
}

export function localBrief(raw: unknown, active?: Repositories) {
  const parsed = input.safeParse(raw);
  if (!parsed.success || parsed.data.feature_key === SPEC_UPGRADE_FEATURE_KEY) {
    throw new Error("请核对功能标识、查询、字节预算（1024–32768）和本地仓库参数");
  }
  const { feature_key: task, query, budget, repos, symbol, indexed, full } = parsed.data;
  assertFeatureKey(task);
  const { project, title, items, truncated, incompleteRules } = readLocal(db => collect(db, parsed.data), active);
  const graph = repos && briefGraph({ repos, symbol, indexed, full }, [query ?? "", task, title]);
  if (graph) items.push(...graph.items);
  return packBrief({ project, task, query, budget, items, truncated: truncated || !!graph?.truncated, incompleteRules });
}
