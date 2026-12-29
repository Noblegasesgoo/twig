import { spawn } from "node:child_process";
import type { Project, ProjectFile, QualityEvidence, QualityCommandResult, QualityRunReport } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { assess, configHash, snapshot } from "./qualityEvidence.js";
import { readProjectFile } from "./projectResolver.js";

const DEFAULT_TIMEOUT_SECONDS = 600; // 10 分钟
const OUTPUT_TAIL_LINES = 20;
const OUTPUT_TAIL_MAX_CHARS = 2000;

/**
 * 质量命令闭环：逐条执行 .twig.json 配置的 qualityCommands（shell 命令行，在仓库根执行），
 * 捕获 exit code 与输出尾部摘要留痕（规范 §1.1/§10：测试构建要有真实证据）。
 * 单条超时保护默认 10 分钟（qualityTimeoutSeconds 可配）；结果落 quality_runs 供 check 检查项与看板趋势消费。
 */
export class QualityService {
  constructor(
    private repos: Repositories,
    private project: Project,
  ) {}

  /** 读取项目质量配置（.twig.json，旧名兼容经 ProjectResolver）；未配置返回空命令表。 */
  config(): { commands: Record<string, string>; timeoutSeconds: number } {
    return qualityConfig(readProjectFile(this.project));
  }

  /** 未配置 qualityCommands 时返回 configured=false（明确「未配置」，不报错、不入库）。 */
  async run(): Promise<QualityRunReport> {
    const startedAt = new Date().toISOString();
    const { commands, timeoutSeconds } = this.config();
    const names = Object.keys(commands);
    if (names.length === 0) {
      return { configured: false, ok: true, results: [], startedAt, finishedAt: startedAt };
    }
    const results: QualityCommandResult[] = [];
    const config = configHash(commands, timeoutSeconds);
    for (const name of names) {
      const before = snapshot(this.project, config);
      const result = await this.runOne(name, commands[name], timeoutSeconds * 1000);
      const after = snapshot(this.project, config);
      result.fingerprint = before.fingerprint;
      if (before.fingerprint.source !== after.fingerprint.source || before.stamps !== after.stamps ||
          this.currentConfigHash() !== config) {
        result.fingerprint.problem = `${name} 执行期间源码或配置发生变化`;
      }
      results.push(result);
    }
    const report: QualityRunReport = {
      configured: true,
      ok: results.every((r) => r.exitCode === 0 && !r.timedOut),
      results,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
    report.evidence = this.evidence(report);
    this.repos.recordQualityRun(this.project.id, report.ok, JSON.stringify(report));
    return report;
  }

  private currentConfigHash(): string {
    try {
      const { commands, timeoutSeconds } = this.config();
      return configHash(commands, timeoutSeconds);
    } catch {
      return "";
    }
  }

  evidence(report: QualityRunReport | string): QualityEvidence {
    try {
      return assess(typeof report === "string" ? JSON.parse(report) : report,
        snapshot(this.project, this.currentConfigHash()).fingerprint);
    } catch {
      return { state: "unknown", message: "质量证据无法判定：历史摘要损坏，请重跑 twig run-quality" };
    }
  }

  /** 最近一次质量执行（check 检查项消费）；无记录返回 undefined。 */
  latestRun(): { ok: boolean; summary: string; createdAt: string } | undefined {
    const latest = this.repos.listQualityRuns(this.project.id, 1)[0];
    if (!latest) return undefined;
    return { ok: latest.ok === 1, summary: latest.summary, createdAt: latest.createdAt };
  }

  private runOne(name: string, command: string, timeoutMs: number): Promise<QualityCommandResult> {
    const started = Date.now();
    return new Promise((resolve) => {
      // detached 让 shell 自成进程组（POSIX）：超时时对整组发信号，孙进程（如 mvn 拉起的 JVM）
      // 不残留成孤儿。Windows 无进程组语义（等价方案是 taskkill /T），按仓库现状 mac 优先，
      // Windows 退化为只杀 shell 直接子进程（与原行为一致）。
      const detached = process.platform !== "win32";
      let timedOut = false;
      let killer: ReturnType<typeof setTimeout> | undefined;
      let output = "";
      const child = spawn(command, [], {
        cwd: this.project.rootPath,
        shell: true,
        detached,
        stdio: "pipe",
      });
      // 让各管道的 StringDecoder 处理跨块 UTF-8，只保留足以提取末尾摘要的窗口。
      const collect = (chunk: string) => { output = (output + chunk).slice(-64 * 1024); };
      child.stdout.setEncoding("utf8").on("data", collect);
      child.stderr.setEncoding("utf8").on("data", collect);
      let closed: { code: number | null } | undefined;
      const finish = (wasTimedOut: boolean, exitCode: number | null) => {
        clearTimeout(timer);
        if (killer) {
          if (detached && child.pid) {
            try {
              process.kill(-child.pid, 0);
              // shell 已退出但同组仍有进程。等兜底完成，避免 CLI 先退出。
              closed = { code: exitCode };
              return;
            } catch { /* 进程组已退出 */ }
          }
          clearTimeout(killer);
        }
        resolve({
          name,
          command,
          timedOut: wasTimedOut,
          durationMs: Date.now() - started,
          exitCode,
          outputTail: tail(output),
        });
      };
      child.on("error", () => finish(false, null)); // 进程未能启动（command 不可执行等）
      child.on("close", (code) => finish(timedOut, code)); // close 等 stdio 关闭后才回调
      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (detached && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          // 进程已退出，信号落空即可
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        // 宽限 5s 后兜底 SIGKILL：防忽略 TERM 的进程（如陷在 native 调用里的 JVM）残留
        killer = setTimeout(() => {
          killer = undefined;
          killGroup("SIGKILL");
          if (closed) finish(true, closed.code);
        }, 5000);
      }, timeoutMs);
    });
  }
}

/** 输出尾部摘要：取最后若干行并截断，作为失败定位证据。 */
function tail(output: string): string {
  const lines = output.trimEnd().split("\n").filter((l) => l.trim() !== "");
  let text = lines.slice(-OUTPUT_TAIL_LINES).join("\n").trim();
  if (text.length > OUTPUT_TAIL_MAX_CHARS) text = "…" + text.slice(-OUTPUT_TAIL_MAX_CHARS);
  return text;
}

export function qualityConfig(file: ProjectFile) {
  const commands = file.qualityCommands === undefined ? {} : file.qualityCommands;
  const timeoutSeconds = file.qualityTimeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : file.qualityTimeoutSeconds;
  if (!commands || typeof commands !== "object" || Array.isArray(commands) ||
      Object.entries(commands).some(([name, cmd]) => !name.trim() || typeof cmd !== "string" || !cmd.trim())) {
    throw new Error("qualityCommands 应为命令名到非空命令字符串的映射");
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 2147483647) {
    throw new Error("qualityTimeoutSeconds 应为有效的正数秒值");
  }
  return { commands, timeoutSeconds };
}
