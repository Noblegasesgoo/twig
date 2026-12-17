import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runCli(args: string[], home: string, env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: repoRoot,
    env: { ...process.env, TWIG_HOME: home, ...env },
    encoding: "utf8",
  });
}

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "twig-cli-"));
  home = mkdtempSync(join(tmpdir(), "twig-home-"));
  // 预置空 db 文件：openDb 只在目标 db 不存在时把 ~/.devguard 旧库整体拷入，
  // 不预置会让每个用例都把本机真实项目登记进临时 home（status/--all 等全局枚举被污染）
  writeFileSync(join(home, "twig.db"), "");
  const init = runCli(["init", "--root", root, "--no-agents-md"], home);
  expect(init.status, init.stderr).toBe(0);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("CLI 版本号", () => {
  it("--version 输出与 package.json 版本一致（不再硬编码 0.1.0）", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    expect(pkg.version).not.toBe("0.1.0"); // 防护：若包版本回退到旧硬编码值，本用例会先在此失败
    const r = runCli(["--version"], home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(pkg.version);
  });
});

describe("CLI lock 动作校验", () => {
  it("合法动作 acquire/release 正常执行", () => {
    const acquire = runCli(["lock", "acquire", "--key", "k1", "--session", "S-1", "--root", root], home);
    expect(acquire.status, acquire.stderr).toBe(0);
    expect(acquire.stdout).toContain('"acquired":true');
    const release = runCli(["lock", "release", "--key", "k1", "--session", "S-1", "--root", root], home);
    expect(release.status, release.stderr).toBe(0);
    expect(release.stdout).toContain('"released":true');
  });

  it("非法 action 报错退出非 0，且 --force 不会强制释放他人锁", () => {
    const acquire = runCli(["lock", "acquire", "--key", "k2", "--session", "S-1", "--root", root], home);
    expect(acquire.status, acquire.stderr).toBe(0);

    const bogus = runCli(["lock", "releaes", "--key", "k2", "--session", "S-2", "--force", "--root", root], home);
    expect(bogus.status).toBe(1);
    expect(bogus.stderr).toMatch(/acquire.*release/);

    const db = new Database(join(home, "twig.db"), { readonly: true });
    const lock = db.prepare("SELECT session_id FROM session_locks WHERE feature_key = 'k2'").get() as
      | { session_id: string }
      | undefined;
    db.close();
    expect(lock?.session_id).toBe("S-1"); // 锁仍由原持有者持有，未被 force 摘掉

    const other = runCli(["lock", "acquire", "--key", "k2", "--session", "S-3", "--root", root], home);
    expect(other.status).toBe(1); // 侧证锁未被释放
  });
});

describe("CLI upgrade-spec（规范升级助手）", () => {
  it("模板未变时输出「已是最新」且 exit 0，零写入", () => {
    const r = runCli(["upgrade-spec", "--root", root], home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("已是最新");
    expect(r.stdout).toContain("1.0.1-twig");
  });

  it("--all 批量：汇总报告各项目结果", () => {
    const root2 = mkdtempSync(join(tmpdir(), "twig-cli-2-"));
    const init2 = runCli(["init", "--root", root2, "--no-agents-md"], home);
    expect(init2.status, init2.stderr).toBe(0);
    const r = runCli(["upgrade-spec", "--all"], home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("汇总");
    expect(r.stdout).toContain("0 升级 / 2 已最新 / 0 跳过（目录不存在） / 0 失败");
    rmSync(root2, { recursive: true, force: true });
  });
});

describe("CLI 僵尸锁提示", () => {
  it("check 对超 24h 的锁仅给 WARN，exit 0；status 输出 ⚠ 标注", () => {
    const acquire = runCli(["lock", "acquire", "--key", "zombie", "--session", "S-失联-01", "--root", root], home);
    expect(acquire.status, acquire.stderr).toBe(0);
    // 回拨 acquired_at 制造 25h 前获取的锁
    const db = new Database(join(home, "twig.db"));
    const past = new Date(Date.now() - 25 * 3600 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${past.getFullYear()}-${pad(past.getMonth() + 1)}-${pad(past.getDate())} ${pad(past.getHours())}:${pad(past.getMinutes())}:${pad(past.getSeconds())}`;
    db.prepare("UPDATE session_locks SET acquired_at = ? WHERE feature_key = 'zombie'").run(stamp);
    db.close();

    const check = runCli(["check", "--root", root], home);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain("[WARN] [stale-lock]");
    expect(check.stdout).toContain("S-失联-01");
    expect(check.stdout).toContain("lock release --force");

    // status 只列已登记功能：先补登记（不影响锁），再验证 ⚠ 标注
    const reg = runCli(["update-status", "--key", "zombie", "--status", "开发中", "--root", root], home);
    expect(reg.status, reg.stderr).toBe(0);
    const status = runCli(["status"], home);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toContain("⚠锁疑似僵尸");
    expect(status.stdout).toContain("zombie");
  });

  it(".twig.json staleLockHours 配置覆盖默认阈值", () => {
    writeFileSync(join(root, ".twig.json"), JSON.stringify({ name: "demo", archiveRoot: "doc/development", specFile: "doc/development/spec.md", staleLockHours: 1 }));
    runCli(["lock", "acquire", "--key", "z2", "--session", "S-1", "--root", root], home);
    const db = new Database(join(home, "twig.db"));
    const past = new Date(Date.now() - 2 * 3600 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${past.getFullYear()}-${pad(past.getMonth() + 1)}-${pad(past.getDate())} ${pad(past.getHours())}:${pad(past.getMinutes())}:${pad(past.getSeconds())}`;
    db.prepare("UPDATE session_locks SET acquired_at = ? WHERE feature_key = 'z2'").run(stamp);
    db.close();
    const check = runCli(["check", "--root", root], home);
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toContain("[WARN] [stale-lock]"); // 2h > 配置 1h；若无覆盖（默认 24h）则不会告警
  });
});

describe("devguard → twig 兼容回退", () => {
  it("旧环境变量 DEVGUARD_HOME 仍生效并打弃用提示", () => {
    const legacyHome = mkdtempSync(join(tmpdir(), "twig-legacy-home-"));
    const env = { ...process.env } as Record<string, string | undefined>;
    delete env.TWIG_HOME;
    env.DEVGUARD_HOME = legacyHome;
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "init", "--root", root, "--no-agents-md"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("DEVGUARD_HOME");
    expect(existsSync(join(legacyHome, "twig.db"))).toBe(true);
    rmSync(legacyHome, { recursive: true, force: true });
  });

  it("init 自动迁移旧配置文件 .devguard.json → .twig.json", () => {
    rmSync(join(root, ".twig.json")); // beforeEach 的 init 已生成新文件，先移除以模拟未迁移项目
    writeFileSync(join(root, ".devguard.json"), JSON.stringify({ name: "legacy" }));
    const r = runCli(["init", "--root", root, "--no-agents-md"], home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("已从 .devguard.json 自动迁移");
    expect(existsSync(join(root, ".twig.json"))).toBe(true);
    expect(existsSync(join(root, ".devguard.json"))).toBe(false);
  });

  it("未迁移时仍兼容读取旧配置文件并打弃用提示", () => {
    rmSync(join(root, ".twig.json")); // 移除新文件，模拟尚未迁移的旧项目
    writeFileSync(join(root, ".devguard.json"), JSON.stringify({ name: "legacy", archiveRoot: "doc/dev" }));
    const r = runCli(["get-spec", "--root", root], home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(".devguard.json");
  });
});

it("--all 汇总未决冲突，不误报已最新", () => {
  const file = join(root, "doc/development/通用开发工作流规范.md");
  const marked = "<<<<<<< 本地\nx\n=======\ny\n>>>>>>> 模板\n";
  writeFileSync(file, marked);
  const r = runCli(["upgrade-spec", "--all"], home);
  expect(r.stdout).toContain("待人工裁决");
  expect(r.stdout).toContain("0 已最新");
  expect(r.stdout).toContain("1 处冲突");
  expect(readFileSync(file, "utf8")).toBe(marked);
});
