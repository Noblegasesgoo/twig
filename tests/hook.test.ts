import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, realpathSync, statSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runCli(args: string[], home: string, env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: repoRoot,
    env: { ...process.env, TWIG_HOME: home, ...env },
    encoding: "utf8",
  });
}

function git(repo: string, args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync("git", ["-C", repo, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-hook-")));
  home = mkdtempSync(join(tmpdir(), "twig-home-"));
  writeFileSync(join(home, "twig.db"), "");
  const gitInit = git(root, ["init", "-q"]);
  expect(gitInit.status, gitInit.stderr).toBe(0);
  const init = runCli(["init", "--root", root, "--no-agents-md"], home);
  expect(init.status, init.stderr).toBe(0);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const hookPath = () => join(root, ".git", "hooks", "post-commit");
const backupPath = () => join(root, ".git", "hooks", "post-commit.twig-backup");

describe("twig hook install", () => {
  it("生成带 twig 标记的可执行 post-commit 钩子（调用 sync）", () => {
    const r = runCli(["hook", "install", "--root", root], home);
    expect(r.status, r.stderr).toBe(0);
    const p = hookPath();
    expect(existsSync(p)).toBe(true);
    const content = readFileSync(p, "utf8");
    expect(content).toContain("# >>> twig post-commit hook >>>");
    expect(content).toContain("sync --root");
    expect(content).not.toContain(root);
    expect(content).toContain("git rev-parse --show-toplevel");
    // 可执行权限（git 钩子必需）
    expect(statSync(p).mode & 0o777).toBe(0o755);
  });

  it("幂等：重复 install 不重复备份、不报错", () => {
    const first = runCli(["hook", "install", "--root", root], home);
    expect(first.status, first.stderr).toBe(0);
    const content = readFileSync(hookPath(), "utf8");
    const second = runCli(["hook", "install", "--root", root], home);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("幂等");
    expect(readFileSync(hookPath(), "utf8")).toBe(content);
    expect(existsSync(backupPath())).toBe(false);
  });

  it("已有第三方 post-commit 时先备份再覆盖，备份保留原内容", () => {
    const original = "#!/bin/sh\necho 'my own hook'\n";
    writeFileSync(hookPath(), original);
    const r = runCli(["hook", "install", "--root", root], home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("备份");
    expect(readFileSync(backupPath(), "utf8")).toBe(original);
    expect(readFileSync(hookPath(), "utf8")).toContain("twig post-commit hook");
  });

  it("非 Git 仓库报错退出非 0", () => {
    const bare = mkdtempSync(join(tmpdir(), "twig-nogit-"));
    try {
      const r = runCli(["hook", "install", "--root", bare], home);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("不是 Git 仓库");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("init --hook 一并安装钩子", () => {
    const other = mkdtempSync(join(tmpdir(), "twig-hook-init-"));
    try {
      git(other, ["init", "-q"]);
      const r = runCli(["init", "--root", other, "--no-agents-md", "--hook"], home);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("post-commit 钩子：已安装");
      expect(existsSync(join(other, ".git", "hooks", "post-commit"))).toBe(true);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("twig hook uninstall", () => {
  it("卸载删除钩子文件", () => {
    expect(runCli(["hook", "install", "--root", root], home).status).toBe(0);
    const r = runCli(["hook", "uninstall", "--root", root], home);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(hookPath())).toBe(false);
  });

  it("有备份时卸载恢复原钩子并清掉备份", () => {
    const original = "#!/bin/sh\necho 'my own hook'\n";
    writeFileSync(hookPath(), original);
    expect(runCli(["hook", "install", "--root", root], home).status).toBe(0);
    const r = runCli(["hook", "uninstall", "--root", root], home);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(hookPath(), "utf8")).toBe(original);
    expect(existsSync(backupPath())).toBe(false);
  });

  it("未安装时友好退出 0，不做改动", () => {
    const r = runCli(["hook", "uninstall", "--root", root], home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("未发现");
  });

  it("拒绝卸载非 twig 安装的钩子", () => {
    writeFileSync(hookPath(), "#!/bin/sh\necho mine\n");
    const r = runCli(["hook", "uninstall", "--root", root], home);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("拒绝卸载");
    expect(readFileSync(hookPath(), "utf8")).toContain("echo mine");
  });
});

describe("post-commit 钩子端到端", () => {
  it("commit 后自动执行 twig sync（用 mock twig 验证调用），且钩子失败不阻断提交", () => {
    expect(runCli(["hook", "install", "--root", root], home).status).toBe(0);
    const mockOut = join(home, "mock-out.txt");
    const mockTwig = join(home, "mock-twig");
    writeFileSync(mockTwig, `#!/bin/sh\nprintf '%s\\n' "$*" > "${mockOut}"\nexit 0\n`);
    chmodSync(mockTwig, 0o755);

    writeFileSync(join(root, "a.txt"), "hello");
    git(root, ["add", "a.txt"]);
    const commit = git(root, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "x"], { TWIG_BIN: mockTwig });
    expect(commit.status, commit.stderr).toBe(0);
    expect(existsSync(mockOut)).toBe(true);
    expect(readFileSync(mockOut, "utf8")).toContain(`sync --root ${root}`);
  });
});

describe("Git 实际 hooks 目录", () => {
  const commit = (dir: string, bin: string) => {
    const r = git(dir, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "test"],
      { TWIG_BIN: bin, TWIG_HOME: home });
    expect(r.status, r.stderr).toBe(0);
  };

  it("linked worktree 共用默认 hook，每次按提交工作树执行；共享第三方 hook 不接管", () => {
    const bin = join(home, "mock");
    const log = join(home, "log");
    writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$3" >> "' + log + '"\n', { mode: 0o755 });
    commit(root, bin);
    const linked = join(realpathSync(home), "linked tree");
    expect(git(root, ["worktree", "add", "-q", "--detach", linked]).status).toBe(0);
    const install = runCli(["hook", "install", "--root", linked], home);
    expect(install.status, install.stderr).toBe(0);
    expect(runCli(["hook", "install", "--root", root], home).stdout).toContain("幂等");
    commit(linked, bin);
    commit(root, bin);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([linked, root]);
    expect(runCli(["hook", "uninstall", "--root", linked], home).status).toBe(0);
    expect(runCli(["hook", "uninstall", "--root", root], home).stdout).toContain("未发现");
    writeFileSync(hookPath(), "#!/bin/sh\nexit 0\n");
    expect(runCli(["hook", "install", "--root", linked], home).status).toBe(1);
    expect(readFileSync(hookPath(), "utf8")).toBe("#!/bin/sh\nexit 0\n");
  });

  it("使用仓库内 core.hooksPath，拒绝改写外部目录", () => {
    git(root, ["config", "core.hooksPath", ".custom-hooks"]);
    expect(runCli(["hook", "install", "--root", root], home).status).toBe(0);
    const custom = join(root, ".custom-hooks", "post-commit");
    expect(existsSync(custom)).toBe(true);
    expect(existsSync(hookPath())).toBe(false);
    expect(runCli(["hook", "uninstall", "--root", root], home).status).toBe(0);
    expect(existsSync(custom)).toBe(false);
    git(root, ["config", "core.hooksPath", home]);
    writeFileSync(join(home, "post-commit"), "third-party");
    for (const action of ["install", "uninstall"]) {
      expect(runCli(["hook", action, "--root", root], home).stderr).toContain("core.hooksPath");
    }
    expect(readFileSync(join(home, "post-commit"), "utf8")).toBe("third-party");
  });

  it("保留普通仓库原钩子的执行和卸载权限", () => {
    const marker = join(home, "third-party");
    const script = '#!/bin/sh\ntouch "' + marker + '"\n';
    writeFileSync(hookPath(), script, { mode: 0o700 });
    expect(runCli(["hook", "install", "--root", root], home).status).toBe(0);
    commit(root, "/usr/bin/false");
    expect(existsSync(marker)).toBe(true);
    expect(runCli(["hook", "uninstall", "--root", root], home).status).toBe(0);
    expect(readFileSync(hookPath(), "utf8")).toBe(script);
    expect(statSync(hookPath()).mode & 0o777).toBe(0o700);
  });
});
