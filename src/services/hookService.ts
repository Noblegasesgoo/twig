import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** post-commit 钩子中的 twig 标记段（install 幂等 / uninstall 识别的依据）。 */
export const HOOK_MARKER_BEGIN = "# >>> twig post-commit hook >>>";
export const HOOK_MARKER_END = "# <<< twig post-commit hook <<<";
const BACKUP_NAME = "post-commit.twig-backup";

export interface HookInstallResult {
  hookPath: string;
  /** 本次是否实际写入（已存在且内容一致时为 false，幂等跳过） */
  installed: boolean;
  /** 原有非 twig 钩子被备份的位置（无原钩子时为 null） */
  backupPath: string | null;
}

export interface HookUninstallResult {
  hookPath: string;
  /** 本次是否实际移除（钩子不存在或非 twig 安装时为 false） */
  removed: boolean;
  /** 从备份恢复的原钩子路径（无备份时为 null） */
  restoredFrom: string | null;
}

/** 同一 Git 仓库的工作树共享默认 hooks，提交时才确定目标。 */
export function buildHookScript(withBackup = false, prefix = ""): string {
  const suffix = prefix ? "ROOT=\"$ROOT/\"'" + prefix.replaceAll("'", "'\\''") + "'\n" : "";
  return `#!/bin/sh
${HOOK_MARKER_BEGIN}
# 由 "twig hook install" 生成、"twig hook uninstall" 卸载（带标记段，勿手改）。
# 每次 commit 后对档案做反向同步（重建漂移检测基线）；失败不影响提交本身。
ROOT="$(git rev-parse --show-toplevel)" || exit 0
${suffix}${withBackup ? `PREVIOUS="$(dirname "$0")/${BACKUP_NAME}"
if [ -x "$PREVIOUS" ]; then "$PREVIOUS" "$@"; fi
` : ""}TWIG="\${TWIG_BIN:-\${DEVGUARD_BIN:-}}"
if [ -z "$TWIG" ] && command -v twig >/dev/null 2>&1; then TWIG="$(command -v twig)"; fi
if [ -z "$TWIG" ] && [ -f "$HOME/projects/twig/dist/cli.js" ]; then TWIG="$HOME/projects/twig/dist/cli.js"; fi
if [ -z "$TWIG" ] && [ -x "/Applications/twig.app/Contents/Resources/twig-cli" ]; then TWIG="/Applications/twig.app/Contents/Resources/twig-cli"; fi
if [ -n "$TWIG" ]; then
  case "$TWIG" in
    *.js) node "$TWIG" sync --root "$ROOT" --committed >/dev/null 2>&1 ;;
    *) "$TWIG" sync --root "$ROOT" --committed >/dev/null 2>&1 ;;
  esac
fi
${HOOK_MARKER_END}
exit 0
`;
}

function managed(content: string): boolean {
  return content.startsWith(`#!/bin/sh\n${HOOK_MARKER_BEGIN}\n`) && content.endsWith(`${HOOK_MARKER_END}\nexit 0\n`);
}

/** 不跟随钩子符号链接，也不接管外部共享 hooksPath。 */
export class HookService {
  constructor(private projectRoot: string) {}

  private git(...args: string[]): string {
    try {
      return execFileSync("git", ["-C", this.projectRoot, ...args], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    } catch {
      throw new Error(`不是 Git 仓库或 Git 无法解析 hooks 位置：${this.projectRoot}`);
    }
  }

  effectiveHookPath(): string {
    return resolve(this.projectRoot, this.git("rev-parse", "--path-format=absolute", "--git-path", "hooks"), "post-commit");
  }

  hookPath(): string {
    const root = this.git("rev-parse", "--show-toplevel");
    const common = this.git("rev-parse", "--path-format=absolute", "--git-common-dir");
    const dir = dirname(this.effectiveHookPath());
    if (dir !== join(common, "hooks") && !dir.startsWith(root + sep)) {
      throw new Error(`拒绝修改外部或共享 core.hooksPath：${dir}`);
    }
    let parent = dir;
    while (!existsSync(parent)) parent = dirname(parent);
    if (realpathSync(parent) !== parent) throw new Error(`拒绝通过符号链接修改 hooks：${dir}`);
    for (const name of ["post-commit", BACKUP_NAME]) {
      const st = lstatSync(join(dir, name), { throwIfNoEntry: false });
      if (st && (!st.isFile() || st.nlink !== 1)) throw new Error(`拒绝修改链接或非普通钩子：${name}`);
    }
    return join(dir, "post-commit");
  }

  isInstalled(): boolean {
    const p = this.hookPath();
    return existsSync(p) && managed(readFileSync(p, "utf8"));
  }

  install(): HookInstallResult {
    const hookPath = this.hookPath();
    const existing = existsSync(hookPath) ? readFileSync(hookPath, "utf8") : null;
    let backupPath: string | null = null;
    const dir = dirname(hookPath);
    const backup = join(dir, BACKUP_NAME);
    if (existing === null && existsSync(backup)) throw new Error(`存在孤立备份，请手工检查：${backup}`);
    mkdirSync(dir, { recursive: true });
    if (existing !== null && !managed(existing)) {
      const common = this.git("rev-parse", "--path-format=absolute", "--git-common-dir");
      if (dir !== join(common, "hooks") || this.git("worktree", "list", "--porcelain").split(/^worktree /m).length > 2) {
        throw new Error(`拒绝覆盖共享或自定义目录中的第三方钩子：${hookPath}，请手动集成`);
      }
      if (existsSync(backup)) throw new Error(`拒绝覆盖已有备份：${backup}`);
      renameSync(hookPath, backup);
      backupPath = backup;
    }
    const content = buildHookScript(existsSync(backup), this.git("rev-parse", "--show-prefix").replace(/\/$/, ""));
    const installed = existing !== content;
    if (installed) {
      try {
        writeFileSync(hookPath, content);
      } catch (error) {
        if (backupPath) renameSync(backupPath, hookPath);
        throw error;
      }
    }
    chmodSync(hookPath, 0o755);
    return { hookPath, installed, backupPath };
  }

  uninstall(): HookUninstallResult {
    const hookPath = this.hookPath();
    if (!existsSync(hookPath)) return { hookPath, removed: false, restoredFrom: null };
    const content = readFileSync(hookPath, "utf8");
    if (!managed(content)) {
      throw new Error(`拒绝卸载：${hookPath} 不是 twig 安装的钩子（缺少 twig 标记段），请手工处理`);
    }
    const backup = join(dirname(hookPath), BACKUP_NAME);
    if (existsSync(backup)) {
      renameSync(backup, hookPath);
      return { hookPath, removed: true, restoredFrom: backup };
    }
    rmSync(hookPath);
    return { hookPath, removed: true, restoredFrom: null };
  }
}
