import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { constants as os } from "node:os";
import { z } from "zod";
import type { TeamRunPage } from "../domain/types.js";
import { checkedPath } from "./dataPaths.js";
import { id, key } from "./teamAdmin.js";
import { runInputs } from "./teamRuns.js";
import { credential, endpoint, Offline, withClient, type CallTeam } from "./teamGitClient.js";

const step = runInputs.report.shape.step.unwrap();
const run = z.object({
  project: id, key, revision: z.int().positive(), runId: z.uuid(), step,
  state: z.enum(["running", "succeeded", "failed", "cancelled", "stale"]),
  member: id, session: key, startedAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
  exitCode: z.int().min(0).max(255).optional(),
});
const page = z.object({
  project: id, asOf: z.iso.datetime(), items: z.array(run).max(20), nextOffset: z.int().nonnegative().nullable(),
});

export async function listRuns(call: CallTeam, opts: {
  project: string; key?: string; offset?: number; limit?: number;
}): Promise<TeamRunPage> {
  const { project, key, offset, limit } = opts;
  const result = page.safeParse(await call("team_runs", { key, offset, limit }));
  if (!result.success || result.data.project !== project ||
    result.data.items.some(item => item.project !== project || (key !== undefined && item.key !== key)) ||
    (key !== undefined && result.data.items.length > 1))
    throw new Error("执行状态响应异常");
  return result.data;
}

function readLease(file?: string) {
  if (file === undefined) return credential("TWIG_TEAM_LEASE");
  if (process.env.TWIG_TEAM_LEASE) throw new Error("--lease-file 与 TWIG_TEAM_LEASE 只能指定一项");
  try {
    const fd = openSync(checkedPath(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size < 43 || info.size > 45 ||
        (process.platform !== "win32" && ((info.mode & 0o777) !== 0o600 || info.uid !== process.getuid!())))
        throw new Error();
      const bytes = Buffer.alloc(46);
      if (readSync(fd, bytes) !== info.size) throw new Error();
      const value = bytes.toString("utf8", 0, info.size).replace(/\r?\n$/, "");
      if (!/^[a-zA-Z0-9_-]{43}$/.test(value)) throw new Error();
      return value;
    } finally { closeSync(fd); }
  } catch {
    throw new Error("请核对私有租约文件内容与权限（0600）");
  }
}

function warn(message: string) {
  try { writeSync(2, "twig team run · " + message + "\n"); }
  catch { /* stderr 已关闭也不能影响本机命令 */ }
}

type Result = { action: "succeed" | "fail" | "cancel"; code: number };
function cancelled(signal: NodeJS.Signals): Result {
  return { action: "cancel", code: 128 + os.signals[signal] };
}

function execute(args: string[], register: (child: ChildProcess) => void) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^TWIG_/i.test(name)));
  return new Promise<Result>(resolve => {
    function failed(error: unknown) {
      warn("无法启动本机命令");
      resolve({ action: "fail", code: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? 127 : 126 });
    }
    try {
      const child = spawn(args[0], args.slice(1), { env, stdio: "inherit", shell: false });
      register(child);
      child.on("error", error => {
        if (child.pid === undefined) failed(error);
        else warn("无法向本机命令转发信号");
      });
      child.once("exit", (code, signal) => resolve(signal ? cancelled(signal) :
        { action: code === 0 ? "succeed" : "fail", code: code ?? 1 }));
    } catch (error) { failed(error); }
  });
}

type Options = { project: string; key: string; url?: string; step: string; leaseFile?: string };

export async function runLocal(opts: Options, args: string[]) {
  const { project, key } = opts;
  const url = endpoint(opts.url);
  const lease = readLease(opts.leaseFile);
  if (JSON.stringify([opts, args]).includes(lease)) throw new Error("禁止夹带租约");
  if (!step.safeParse(opts.step).success) throw new Error("请指定有效的 --step");
  const connect = <T>(fn: (call: CallTeam) => Promise<T>) =>
    withClient(url, project, fn, AbortSignal.timeout(15_000));

  let child: ChildProcess | undefined;
  let interrupted: NodeJS.Signals | undefined;
  function forward(signal: NodeJS.Signals) {
    interrupted ??= signal;
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch { warn("无法向本机命令转发信号"); }
    }
  }
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    const started = await connect(async call => {
      const { items } = await listRuns(call, { project, key });
      if (interrupted) return cancelled(interrupted).code;
      const expectedRevision = items[0]?.revision ?? 0;
      const response = run.safeParse(await call("team_run_report", {
        action: "start", key, lease, expectedRevision, step: opts.step,
      }));
      if (!response.success || response.data.project !== project || response.data.key !== key ||
        response.data.state !== "running" || response.data.step !== opts.step ||
        response.data.revision !== expectedRevision + 1 || response.data.runId === items[0]?.runId ||
        response.data.exitCode !== undefined)
        throw new Error("启动响应异常，未执行本机命令，请核对执行状态");
      return response.data;
    });
    if (typeof started === "number") return started;
    const { runId, member, session, revision, startedAt } = started;
    async function report(action: "heartbeat" | Result["action"], exitCode?: number) {
      const { data: ack } = run.safeParse(await connect(call => call("team_run_report", {
        key, lease, runId, action, ...(exitCode !== undefined && { exitCode }),
      })));
      const state = { heartbeat: "running", succeed: "succeeded", fail: "failed", cancel: "cancelled" } as const;
      if (ack?.project !== project || ack.key !== key || ack.runId !== runId || ack.member !== member ||
        ack.session !== session || ack.state !== state[action] || ack.exitCode !== exitCode ||
        ack.step !== opts.step || ack.startedAt !== startedAt || ack.revision < revision + (action === "heartbeat" ? 0 : 1))
        throw new Error("执行上报响应异常");
    }

    // 一次最多一个在途心跳。先停止定时器并等它完成，再发送终态。
    let pending: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (pending) return;
      pending = report("heartbeat").catch(error => {
        if (error instanceof Offline) warn("心跳未确认，下轮重试。本机命令继续执行");
        else {
          clearInterval(timer);
          warn("心跳已停止，请核对授权、租约及执行状态。本机命令继续执行");
        }
      }).finally(() => { pending = undefined; });
    }, 30_000);
    const result = interrupted ? cancelled(interrupted) : await execute(args, proc => { child = proc; });
    clearInterval(timer);
    await pending;
    try {
      await report(result.action, result.action !== "cancel" && result.code >= 0 && result.code <= 255
        ? result.code : undefined);
    } catch { warn("结束上报未确认，请用 twig team runs 核对。保留本机命令退出码"); }
    return result.code;
  } finally {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
  }
}
