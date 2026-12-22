import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { initializeTeamDatabase, TeamRepositories } from "../src/storage/repositories.js";
import { teamDatabaseConfig } from "../src/storage/teamConnection.js";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "twig-team-sql-")));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("显式配置必须有效且唯一，拒绝系统库、任意驱动选项及明文错误", () => {
  expect(teamDatabaseConfig()).toBeUndefined();
  expect(() => initializeTeamDatabase()).toThrow("TWIG_TEAM_DATABASE_URL");
  const url = "mysql://user:secret%21@db.example.com/twig_team";
  for (const value of ["", "invalid", "sqlite://user:secret@example/db", url + "?multipleStatements=true",
    url + "?sslmode=require", url + "#fragment", url.replace("twig_team", "mysql"), url.replace(":secret%21", "")]) {
    vi.stubEnv("TWIG_TEAM_DATABASE_URL", value);
    expect(() => new TeamService(dir)).toThrow(/^团队数据库配置无效(?!.*secret)/);
    expect(existsSync(join(dir, "team.db"))).toBe(false);
  }
  vi.stubEnv("TWIG_TEAM_DATABASE_URL", url);
  expect(teamDatabaseConfig()).toMatchObject({ tls: true, port: 3306, password: "secret!" });
  vi.stubEnv("TWIG_TEAM_DATABASE_URL", url + "?sslmode=disable");
  expect(teamDatabaseConfig()?.tls).toBe(false);
  vi.stubEnv("TWIG_TEAM_DATABASE_URL", "mysql://twig:secret@127.0.0.1/team?sslmode=verify-full");
  expect(() => teamDatabaseConfig()).toThrow("MySQL TLS 需用证书域名");
  vi.stubEnv("TWIG_TEAM_DATABASE_URL", "mysql://twig:secret@192.0.2.1/team");
  expect(() => teamDatabaseConfig()).toThrow("MySQL TLS 需用证书域名");
  const file = join(dir, "secret-url");
  vi.stubEnv("TWIG_TEAM_DATABASE_URL_FILE", file);
  expect(() => teamDatabaseConfig()).toThrow("只能指定一个");
  vi.stubEnv("TWIG_TEAM_DATABASE_URL", undefined);
  expect(() => teamDatabaseConfig()).toThrow("配置无效");
  writeFileSync(file, "postgres://twig:secret@127.0.0.1/db\n", { mode: 0o600 });
  expect(teamDatabaseConfig()).toMatchObject({ tls: false, kind: "postgresql", port: 5432 });
});

function checkIntegrations(repo: TeamRepositories) {
  const id = randomUUID();
  expect(() => repo.write(() => {
    expect(repo.putIntegration(id, "{}", 2)).toBe(false);
    expect(repo.putIntegration(id, '{"revision":1}', 0)).toBe(true);
    expect(repo.putIntegration(id, "{}", 0)).toBe(false);
    expect(repo.integration(id)).toBe('{"revision":1}');
    expect(repo.putIntegration(id, '{"revision":2}', 1)).toBe(true);
    expect(repo.putIntegration(id, "{}", 1)).toBe(false);
    expect(repo.integrations()).toContain('{"revision":2}');
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(repo.read(() => repo.integration(id))).toBeUndefined();
}

it("SQLite v6 已有库补扩展表，保留旧版本号和业务数据", () => {
  const file = join(dir, "team.db");
  const repo = new TeamRepositories(file);
  repo.write(() => repo.addProject("existing", "旧项目"));
  repo.close();
  const legacy = new Database(file);
  legacy.exec("DROP TABLE team_integrations");
  legacy.close();
  const reopened = new TeamRepositories(file);
  try {
    expect(reopened.storageKind()).toBe("sqlite");
    expect(reopened.projectName("existing")).toBe("旧项目");
    checkIntegrations(reopened);
  } finally { reopened.close(); }
  const check = new Database(file, { readonly: true });
  try { expect(check.pragma("user_version", { simple: true })).toBe(6); }
  finally { check.close(); }
});

// A writer in a separate process holds the metadata lock after staging its update.
// The other writer must check the project existence only after the first COMMIT.
async function compete(service: TeamService) {
  const id = randomUUID();
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { TeamService } from "./src/services/teamService.ts";
    import { StagedFiles } from "./src/services/stagedFiles.ts";
    const service = new TeamService(process.env.TEST_DIR);
    const publish = StagedFiles.prototype.publish;
    StagedFiles.prototype.publish = function() {
      publish.call(this);
      process.stdout.write("locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    };
    try { service.addProject(process.env.TEST_PROJECT, "winner"); }
    finally { service.close(); }
  `], { env: { ...process.env, TEST_PROJECT: id, TEST_DIR: dir }, stdio: ["ignore", "pipe", "inherit"] });
  const done = once(child, "exit");
  try {
    const [notice] = await Promise.race([once(child.stdout, "data"), done]);
    expect(String(notice)).toBe("locked");
    expect(() => service.addProject(id, "loser")).toThrow("版本冲突");
    expect((await done)[0]).toBe(0);
    expect(service.access().projects).toContainEqual({ project: id, name: "winner" });
    expect(readdirSync(join(dir, "audit"))).toHaveLength(1);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

// Opt in only with a disposable test DB initialized by twig team db init or
// scripts/verify-team.mjs --sql. Each run creates a fresh project and member,
// rotates the admin token and leaves a revoked test credential.
for (const kind of ["mysql", "postgresql"] as const) {
  const raw = process.env[kind === "mysql" ? "TWIG_TEST_MYSQL_URL" : "TWIG_TEST_POSTGRESQL_URL"];
  it.skipIf(!raw || process.env.TWIG_TEST_DISPOSABLE !== "1")(`${kind} 独立连接、快照、事务、双写回滚和凭据版本`, async () => {
    const file = join(dir, "url");
    writeFileSync(file, raw! + "\n", { mode: 0o600 });
    vi.stubEnv("TWIG_TEAM_DATABASE_URL_FILE", file);
    const config = teamDatabaseConfig()!;
    expect(config.kind).toBe(kind);
    const repo = new TeamRepositories(config);
    try {
      expect(repo.storageKind()).toBe(kind);
      expect(() => initializeTeamDatabase()).toThrow("专用空库");
      checkIntegrations(repo);
      const service = new TeamService(dir);
      try {
        await compete(service);
        const project = randomUUID(), member = randomUUID();
        service.addProject(project, "数据库验收");
        const token = service.addMember(member);
        service.grant(project, member, "editor");
        const record = { project, key: " ?@member' 文🌱 ", kind: "spec", content: "规范", expectedRevision: 0 } as const;
        const first = service.publish(token, record);
        const archives = () => readdirSync(join(dir, "records")).map(name =>
          JSON.parse(readFileSync(join(dir, "records", name), "utf8")));
        expect(archives()).toEqual([first]);
        const update = { ...record, expectedRevision: 1, content: "新版" };
        const publish = StagedFiles.prototype.publish;
        vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
          publish.call(this);
          throw new Error("file conflict");
        });
        expect(() => service.publish(token, update)).toThrow("存储异常");
        expect(archives()).toEqual([first]);
        expect(repo.changes(project, null, 20)).toHaveLength(1);
        repo.read(() => {
          const revision = () => repo.revision(project, "spec", record.key);
          expect(revision()).toBe(1);
          service.publish(token, update);
          expect(revision()).toBe(1);
        });
        expect(repo.revision(project, "spec", record.key)).toBe(2);
        expect(() => service.publish(token, update)).toThrow("版本冲突");
        expect(archives()).toHaveLength(2);
        expect(service.publish(token, { ...record, key: record.key.trimEnd() }).revision).toBe(1);
        expect(repo.changes(project, null, 20)?.map(c => c.revision)).toEqual([1, 2, 1]);
        expect(existsSync(join(dir, "team.db"))).toBe(false);
        service.revoke(member);
        expect(service.authenticate(token)).toBeNull();

        const admin = service.adminRotate();
        const name = randomUUID(), value = randomUUID(), rotated = randomUUID();
        vi.stubEnv("TWIG_TEAM_MASTER_KEY", randomBytes(32).toString("base64url"));
        try {
          const command = (input: unknown) => service.adminIntegration(admin, input);
          await command({ action: "secret.create", type: "token", name, platform: "test", value });
          const list = await command({ action: "list" });
          if (!("items" in list)) throw new Error("missing credentials");
          expect(list.backend).toBe(kind);
          const id = list.items.find(item => item.name === name)!.id;
          const stored = () => JSON.parse(repo.read(() => repo.integration(id))!);
          const first = stored();
          expect(first.sealed).toBeTruthy();
          expect(JSON.stringify([list, first])).not.toContain(value);
          await command({ action: "rotate", id, expectedRevision: 1, value: rotated });
          expect(stored().sealed).not.toBe(first.sealed);
          expect(JSON.stringify(stored())).not.toContain(rotated);
          await expect(command({ action: "revoke", id, expectedRevision: 1 })).rejects.toMatchObject({ code: "conflict" });
          await command({ action: "revoke", id, expectedRevision: 2 });
          expect(stored()).toMatchObject({ item: { revision: 3, status: "revoked" }, sealed: null });
          const audit = readdirSync(join(dir, "audit")).map(file => readFileSync(join(dir, "audit", file), "utf8")).join("");
          expect(audit).toContain("secret.rotate");
          expect(audit).not.toContain(value);
          expect(audit).not.toContain(rotated);
        } finally { service.adminRevoke(); }
      } finally { service.close(); }
    } finally { repo.close(); }
  }, 30000);
}
