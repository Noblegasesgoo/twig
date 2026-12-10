import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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

/** sh 双引号内嵌路径（转义 \ " $ `）。 */
function shQuote(s: string): string {
  return `"${s.replace(/([\\"`$])/g, "\\$1")}"`;
}

/** 生成 post-commit 钩子脚本：定位 twig（TWIG_BIN → PATH → 约定 clone 位置 → 桌面端内置），commit 后自动 sync。 */
export function buildHookScript(projectRoot: string): string {
  const root = shQuote(resolve(projectRoot));
  return `#!/bin/sh
${HOOK_MARKER_BEGIN}
# 由 "twig hook install" 生成、"twig hook uninstall" 卸载（带标记段，勿手改）。
# 每次 commit 后对档案做反向同步（重建漂移检测基线）；失败不影响提交本身。
TWIG="\${TWIG_BIN:-\${DEVGUARD_BIN:-}}"
if [ -z "$TWIG" ] && command -v twig >/dev/null 2>&1; then TWIG="$(command -v twig)"; fi
if [ -z "$TWIG" ] && [ -f "$HOME/projects/twig/dist/cli.js" ]; then TWIG="$HOME/projects/twig/dist/cli.js"; fi
if [ -z "$TWIG" ] && [ -x "/Applications/twig.app/Contents/Resources/twig-cli" ]; then TWIG="/Applications/twig.app/Contents/Resources/twig-cli"; fi
if [ -n "$TWIG" ]; then
  case "$TWIG" in
    *.js) node "$TWIG" sync --root ${root} >/dev/null 2>&1 ;;
    *) "$TWIG" sync --root ${root} >/dev/null 2>&1 ;;
  esac
fi
${HOOK_MARKER_END}
exit 0
`;
}

/**
 * git hook 管理：在 <gitDir>/hooks/post-commit 安装/卸载自动同步钩子。
 * install 幂等；遇到非 twig 安装的既有钩子时先备份再覆盖；uninstall 优先恢复原钩子。
 * 只操作 .git/hooks 下的文件，不触碰仓库工作区，也不写本地库（无档案写穿透）。
 */
export class HookService {
  constructor(private projectRoot: string) {}

  private gitDir(): string {
    try {
      return execFileSync("git", ["-C", this.projectRoot, "rev-parse", "--absolute-git-dir"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      throw new Error(`不是 Git 仓库（或 git 不可用）：${this.projectRoot}；post-commit 钩子需要 Git 环境`);
    }
  }

  hookPath(): string {
    return join(this.gitDir(), "hooks", "post-commit");
  }

  isInstalled(): boolean {
    const p = this.hookPath();
    return existsSync(p) && readFileSync(p, "utf8").includes(HOOK_MARKER_BEGIN);
  }

  install(): HookInstallResult {
    const hookPath = this.hookPath();
    const existing = existsSync(hookPath) ? readFileSync(hookPath, "utf8") : null;
    let backupPath: string | null = null;
    if (existing !== null && !existing.includes(HOOK_MARKER_BEGIN)) {
      // 既有的非 twig 钩子：备份后整体保留在旁，提示用户手工合并
      backupPath = join(this.gitDir(), "hooks", BACKUP_NAME);
      writeFileSync(backupPath, existing);
    }
    const content = buildHookScript(this.projectRoot);
    const installed = existing !== content;
    if (installed) writeFileSync(hookPath, content);
    chmodSync(hookPath, 0o755);
    return { hookPath, installed, backupPath };
  }

  uninstall(): HookUninstallResult {
    const hookPath = this.hookPath();
    if (!existsSync(hookPath)) return { hookPath, removed: false, restoredFrom: null };
    const content = readFileSync(hookPath, "utf8");
    if (!content.includes(HOOK_MARKER_BEGIN)) {
      throw new Error(`拒绝卸载：${hookPath} 不是 twig 安装的钩子（缺少 twig 标记段），请手工处理`);
    }
    const backup = join(this.gitDir(), "hooks", BACKUP_NAME);
    if (existsSync(backup)) {
      writeFileSync(hookPath, readFileSync(backup, "utf8"));
      rmSync(backup);
      return { hookPath, removed: true, restoredFrom: backup };
    }
    rmSync(hookPath);
    return { hookPath, removed: true, restoredFrom: null };
  }
}
