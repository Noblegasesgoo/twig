import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const init = runCli(["init", "--root", root, "--no-agents-md"], home);
  expect(init.status, init.stderr).toBe(0);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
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
