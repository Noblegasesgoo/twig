import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import type { Command } from "commander";
import type { CallTeam } from "./services/teamGitClient.js";
import type { TeamAutoClaimInput, TeamEditCheck, TeamTaskResult } from "./domain/types.js";
import { integer, pageSize, project, readContent, rejectSecrets, remote } from "./teamRemoteCli.js";

function sameScope(actual: unknown, expected: string[]) {
  return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((path, index) => path.normalize() === actual[index]);
}

// 先独占创建，目标已存在时不向服务器申请。失败时不能删除被替换的文件。
async function claimToFile(path: string, input: TeamAutoClaimInput, call: CallTeam) {
  const { checkedPath } = await import("./services/dataPaths.js");
  const file = checkedPath(path);
  const fd = openSync(file, "wx", 0o600);
  function verifyFile(size: number) {
    const current = lstatSync(checkedPath(file), { bigint: true });
    const opened = fstatSync(fd, { bigint: true });
    if (current.dev !== opened.dev || current.ino !== opened.ino || opened.nlink !== 1n ||
      opened.size !== BigInt(size) || (process.platform !== "win32" && (opened.mode & 0o777n) !== 0o600n))
      throw new Error("租约文件已变化或权限不符合 0600");
  }
  let saved = false;
  try {
    verifyFile(0);
    const task = await call<TeamTaskResult>("team_auto_claim", { ...input });
    const selected = input.candidates.find(item => item.key === task?.key);
    if (!selected || task.project !== input.project || task.session !== input.session ||
      task.revision !== selected.expectedRevision + 1 || !sameScope(task.scope, selected.scope) ||
      task.state !== "active" || typeof task.lease !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(task.lease) ||
      typeof task.expiresAt !== "string" || !Number.isFinite(Date.parse(task.expiresAt)))
      throw new Error("领取响应异常，请先查询本人任务，勿重复领取");
    const { lease, key, revision, expiresAt, state } = task;
    try {
      // 网络请求期间文件可能已被移动、链接或放宽权限，写入前后都要核对。
      verifyFile(0);
      writeFileSync(fd, lease + "\n");
      fsyncSync(fd);
      verifyFile(lease.length + 1);
      saved = true;
    } catch {
      throw new Error("任务已领取，但保存租约失败。请核对本人任务并等待租约到期");
    }
    return { key, revision, state, expiresAt };
  } finally {
    try {
      if (!saved) {
        const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        const opened = fstatSync(fd, { bigint: true });
        if (current?.dev === opened.dev && current.ino === opened.ino) unlinkSync(file);
      }
    } finally { closeSync(fd); }
  }
}

export function registerTeamWork(team: Command) {
  project(team.command("edit-check").description("只读核对编辑范围，允许退出 0，未获准退出 2，错误退出 1"))
    .requiredOption("--key <key>", "任务标识")
    .requiredOption("--session <id>", "当前会话，租约由 TWIG_TEAM_LEASE 注入")
    .requiredOption("--scope <paths...>", "要编辑的仓库别名/相对路径")
    .action(async opts => {
      const { credential } = await import("./services/teamGitClient.js");
      const lease = process.env.TWIG_TEAM_LEASE ? credential("TWIG_TEAM_LEASE") : undefined;
      let allowed = false;
      await remote(opts, async call => {
        const result = await call<TeamEditCheck>("team_edit_check", {
          key: opts.key, scope: opts.scope, session: opts.session, lease,
        });
        if (result?.key !== opts.key || !sameScope(result.scope, opts.scope) || typeof result.canEdit !== "boolean" ||
          (result.canEdit && (!lease || result.leaseValid !== true || result.state !== "active" ||
            result.scopeAllowed !== true || result.hasMoreConflicts !== false ||
            ![result.uncovered, result.conflicts, result.blockedBy].every(items => Array.isArray(items) && !items.length))))
          throw new Error("编辑检查响应异常");
        allowed = result.canEdit;
        return result;
      });
      if (!allowed) process.exitCode = 2;
    });

  project(team.command("auto-claim").description("从标准输入的 JSON 数组按顺序领取首个可用任务"))
    .requiredOption("--session <id>", "本次工作会话")
    .requiredOption("--lease-file <file>", "在仓库外私有目录新建租约文件，不覆盖已有文件")
    .option("--ttl-seconds <n>", "租约秒数，30 至 3600", integer)
    .requiredOption("--confirm", "明确允许按顺序领取一项")
    .action(async opts => {
      const raw = await readContent(30000);
      let candidates: unknown;
      try { candidates = JSON.parse(raw); }
      catch { throw new Error("请从标准输入提供有效的候选任务 JSON 数组"); }
      const { editInputs } = await import("./services/teamEdit.js");
      const input = editInputs.autoClaim.safeParse({
        project: opts.project, session: opts.session, optIn: true, candidates, ttlSeconds: opts.ttlSeconds,
      });
      if (!input.success) throw new Error("请核对项目、会话、租期和 1 至 20 个候选任务的版本与范围");
      // 转义的 JSON 和规范化后的路径也不能夹带环境中的凭证。
      rejectSecrets(JSON.stringify(input.data.candidates));
      await remote(opts, call => claimToFile(opts.leaseFile, input.data, call));
    });

  const group = team.command("handoff").description("向持有人申请接手任务，或处理交接请求");
  project(group.command("request <key>").description("向当前持有人申请接手该任务版本"))
    .requiredOption("--revision <n>", "当前任务版本", integer)
    .option("--reason-stdin", "从标准输入提供请求理由")
    .action(async (key, opts) => {
      const reason = opts.reasonStdin ? await readContent(1024) : undefined;
      await remote(opts, call => call("team_handoff_request", {
        action: "request", key, expectedRevision: opts.revision, reason,
      }));
    });
  project(group.command("list").description("查看本人收到的交接请求"))
    .option("--sent", "查看本人发出的请求")
    .option("--key <key>", "仅查看指定任务")
    .option("--before <id>", "上页 nextBefore")
    .option("--limit <n>", "每页 1 至 20 条", pageSize)
    .action(opts => remote(opts, call => call("team_handoff_requests", {
      box: opts.sent ? "sent" : "inbox", key: opts.key, before: opts.before, limit: opts.limit,
    })));
  for (const [action, title] of [["cancel", "撤销本人发出的请求"], ["decline", "拒绝收到的请求"]]) {
    project(group.command(action + " <id>").description(title))
      .action((id, opts) => remote(opts, call => call("team_handoff_request", { action, id })));
  }
  project(group.command("accept <id>").description("同意交接并终止当前租约，进度由标准输入提供"))
    .action(async (id, opts) => {
      const { credential } = await import("./services/teamGitClient.js");
      const lease = credential("TWIG_TEAM_LEASE");
      const progress = await readContent(4096);
      await remote(opts, call => call("team_handoff_request", { action: "accept", id, lease, progress }));
    });
}
