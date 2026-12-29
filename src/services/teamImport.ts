import { resolve } from "node:path";
import type { TeamArchive, TeamFeatureContext, TeamRecord } from "../domain/types.js";
import { digest, id, nonblank } from "./teamAdmin.js";
import { archiveInputs } from "./teamArchive.js";
import { credential, endpoint, withClient, type CallTeam } from "./teamGitClient.js";
import { checkPrivateText } from "./teamMessages.js";
import { readImportSource } from "./teamImportSource.js";

type Source = ReturnType<typeof readImportSource>;
type Options = { root: string; url?: string; project: string; key?: string; spec?: boolean; apply?: string };

function checked(source: Source, project: string, url: string) {
  const { kind, key } = source;
  const docs = kind === "spec" ? { workflow: source.content } : source.documents;
  const secrets = [process.env.TWIG_TEAM_TOKEN, process.env.TWIG_TEAM_LEASE, process.env.TWIG_TEAM_MASTER_KEY]
    .map(value => value?.trim()).filter((s): s is string => !!s);
  function inspect(label: string, ...values: string[]) {
    try { checkPrivateText(secrets, ...values); }
    catch { throw new Error(label + " 疑似含凭据或不安全文本，请在本机人工核对，未发送"); }
  }
  inspect("项目、目标或功能标识", project, url, key);
  if (kind === "archive") inspect("功能标题", source.title);
  const files = Object.entries(docs).map(([document, text]) => {
    inspect(document, text);
    return { document, bytes: Buffer.byteLength(text) };
  });
  // The import limits count UTF-16 code units. Zod may count Unicode code points instead.
  if (source.kind === "spec") {
    if (source.content.length > 16384 || !nonblank(16384).safeParse(source.content).success) {
      throw new Error("规范正文无效或超过 16384 个 UTF-16 代码单元");
    }
  } else {
    const { title, status, documents } = source;
    const args = { project, key, title, status, documents, expectedRevision: 0 };
    if (Object.values(documents).some(text => text.length > 32768) || !archiveInputs.write.safeParse(args).success) {
      throw new Error("请核对功能键、标题、状态和单份档案的 32768 个 UTF-16 代码单元上限");
    }
    // Reserve room for the MCP envelope, request ID and optional task lease.
    if (Buffer.byteLength(JSON.stringify(args)) > 127 * 1024) {
      throw new Error("六份档案合并后的请求过大，请核对内容，不会截断或分批写入");
    }
  }
  return files;
}

function verifyReceipt(ok: boolean) {
  if (!ok) throw new Error("无法核实团队写入结果，请先查阅团队档案或待审草案，勿直接重试");
}

// Read hints do not confer write access. The server still checks permissions, lease
// and expectedRevision in the write transaction. Never resend after an uncertain result.
async function send<T>(call: CallTeam, name: string, args: Record<string, unknown>) {
  try { return await call<T>(name, args); }
  catch {
    throw new Error("迁入未确认，请先检查团队档案或待审草案、权限、版本和租约，勿直接重试");
  }
}

async function createFromSource(call: CallTeam, project: string, source: Source, ctx: TeamFeatureContext) {
  const { key } = source;
  if (ctx?.project !== project || ctx.key !== key || !id.safeParse(ctx.member).success ||
      ctx.permissions?.member !== ctx.member || ctx.permissions.project !== project ||
      ctx.role !== "editor" || ctx.permissions.role !== ctx.role ||
      !Array.isArray(ctx.permissions.effective) || !ctx.permissions.effective.includes("records")) {
    throw new Error("请核对目标团队项目及成员的档案写入权限");
  }

  if (source.kind === "spec") {
    if (ctx.spec !== null) throw new Error("团队已有 workflow 规范或无法确认其缺失，拒绝覆盖");
    const args = { key, content: source.content, expectedRevision: 0 };
    if (ctx.policy?.requireReview === true) {
      const draft = await send<{key: string; revision: number}>(call, "team_propose", args);
      verifyReceipt(draft?.revision === 1 && typeof draft.key === "string" &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(draft.key));
      return { action: "proposed", proposalKey: draft.key, revision: draft.revision };
    }
    if (ctx.policy?.requireReview !== false) throw new Error("无法确认团队规范审核策略");
    const row = await send<TeamRecord>(call, "team_publish", { ...args, kind: "spec" });
    verifyReceipt(row?.project === project && row.key === key && row.revision === 1 &&
      row.kind === "spec" && row.author === ctx.member && row.content === source.content);
    return { action: "published", revision: 1 };
  }

  if (ctx.archive !== null || ctx.write?.expectedRevision !== 0) {
    throw new Error("团队已有同键档案或无法确认其缺失，拒绝覆盖");
  }
  let lease: string | undefined;
  if (ctx.task !== null) {
    if (ctx.write.mode !== "lease_required" || ctx.task?.key !== key || ctx.task.project !== project || ctx.task.owner !== ctx.member ||
        ctx.task.state !== "active" || !ctx.permissions.effective.includes("tasks")) {
      throw new Error("同键任务需要本人持有有效租约并有任务权限");
    }
    lease = credential("TWIG_TEAM_LEASE");
  } else if (ctx.write.mode !== "create") {
    throw new Error("团队当前不允许新建档案");
  }
  const { title, status, documents } = source;
  const row = await send<TeamArchive>(call, "team_archive_write", {
    key, title, status, documents, expectedRevision: 0, ...(lease && { lease }),
  });
  verifyReceipt(row?.project === project && row.key === key && row.revision === 1 &&
    row.author === ctx.member && row.title === title && row.status === status &&
    Object.entries(documents).every(([field, text]) => row.documents?.[field as keyof TeamArchive["documents"]] === text));
  return { action: "created", revision: 1 };
}

export async function importToTeam(opts: Options) {
  if (!id.safeParse(opts.project).success || (opts.key !== undefined) === !!opts.spec) {
    throw new Error("请指定有效的团队项目，并且只选 --key 或 --spec 之一");
  }
  const url = endpoint(opts.url);
  const { project } = opts;
  const read = () => readImportSource(opts.root, opts.spec ? { spec: true } : { key: opts.key! });
  const fingerprint = (data: Source) => digest(JSON.stringify(["twig-team-import-v1", resolve(opts.root), url, project, data]));
  const source = read();
  const files = checked(source, project, url);
  const planHash = fingerprint(source);
  const summary = { project, url, kind: source.kind, key: source.key };
  if (opts.apply === undefined) {
    return { ...summary, action: "preview", planHash, files, expectedRevision: 0,
      ...(source.kind === "archive" ? { status: source.status } : {}),
      notice: source.kind === "archive"
        ? "离线预览。确认全部六份原文（含会话记录）可共享后再用 --apply 新建，已有档案不会覆盖。"
        : "离线预览。确认规范可共享后再用 --apply，按团队策略直接发布或送审。已有规范不会覆盖。" };
  }
  if (opts.apply !== planHash) throw new Error("确认摘要不匹配，请使用相同的来源、内容与目标重新预览");
  const result = await withClient(url, project, async call => {
    const ctx = await call<TeamFeatureContext>("team_feature_context", { key: source.key });
    // The server round trip can outlast a local edit. Send only the approved snapshot.
    if (fingerprint(read()) !== planHash) throw new Error("团队预检期间本机资料发生变化，请重新预览");
    return createFromSource(call, project, source, ctx);
  });
  return { ...summary, ...result };
}
