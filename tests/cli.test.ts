import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: repoRoot,
    env: { ...process.env, DEVGUARD_HOME: home },
    encoding: "utf8",
  });
}

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devguard-cli-"));
  home = mkdtempSync(join(tmpdir(), "devguard-home-"));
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

    const db = new Database(join(home, "devguard.db"), { readonly: true });
    const lock = db.prepare("SELECT session_id FROM session_locks WHERE feature_key = 'k2'").get() as
      | { session_id: string }
      | undefined;
    db.close();
    expect(lock?.session_id).toBe("S-1"); // 锁仍由原持有者持有，未被 force 摘掉

    const other = runCli(["lock", "acquire", "--key", "k2", "--session", "S-3", "--root", root], home);
    expect(other.status).toBe(1); // 侧证锁未被释放
  });
});
