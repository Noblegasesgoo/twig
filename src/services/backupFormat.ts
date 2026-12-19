import { createHash } from "node:crypto";
import { z } from "zod";
import { assertFeatureKey, type ProjectRecords } from "../domain/types.js";
import { schemaVersion } from "../storage/db.js";
import { packageVersion } from "../version.js";
import { maxBytes, pathKey, relativeName } from "./dataPaths.js";

const text = z.string().refine(s => !s.includes("\0"));
const key = z.string().regex(/^[\p{L}\p{N}_-]+$/u);
const seq = z.int().positive();
const ok = z.union([z.literal(0), z.literal(1)]);
const obj = z.strictObject;
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const evidence = obj({ state: z.enum(["current", "stale", "unknown"]), message: text });
const note = obj({ progress: text, blockers: text, next: text, session: text.optional() });
const facts = obj({
  spec: obj({ version: text.nullable(), path: text, digest: hex.nullable() }),
  feature: obj({ key, status: text, branch: text, mainSession: text, dependsOn: key.array(), blockedBy: key.array(),
    onDisk: z.boolean(), lock: obj({ sessionId: text, acquiredAt: text, stale: z.boolean() }).nullable() }),
  git: obj({ branch: text.nullable(), head: text.nullable(), problem: text.optional(),
    dirty: obj({ path: text, staged: text.nullable(), unstaged: text.nullable(), untracked: z.boolean(),
      deleted: z.boolean(), fingerprint: hex }).array() }),
  checklist: obj({ text, checked: z.boolean(), line: seq }).array().nullable(),
  decisions: obj({ seq, title: text, line: seq }).array().nullable(),
  quality: obj({ configured: z.boolean().nullable(), ok: z.boolean().nullable(),
    createdAt: text.nullable(), evidence: evidence.nullable() }),
});
const quality = obj({
  configured: z.boolean(), ok: z.boolean(), startedAt: text, finishedAt: text, evidence: evidence.optional(),
  // 原始日志可能包含 NUL 分隔符，portableHistory 会在编码前清空日志。
  results: obj({ name: text, command: text, outputTail: z.string(), exitCode: z.int().nullable(), timedOut: z.boolean(),
    durationMs: z.int(), fingerprint: obj({ config: hex, source: hex.optional(), problem: text.optional() }).optional() }).array(),
});
const report = obj({ project: text, checkedAt: text, ok: z.boolean(), errors: z.int(), warnings: z.int(),
  evidence: evidence.optional(), issues: obj({ level: z.enum(["error", "warn"]), check: text, message: text }).array() });

const records = obj({
  features: obj({ key, title: text, status: text, main_session: text, updated_at: text, task_type: text,
    branch: text, depends_on: text }).array(),
  sessions: obj({ feature_key: key, seq, title: text, content: text, started_at: text, ended_at: text.nullable() }).array(),
  decisions: obj({ feature_key: key, seq, title: text, body: text, created_at: text }).array(),
  spec_versions: obj({ version: text, content: text, created_at: text, template_content: text.nullable() }).array(),
  file_sync: obj({ path: text, hash: z.string().regex(/^[0-9a-f]{40}$/), updated_at: text }).array(),
  archive_copies: obj({ path: text, hash: hex }).array(),
  handoff_runs: obj({ ok, report: text, created_at: text }).array(),
  quality_runs: obj({ ok, summary: text, created_at: text }).array(),
  handoffs: obj({ feature_key: key, seq, note: text, facts: text }).array(),
}) satisfies z.ZodType<ProjectRecords>;

const manifest = obj({
  format: z.literal("twig-project/1"), version: z.literal(packageVersion()), schema: z.literal(schemaVersion),
  project: obj({ name: z.string().min(1).max(200).refine(s => !!s.trim()).regex(/^[^\x00-\x1f]+$/), createdAt: text,
    archiveRoot: text, specFile: text, archiveLocation: z.enum(["twig", "project"]) }),
  files: obj({ path: text, content: text }).array().max(20000), records,
});
export type Manifest = z.infer<typeof manifest>;

export function checksum(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function checkLayout({ archiveRoot, specFile }: Manifest["project"]) {
  relativeName(archiveRoot);
  relativeName(specFile);
  if (!specFile.endsWith(".md") || pathKey(archiveRoot) === pathKey(specFile) ||
      pathKey(archiveRoot).startsWith(pathKey(specFile) + "/")) throw new Error("规范路径冲突或非 Markdown");
}

// 仅迁移可复核的历史结果。命令及输出可能含令牌，旧指纹不能证明新机器执行过命令。
export function portableHistory(records: ProjectRecords, specPath: string) {
  for (const row of records.features) key.array().parse(JSON.parse(row.depends_on));
  for (const row of records.handoff_runs) report.parse(JSON.parse(row.report));
  for (const row of records.quality_runs) {
    const value = quality.parse(JSON.parse(row.summary));
    for (const result of value.results) {
      result.command = "";
      result.outputTail = "";
      if (result.fingerprint) result.fingerprint.problem = "仅为备份历史";
    }
    value.evidence = { state: "unknown", message: "备份历史，请在目标项目重新验证" };
    row.summary = JSON.stringify(quality.parse(value));
  }
  for (const row of records.handoffs) {
    note.parse(JSON.parse(row.note));
    const value = facts.parse(JSON.parse(row.facts));
    if (value.feature.key !== row.feature_key) throw new Error("交接关联功能不匹配");
    value.spec.path = specPath;
    value.git.problem = "跨目录恢复，Git 基线不可直接比较，请重新交接";
    row.facts = JSON.stringify(facts.parse(value));
  }
}

export function validate(input: unknown) {
  const data = manifest.parse(input);
  const { project, files, records } = data;
  checkLayout(project);
  const checkName = (path: string) => {
    relativeName(path);
    if (!path.endsWith(".md") || (path !== project.specFile && !path.startsWith(project.archiveRoot + "/"))) {
      throw new Error(`超出备份范围：${path}`);
    }
    const prefix = project.archiveRoot + "/features/";
    // features/README.md 等直属文件不是功能目录。
    if (path.startsWith(prefix)) {
      const [feature, child] = path.slice(prefix.length).split("/", 2);
      if (child) assertFeatureKey(feature);
    }
  };
  const paths = new Set<string>();
  for (const { path } of files) {
    checkName(path);
    const name = pathKey(path);
    if (paths.has(name)) throw new Error(`重复路径：${path}`);
    paths.add(name);
  }
  for (const path of paths) {
    const parts = path.split("/");
    while (parts.pop()) if (paths.has(parts.join("/"))) throw new Error(`文件目录冲突：${path}`);
  }
  for (const row of [...records.archive_copies, ...records.file_sync]) relativeName(row.path);
  portableHistory(records, project.specFile);
  return data;
}

export function encode(data: Manifest) {
  const raw = JSON.stringify({ manifest: data, sha256: checksum(data) }) + "\n";
  if (Buffer.byteLength(raw) > maxBytes) throw new Error("备份超过 64 MiB");
  return raw;
}

export function decode(raw: string) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("备份 JSON 损坏"); }
  // 固定编码同时拒绝重复 JSON 键、尾随内容和非标准序列化。
  if (JSON.stringify(parsed) + "\n" !== raw || !parsed?.manifest || Object.keys(parsed).length !== 2 ||
      parsed.sha256 !== checksum(parsed.manifest)) throw new Error("备份格式或 SHA-256 校验失败");
  if (parsed.manifest.format !== "twig-project/1" || parsed.manifest.version !== packageVersion() ||
      parsed.manifest.schema !== schemaVersion) throw new Error("备份格式、twig 或库版本不兼容");
  const result = validate(parsed.manifest);
  if (encode(result) !== raw) throw new Error("备份内容不符合可移植格式");
  return result;
}
