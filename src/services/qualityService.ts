import { exec } from "node:child_process";
import type { Project, ProjectFile, QualityCommandResult, QualityRunReport } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { ProjectResolver } from "./projectResolver.js";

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
    let file: ProjectFile | undefined;
    try {
      file = new ProjectResolver(this.repos).resolve(this.project.rootPath).file;
    } catch {
      file = undefined; // 配置缺失/损坏时降级为未配置，不阻断自检
    }
    const commands = file?.qualityCommands ?? {};
    const timeoutSeconds = file?.qualityTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    return { commands, timeoutSeconds };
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
    for (const name of names) {
      results.push(await this.runOne(name, commands[name], timeoutSeconds * 1000));
    }
    const report: QualityRunReport = {
      configured: true,
      ok: results.every((r) => r.exitCode === 0 && !r.timedOut),
      results,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
    this.repos.recordQualityRun(this.project.id, report.ok, JSON.stringify(report));
    return report;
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
      exec(
        command,
        { cwd: this.project.rootPath, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, encoding: "utf8" },
        (error, stdout, stderr) => {
          const timedOut = error?.killed === true && error?.signal === "SIGTERM";
          const base = { name, command, timedOut, durationMs: Date.now() - started };
          if (timedOut) {
            resolve({ ...base, exitCode: null, outputTail: tail(`${stdout}\n${stderr}`) });
          } else if (error) {
            // 非零退出或启动失败：exec 以 error 回调，code 为 null 表示进程未能启动
            resolve({ ...base, exitCode: typeof error.code === "number" ? error.code : null, outputTail: tail(`${stdout}\n${stderr}`) });
          } else {
            resolve({ ...base, exitCode: 0, outputTail: tail(`${stdout}\n${stderr}`) });
          }
        },
      );
    });
  }
}

/** 输出尾部摘要：取最后若干行并截断，作为失败定位证据。 */
function tail(output: string): string {
  const lines = output.replace(/\s+$/, "").split("\n").filter((l) => l.trim() !== "");
  let text = lines.slice(-OUTPUT_TAIL_LINES).join("\n").trim();
  if (text.length > OUTPUT_TAIL_MAX_CHARS) text = "…" + text.slice(-OUTPUT_TAIL_MAX_CHARS);
  return text;
}
