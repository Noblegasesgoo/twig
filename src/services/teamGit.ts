import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { devNull } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import type { GitPosition, GitSummary } from "../domain/teamGit.js";
import type { TeamTask } from "../domain/types.js";
import { comparablePath } from "./teamScopes.js";
import { credential, type CallTeam } from "./teamGitClient.js";

const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// 白名单环境，避免转交成员令牌、GIT_DIR、Git trace、全局凭据及外部命令。
// 只处理已提交对象的树和引用，不打开工作区、不请求缺失对象。
function git(repo: string, args: string[], allowMissing = false) {
  const result = spawnSync("git", ["--no-pager", "--no-optional-locks", "--no-replace-objects",
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + devNull, ...args], {
    cwd: repo, stdio: ["ignore", "pipe", "ignore"], timeout: 10000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter),
      SystemRoot: process.env.SystemRoot, LC_ALL: "C",
      GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull,
      GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  if (allowMissing && result.status === 1) return "";
  if (result.status !== 0) throw new Error("无法只读检查本地 Git，请检查仓库、提交、历史完整性与变更规模");
  return result.stdout.toString("utf8").replace(/\n$/, "");
}

function requireRoot(repo: string) {
  const root = git(repo, ["rev-parse", "--show-toplevel"]);
  if (!root || realpathSync(root) !== realpathSync(repo)) throw new Error("请指定 Git 仓库根目录，不能使用子目录");
}

function provider(repo: string): GitSummary["provider"] {
  // 仅让 Git 返回匹配的配置项名称，避免读取带凭据的远端地址。
  for (const [name, host] of [["github", "github[.]com"], ["codeup", "codeup[.]aliyun[.]com"]] as const) {
    const pattern = "^(git@" + host + ":|(https://|ssh://git@)" + host + "(:[0-9]+)?/)";
    if (git(repo, ["config", "--local", "--no-includes", "--name-only", "--get-regexp",
      "^remote[.]origin[.]url$", pattern], true)) return name;
  }
  return "git";
}

export function gitPosition(repo: string): GitPosition {
  requireRoot(repo);
  const branch = git(repo, ["symbolic-ref", "-q", "HEAD"], true);
  if (!branch.startsWith("refs/heads/")) throw new Error("自动关联需位于本地分支");
  // 解析刚才读取的分支，避免切换期间把另一个分支的 HEAD 记到旧分支。
  const commit = git(repo, ["rev-parse", "--verify", branch + "^{commit}"]);
  if (branch !== git(repo, ["symbolic-ref", "-q", "HEAD"], true)) throw new Error("分支已切换，停止自动关联");
  if (!hash.test(commit)) throw new Error("无效的 HEAD");
  return { branchHash: createHash("sha256").update(branch).digest("hex"), commit };
}

export function pendingCommits(repo: string, start: GitPosition, end: GitPosition) {
  if (start.branchHash !== end.branchHash || !hash.test(start.commit) || !hash.test(end.commit)) {
    throw new Error("分支已切换或本地位置无效，停止自动关联");
  }
  if (start.commit === end.commit) return [];
  // 只有上次位置在当前第一父链，才能明确区分合并提交与被合并的历史。
  const chain = git(repo, ["rev-list", "--first-parent", "-101", end.commit, "--"]).split("\n");
  const idx = chain.indexOf(start.commit);
  if (idx < 0) throw new Error("历史改写、缺失或超过 100 个新提交，请手工核对");
  return chain.slice(0, idx).reverse();
}

export function gitSummary(repo: string, ref = "HEAD", repository?: string, scope?: string[]): GitSummary {
  if (ref !== "HEAD" && !hash.test(ref)) throw new Error("仅接受 HEAD 或完整小写提交哈希");
  if (repository !== undefined && !/^[a-z0-9_-]{1,64}$/.test(repository)) throw new Error("无效的仓库别名");
  requireRoot(repo);
  const [commit, parent] = git(repo, ["rev-list", "--parents", "-1", ref, "--"]).split(" ");
  if (!hash.test(commit) || (ref !== "HEAD" && commit !== ref) || (parent && !hash.test(parent))) {
    throw new Error("提交无效");
  }
  if (!parent && git(repo, ["rev-parse", "--is-shallow-repository"]) === "true") {
    throw new Error("浅克隆缺少父提交，无法准确统计");
  }
  const allowed = scope?.map(comparablePath);
  if (allowed?.length && (!repository || !allowed.some(path => path.startsWith(comparablePath(repository) + "/")))) {
    throw new Error("请指定任务范围内的 --repo-id");
  }
  const fields = git(repo, ["diff-tree", "--no-commit-id", "-r", "-z", "--name-status", "--no-renames",
    "--no-ext-diff", "--no-textconv", ...(parent ? [parent] : ["--root"]), commit, "--"]).split("\0");
  const summary: GitSummary = { provider: provider(repo), ...(repository && { repository }), commit,
    added: 0, modified: 0, deleted: 0 };
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (allowed?.length) {
      const path = comparablePath(repository + "/" + fields[i + 1]);
      if (path.includes("\ufffd") || !allowed.some(item => path === item || path.startsWith(item + "/"))) {
        throw new Error("提交包含任务范围外的文件，请核对 --repo-id 与任务范围");
      }
    }
    if (fields[i] === "A") summary.added++;
    else if (fields[i] === "D") summary.deleted++;
    else summary.modified++;
  }
  return summary;
}

export async function linkCommit(call: CallTeam, task: TeamTask, summary: GitSummary) {
  const line = "[twig/git] " + JSON.stringify(summary);
  if (task.progress?.split("\n").includes(line)) return task;
  const progress = task.progress ? task.progress + "\n" + line : line;
  if (progress.length > 4096) throw new Error("任务进度将超过 4096 字，请先整理进度");
  const result = await call<TeamTask>("team_task_write", { key: task.key, action: "progress",
    expectedRevision: task.revision, lease: credential("TWIG_TEAM_LEASE"), progress });
  if (result?.project !== task.project || result.key !== task.key || result.revision !== task.revision + 1 ||
    typeof result.progress !== "string" || !result.progress.split("\n").includes(line)) {
    throw new Error("团队任务回执与提交摘要不符，请核对进度后重试");
  }
  return result;
}
