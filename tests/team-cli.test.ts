import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "twig-team-cli-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function run(args: string[], exit = 0) {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "team", ...args], {
    encoding: "utf8", timeout: 10000,
    env: { ...process.env, HOME: home, TWIG_HOME: join(home, "personal"), TWIG_TEAM_HOME: join(home, "shared") },
  });
  expect(result.status, result.stderr).toBe(exit);
  return result.stdout.trim();
}

describe("团队管理 CLI", () => {
  it("帮助与非法选项不会建库或启动服务", () => {
    expect(run(["--help"])).toContain("member");
    run(["serve", "--port", "1e3"], 1);
    run(["serve", "--host", "invalid.host"], 1);
    run(["serve", "--public-url", "http://example.com"], 1);
    run(["grant", "demo", "dev", "owner"], 1);
    run(["--data-dir", " ", "access"], 1);
    expect(existsSync(join(home, "shared"))).toBe(false);
    expect(existsSync(join(home, "personal"))).toBe(false);
  }, 20000);

  it("显式目录优先于环境变量，令牌只在签发命令中出现", () => {
    const cli = (...args: string[]) => run(["--data-dir", join(home, "server"), ...args]);
    cli("project", "add", "demo", "--name", "示例项目");
    const first = cli("member", "add", "dev");
    cli("grant", "demo", "dev", "editor");
    const replacement = cli("member", "rotate", "dev");
    expect(first).toMatch(/^\S{32,}$/);
    expect(replacement).toMatch(/^\S{32,}$/);
    expect(replacement).not.toBe(first);
    cli("member", "revoke", "dev");
    expect(JSON.parse(cli("access"))).toEqual({
      projects: [{ project: "demo", name: "示例项目" }],
      members: [{ member: "dev", active: false }],
      grants: [{ project: "demo", member: "dev", role: "editor" }],
    });
    expect(existsSync(join(home, "server", "team.db"))).toBe(true);
    expect(existsSync(join(home, "shared"))).toBe(false);
    expect(existsSync(join(home, "personal"))).toBe(false);
  }, 30000);
});

it("团队子命令解析时报错不回显误传的令牌和租约", () => {
  for (const args of [["mail", "list"], ["handoff", "list"], ["auto-claim"]]) {
    for (const option of ["--lease", "--token"]) {
      const secret = "secret-should-not-leak";
      const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "team", ...args,
        "--project", "demo", option + "=" + secret], { timeout: 10000, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).not.toContain(secret);
    }
  }
}, 30000);
