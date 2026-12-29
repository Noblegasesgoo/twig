import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TeamArchive, TeamAutoClaimInput, TeamStoredRecord } from "../src/domain/types.js";
import { TeamService } from "../src/services/teamService.js";
import { StagedFiles } from "../src/services/stagedFiles.js";
import { initializeTeamDatabase, TeamRepositories } from "../src/storage/repositories.js";
import { TeamConnection, teamDatabaseConfig } from "../src/storage/teamConnection.js";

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

it("SQLite v6 已有库补扩展表并升级到 v7，保留业务数据", () => {
  const file = join(dir, "team.db");
  const repo = new TeamRepositories(file);
  repo.write(() => repo.addProject("existing", "旧项目"));
  repo.close();
  const legacy = new Database(file);
  legacy.exec("DROP TABLE team_integrations; PRAGMA user_version=6");
  legacy.close();
  const reopened = new TeamRepositories(file);
  try {
    expect(reopened.storageKind()).toBe("sqlite");
    expect(reopened.projectName("existing")).toBe("旧项目");
    checkIntegrations(reopened);
  } finally { reopened.close(); }
  const check = new Database(file, { readonly: true });
  try { expect(check.pragma("user_version", { simple: true })).toBe(7); }
  finally { check.close(); }
});

// 子进程已发布暂存文件但尚未提交，第二个写者必须等锁后再检查最新状态。
type ArchivePatch = Parameters<TeamService["archivePatch"]>[1];
type Winner = { project: string } | { token: string; claim: TeamAutoClaimInput } | { token: string; patch: ArchivePatch }
  | { token: string; report: Parameters<TeamService["runReport"]>[1] };
async function compete(winner: Winner, attempt: () => unknown) {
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
    const winner = JSON.parse(process.env.TEST_WINNER);
    try {
      if (winner.claim) service.autoClaim(winner.token, winner.claim);
      else if (winner.patch) service.archivePatch(winner.token, winner.patch);
      else if (winner.report) service.runReport(winner.token, winner.report);
      else service.addProject(winner.project, "winner");
    } finally { service.close(); }
  `], { env: { ...process.env, TEST_WINNER: JSON.stringify(winner), TEST_DIR: dir }, stdio: ["ignore", "pipe", "inherit"] });
  const done = once(child, "exit");
  try {
    const [notice] = await Promise.race([once(child.stdout, "data"), done]);
    expect(String(notice)).toBe("locked");
    expect(attempt).toThrow(expect.objectContaining({ code: "conflict" }));
    expect((await done)[0]).toBe(0);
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
        const id = randomUUID();
        await compete({ project: id }, () => service.addProject(id, "loser"));
        expect(service.access().projects).toContainEqual({ project: id, name: "winner" });
        expect(readdirSync(join(dir, "audit"))).toHaveLength(1);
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
          expect(repo.records(record, true, 0, 1)).toEqual([first]);
          service.publish(token, update);
          expect(revision()).toBe(1);
          expect(repo.records(record, true, 0, 1)).toEqual([first]);
        });
        expect(repo.revision(project, "spec", record.key)).toBe(2);
        expect(repo.read(() => repo.records(record, true, 0, 1))).toMatchObject([{ revision: 2, content: "新版" }]);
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

function recordArchives(): TeamStoredRecord[] {
  return readdirSync(join(dir, "records")).map(file =>
    JSON.parse(readFileSync(join(dir, "records", file), "utf8")));
}

// 用独立连接比对磁盘与数据库，包括事务失败后不应留下的审计或额外修订。
function checkArchiveStorage({ project, key }: { project: string; key: string }, expected: TeamArchive[]) {
  const repo = new TeamRepositories(teamDatabaseConfig() ?? join(dir, "team.db"));
  try {
    const records = recordArchives().filter(row => row.project === project && row.key === key);
    const rows = records.filter(row => row.kind === "archive").sort((a, b) => b.revision - a.revision);
    expect(repo.archiveRevisions(project, key, undefined, expected.length + 1)).toEqual(rows);
    expect(rows.map(({ kind, content, ...metadata }) => ({ ...metadata, ...JSON.parse(content) })))
      .toEqual([...expected].reverse());
    const audit = readdirSync(join(dir, "audit")).map(name =>
      JSON.parse(readFileSync(join(dir, "audit", name), "utf8")))
      .filter(row => row.project === project).sort((a, b) => b.id - a.id);
    expect(repo.audit({ project }, audit.length + 1)).toEqual(audit);
    // 同键进度、交接与档案均记作 record.publish。
    expect(audit.filter(row => row.action === "record.publish" && row.target === key)
      .map(row => [row.revision, row.actor]).sort()).toEqual(records.map(row => [row.revision, row.author]).sort());
  } finally { repo.close(); }
}

// 同一套用例在 SQLite 上始终运行。外部引擎必须和上面的集成测试一样显式指定一次性库。
for (const kind of ["sqlite", "mysql", "postgresql"] as const) {
  const raw = kind === "sqlite" ? undefined : process.env[kind === "mysql" ? "TWIG_TEST_MYSQL_URL" : "TWIG_TEST_POSTGRESQL_URL"];
  const skip = kind !== "sqlite" && (!raw || process.env.TWIG_TEST_DISPOSABLE !== "1");
  it.skipIf(skip)(`${kind} 运行记录跨进程竞争、发布回滚和撤权，任务、档案、验收与公开游标保持独立`, async () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const repo = new TeamRepositories(teamDatabaseConfig() ?? join(dir, "team.db"));
    const project = randomUUID(), member = randomUUID(), reader = randomUUID();
    const key = "结算 ?@key' 🌱".padEnd(127, "字") + " ", task = { project, key };
    const conflict = expect.objectContaining({ code: "conflict" });
    const files = () => recordArchives().filter(row => row.kind === "run").sort((a, b) => a.revision - b.revision);
    const audit = () => readdirSync(join(dir, "audit")).map(file =>
      JSON.parse(readFileSync(join(dir, "audit", file), "utf8")))
      .filter(row => row.project === project).sort((a, b) => b.id - a.id);
    try {
      expect(repo.storageKind()).toBe(kind);
      service.addProject(project, "运行记录");
      const token = service.addMember(member), viewer = service.addMember(reader);
      service.grant(project, member, "editor");
      service.grant(project, reader, "reader");
      const archive = service.archiveWrite(token, { ...task, title: "结算", expectedRevision: 0 });
      service.taskWrite(token, { ...task, action: "create", title: "验证结算", expectedRevision: 0 });
      const session = "联调", claim = service.taskWrite(token, { ...task, action: "claim", session, expectedRevision: 1 });
      const lease = claim.lease!;
      const feed = peer.changes(viewer, { project }), tasks = peer.taskEvents(viewer, { project });
      const delivery = peer.delivery(viewer, task);
      const report = { ...task, lease, action: "start", step: "test", expectedRevision: 0 } as const;
      expect(peer.featureContext(viewer, task).run).toBeNull();
      await compete({ token, report }, () => service.runReport(token, { ...report, step: "build" }));
      const [first] = peer.runs(viewer, task).items;
      expect(first).toMatchObject({ ...task, revision: 1, state: "running", member, session, step: "test" });
      expect(peer.runs(viewer, { project, key: key.trimEnd() }).items).toEqual([]);
      expect(repo.library(project, "run", { key })).toEqual(files());
      const before = [files(), audit()];
      const finish = { ...task, lease, action: "succeed", runId: first.runId, exitCode: 0 } as const;
      const publish = StagedFiles.prototype.publish;
      vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
        publish.call(this);
        throw new Error("file conflict");
      });
      expect(() => peer.runReport(token, finish)).toThrow(expect.objectContaining({ code: "internal" }));
      expect([files(), audit()]).toEqual(before);
      expect(repo.library(project, "run", { key })).toEqual(files());
      expect(repo.audit({ project }, 50)).toEqual(audit());
      expect(service.featureContext(viewer, task).run).toEqual(first);

      const done = service.runReport(token, finish);
      expect(done).toMatchObject({ ...first, revision: 2, state: "succeeded", updatedAt: expect.any(String), exitCode: 0 });
      expect(peer.runReport(token, finish)).toEqual(done);
      expect(() => peer.runReport(token, { ...task, lease, action: "cancel", runId: first.runId })).toThrow(conflict);
      const next = peer.runReport(token, { ...report, expectedRevision: 2, step: "review" });
      expect(next.runId).not.toBe(first.runId);
      expect(() => service.runReport(token, finish)).toThrow(conflict);
      expect(service.runs(viewer, { project })).toMatchObject({ items: [next], nextOffset: null });
      const rows = files();
      expect(rows.map(row => [row.author, row.revision])).toEqual([[member, 1], [member, 2], [member, 3]]);
      expect(repo.library(project, "run", { key })).toEqual([rows[2]]);
      expect(repo.audit({ project }, 50)).toEqual(audit());
      expect(audit().filter(row => row.action.startsWith("run.")).map(row => [row.action, row.revision]))
        .toEqual([["run.start", 3], ["run.succeed", 2], ["run.start", 1]]);
      for (const secret of [lease, token, viewer]) expect(JSON.stringify([rows, audit(), first, done, next])).not.toContain(secret);
      expect(service.featureContext(viewer, task)).toMatchObject({ run: next, archive });
      expect(service.context(viewer, { project }).items).toEqual([]);
      expect(service.taskEvents(viewer, { project })).toEqual(tasks);
      expect(service.delivery(viewer, task).snapshot).toBe(delivery.snapshot);
      expect(service.changes(viewer, { project })).toEqual(feed);

      service.hostPermissions({ project, member, action: "update", expectedRevision: 0, denied: ["tasks"] });
      expect(peer.runs(viewer, task).items).toEqual([{ ...next, state: "stale" }]);
      expect(() => peer.runReport(token, { ...task, lease, action: "heartbeat", runId: next.runId }))
        .toThrow(expect.objectContaining({ code: "forbidden" }));
      service.hostPermissions({ project, member, action: "reset", expectedRevision: 1 });
      const reclaimed = peer.taskWrite(token, { ...task, action: "claim", session, expectedRevision: 3 });
      expect(service.featureContext(viewer, task).run).toEqual({ ...next, state: "stale" });
      for (const priorLease of [lease, reclaimed.lease]) {
        expect(() => service.runReport(token, { ...finish, runId: next.runId, lease: priorLease })).toThrow(conflict);
      }
      expect(files()).toEqual(rows);
      const fresh = service.runReport(token, { ...report, lease: reclaimed.lease, expectedRevision: 3 });
      expect(fresh.runId).not.toBe(next.runId);
      expect(peer.runs(viewer, task).items).toEqual([fresh]);
      service.ungrant(project, reader);
      expect(() => peer.runs(viewer, task)).toThrow(expect.objectContaining({ code: "forbidden" }));
      expect(files()).toEqual([...rows, expect.objectContaining({ revision: 4 })]);
      expect(repo.library(project, "run", { key })).toEqual([files()[3]]);
      expect(repo.audit({ project }, 50)).toEqual(audit());
    } finally { repo.close(); peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 管理档案跨批筛选最新修订，详情与比较、历史使用同一个读取快照`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    expect(teamDatabaseConfig()?.kind ?? "sqlite").toBe(kind);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), other = randomUUID(), member = randomUUID();
    const feature = { project, key: "z ?@key' 🌱 " };
    const index = { project, action: "index" }, detail = { ...feature, action: "detail", compareRevision: 1 };
    try {
      const admin = service.adminRotate(), token = service.addMember(member);
      for (const id of [project, other]) {
        service.addProject(id, "档案");
        service.grant(id, member, "editor");
      }
      const title = 'École "%_"';
      const create = { ...feature, title, status: "已完成", expectedRevision: 0 } as const;
      service.archiveWrite(token, { ...create, project: other });
      // 第 128 个键与第 129 个键仅差尾空格，筛选后必须能越过该边界。
      for (let i = 0; i < 127; i++) {
        service.archiveWrite(token, { ...create, key: "a" + i, title: 'École "xyz"' });
      }
      service.archiveWrite(token, { ...create, key: feature.key.trimEnd(), status: "开发中" });
      const first = service.archiveWrite(token, { ...create, title: "旧标题", status: "阻塞" });
      const second = service.archiveWrite(token, { ...feature, title, expectedRevision: 1, status: "已完成" });
      const search = { ...index, q: 'éCOLE "%_"', status: "已完成" };
      expect(peer.adminArchives(admin, search)).toMatchObject({
        items: [{ key: feature.key, revision: 2, title }], nextOffset: null,
      });
      for (const extra of [{ q: "ecole" }, { q: "旧标题" }, { status: "阻塞" }, { ...search, offset: 1 }]) {
        expect(peer.adminArchives(admin, { ...index, ...extra })).toMatchObject({ items: [], nextOffset: null });
      }
      const history = service.archiveHistory(token, feature);
      const append = () => service.archiveWrite(token, { ...feature, status: "验证中", expectedRevision: 2 });
      const versions = [first, second];
      // 外库允许另一连接在管理员鉴权读取之后、详情读取之前提交。SQLite 默认读锁阻止此时提交。
      if (raw) {
        const matches = TeamRepositories.prototype.matchesAdmin;
        vi.spyOn(TeamRepositories.prototype, "matchesAdmin").mockImplementationOnce(function(this: TeamRepositories, hash) {
          const valid = matches.call(this, hash);
          versions.push(append());
          return valid;
        });
      }
      expect(peer.adminArchives(admin, detail)).toEqual({ project, asOf: expect.any(String),
        latestRevision: 2, archive: second, compare: first, history });
      if (!raw) versions.push(append());
      expect(versions).toHaveLength(3);
      expect(peer.adminArchives(admin, { ...detail, revision: 2, compareRevision: 3, before: 2 }))
        .toEqual({ project, asOf: expect.any(String), latestRevision: 3, archive: second, compare: versions[2],
          history: service.archiveHistory(token, { ...feature, before: 2 }) });
      expect(peer.adminArchives(admin, search)).toMatchObject({ items: [] });
      checkArchiveStorage(feature, versions);
      service.adminRevoke();
      expect(() => peer.adminArchives(admin, detail)).toThrow(expect.objectContaining({ code: "unauthorized" }));
    } finally { peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 功能档案跨连接保留历史，写文件失败时正文和审计一起回滚`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), author = randomUUID(), editor = randomUUID();
    const identity = { project, key: "结算 ?@key' 🌱" };
    const audits = () => readdirSync(join(dir, "audit")).map(file =>
      JSON.parse(readFileSync(join(dir, "audit", file), "utf8")))
      .filter(entry => entry.target === identity.key).sort((a, b) => a.id - b.id);
    try {
      service.addProject(project, "团队档案");
      const alice = service.addMember(author), bob = service.addMember(editor);
      service.grant(project, author, "editor");
      service.grant(project, editor, "editor");
      const spec = service.publish(alice, { project, kind: "spec", key: "workflow", content: "# 规范", expectedRevision: 0 });
      const title = '结算 "验收" 🌱', requirements = "# 需求\n\n支持退款 🌱\n";
      const first = service.archiveWrite(alice, { ...identity, title, documents: { requirements }, expectedRevision: 0 });
      expect(first).toMatchObject({ ...identity, title, status: "待澄清", revision: 1, author, documents: { requirements } });
      expect(Object.keys(first.documents).sort()).toEqual(["checklist", "contract", "decisions", "progress", "requirements", "sessions"]);
      expect(peer.archiveRead(bob, identity)).toEqual(first);

      const before = [recordArchives(), audits()];
      const documents = { decisions: "## 决策\n退款支持原路退回" };
      const update = { ...identity, documents, expectedRevision: 1 };
      const publish = StagedFiles.prototype.publish;
      vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
        publish.call(this);
        throw new Error("file conflict");
      });
      expect(() => peer.archiveWrite(bob, update)).toThrow(expect.objectContaining({ code: "internal" }));
      expect(service.archiveRead(alice, identity)).toEqual(first);
      expect([recordArchives(), audits()]).toEqual(before);

      const second = peer.archiveWrite(bob, update);
      expect(second.documents).toEqual({ ...first.documents, ...documents });
      expect(() => service.archiveWrite(alice, update)).toThrow(expect.objectContaining({ code: "conflict" }));
      expect(service.archiveRead(alice, { ...identity, revision: 1 })).toEqual(first);
      expect(service.archiveRead(alice, identity)).toEqual(second);
      expect(service.changes(alice, { project }).items).toMatchObject([
        { kind: "spec", key: spec.key, revision: 1 },
        { kind: "archive", key: identity.key, revision: 1, author },
        { kind: "archive", key: identity.key, revision: 2, author: editor },
      ]);
      expect(service.archiveIndex(alice, { project })).toEqual({ project, spec, nextOffset: null, items: [
        { key: identity.key, title, status: first.status, revision: 2, author: editor, createdAt: second.createdAt },
      ] });
      const rows = recordArchives().filter(row => row.kind === "archive").sort((a, b) => a.revision - b.revision);
      expect(rows).toMatchObject([{ ...identity, revision: 1, author }, { ...identity, revision: 2, author: editor }]);
      expect(rows.map(row => JSON.parse(row.content).documents)).toEqual([first.documents, second.documents]);
      expect(audits()).toMatchObject([
        { project, action: "record.publish", actor: author, revision: 1 },
        { project, action: "record.publish", actor: editor, revision: 2 },
      ]);
      expect(existsSync(join(dir, "team.db"))).toBe(kind === "sqlite");
    } finally { peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 两个编辑按同一修订竞争保存，重读重试时历史分页保持稳定`, async () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir);
    const project = randomUUID(), author = randomUUID(), editor = randomUUID();
    const feature = { project, key: "退款 ?@key' 🌱 " };
    try {
      service.addProject(project, "档案并发");
      const alice = service.addMember(author), bob = service.addMember(editor);
      for (const member of [author, editor]) service.grant(project, member, "editor");
      const create = { ...feature, title: "退款", expectedRevision: 0, documents: { checklist: "- [ ] 验证金额\r\n" } };
      const first = service.archiveWrite(alice, create);
      service.archiveWrite(alice, { ...create, key: feature.key.trimEnd(), title: "另一个功能" });
      const context = service.featureContext(bob, feature);
      expect(context.archive).toEqual(first);
      expect(context.write).toEqual({ mode: "update", expectedRevision: 1 });
      const patch: ArchivePatch = { ...feature, expectedRevision: 1, status: "验证中", operations: [
        { op: "check", label: "验证金额", checked: true },
        { op: "append", document: "sessions", text: "金额已验证" },
      ] };
      const retry: ArchivePatch = { ...feature, expectedRevision: context.write.expectedRevision,
        operations: [{ op: "append", document: "decisions", text: "按分计算" }] };
      await compete({ token: alice, patch }, () => service.archivePatch(bob, retry));
      const second = service.archiveRead(bob, feature);
      expect(second).toMatchObject({ revision: 2, author, status: "验证中", documents: {
        checklist: "- [x] 验证金额\r\n", progress: expect.stringContaining("当前状态：验证中"),
        sessions: expect.stringContaining("金额已验证"), decisions: first.documents.decisions,
      } });
      const page = service.archiveHistory(bob, { ...feature, limit: 1 });
      expect(page).toEqual({ items: [{ key: feature.key, title: first.title, revision: 2, status: second.status,
        author, createdAt: second.createdAt, changed: ["status", "progress", "checklist", "sessions"] }], nextBefore: 2 });
      const refreshed = service.featureContext(bob, feature);
      expect(refreshed.archive).toEqual(second);
      const third = service.archivePatch(bob, { ...retry, expectedRevision: refreshed.write.expectedRevision });
      expect(third.documents).toEqual({ ...second.documents, decisions: expect.stringContaining("按分计算") });
      for (const value of [second.documents.decisions, third.createdAt, editor]) expect(third.documents.decisions).toContain(value);
      expect(service.archiveHistory(alice, { ...feature, before: page.nextBefore! })).toEqual({ items: [{
        key: feature.key, title: first.title, revision: 1, status: first.status, author, createdAt: first.createdAt,
        changed: ["title", "status", "requirements", "contract", "progress", "decisions", "checklist", "sessions"],
      }], nextBefore: null });
      expect(service.archiveHistory(alice, feature).items.map(row => [row.revision, row.changed])).toEqual([
        [3, ["decisions"]], [2, page.items[0].changed], [1, ["title", "status", ...Object.keys(first.documents)]],
      ]);
      expect(service.changes(alice, { project, after: context.changeCursor! }).items.map(row => row.revision)).toEqual([2, 3]);
      checkArchiveStorage(feature, [first, second, third]);
    } finally { service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 上下文按功能隔离，档案补丁校验租约且整批回滚正文、游标和审计`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), member = randomUUID(), key = "支付 🌱", feature = { project, key };
    try {
      service.addProject(project, "接续");
      const token = service.addMember(member);
      service.grant(project, member, "editor");
      const context = () => peer.featureContext(token, feature);
      expect(context()).toMatchObject({ ...feature, member, spec: null, task: null, archive: null, changeCursor: null,
        write: { mode: "create", expectedRevision: 0 } });
      const spec = service.publish(token, { project, key: "workflow", kind: "spec", content: "核对金额", expectedRevision: 0 });
      const progress = service.publish(token, { ...feature, kind: "progress", content: "待复核", expectedRevision: 0 });
      const handoff = service.publish(token, { ...feature, kind: "handoff", content: "核对币种", expectedRevision: 0 });
      service.publish(token, { ...feature, key: key + " ", kind: "progress", content: "不同功能", expectedRevision: 0 });
      const memory = { project, key: "币种", source: "验收", expectedRevision: 0 };
      const shared = service.memoryWrite(token, { ...memory, scope: "project", content: "人民币" });
      const local = service.memoryWrite(token, { ...memory, scope: "feature", feature: key, content: "精确到分" });
      service.memoryWrite(token, { ...memory, scope: "feature", feature: key + " ", content: "不同功能" });
      const first = service.archiveWrite(token, { ...feature, title: "支付", expectedRevision: 0,
        documents: { requirements: "待复核。金额，金额。" } });
      service.taskWrite(token, { ...feature, action: "create", title: "核对金额", expectedRevision: 0 });
      const { lease } = service.taskWrite(token, { ...feature, action: "claim", expectedRevision: 1, session: "verify" });
      const before = context();
      expect(before).toMatchObject({ spec, progress, handoff, archive: first, task: { key, owner: member, revision: 2 },
        memories: { items: [shared] }, featureMemories: { items: [local] }, write: { mode: "lease_required", expectedRevision: 1 } });
      expect(JSON.stringify(before)).not.toContain(lease);
      const replace = { op: "replace", document: "requirements", before: "待复核", after: "通过" } as const;
      const patch: ArchivePatch = { ...feature, lease, expectedRevision: 1, operations: [replace] };
      const conflict = expect.objectContaining({ code: "conflict" });
      expect(() => peer.archivePatch(token, { ...patch, lease: undefined })).toThrow(conflict);
      for (const target of ["金额", "缺失"]) {
        expect(() => peer.archivePatch(token, { ...patch, operations: [replace, { ...replace, before: target }] })).toThrow(conflict);
      }
      const publish = StagedFiles.prototype.publish;
      vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
        publish.call(this);
        throw new Error("file conflict");
      });
      expect(() => peer.archivePatch(token, patch)).toThrow(expect.objectContaining({ code: "internal" }));
      expect(context()).toEqual({ ...before, asOf: expect.any(String) });
      checkArchiveStorage(feature, [first]);
      const second = peer.archivePatch(token, patch);
      expect(second.documents).toEqual({ ...first.documents, requirements: "通过。金额，金额。" });
      expect(service.featureContext(token, feature)).toMatchObject({ archive: second, write: { expectedRevision: 2 } });
      expect(service.changes(token, { project, after: before.changeCursor! }).items).toMatchObject([
        { kind: "archive", key, revision: 2, author: member },
      ]);
      checkArchiveStorage(feature, [first, second]);
    } finally { peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 跨进程争领任务只提交一次，同会话重放不多领`, async () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir);
    const project = randomUUID(), owner = randomUUID(), rival = randomUUID();
    try {
      service.addProject(project, "争领");
      const token = service.addMember(owner), other = service.addMember(rival);
      service.grant(project, owner, "editor");
      service.grant(project, rival, "editor");
      const candidates = ["支付", "退款"].map(key => ({ key, expectedRevision: 1, scope: [`app/${key}`] }));
      for (const { key } of candidates) {
        service.taskWrite(token, { project, key, action: "create", expectedRevision: 0, title: key });
      }
      const claim: TeamAutoClaimInput = { project, session: "one", optIn: true, candidates };
      const race = { ...claim, session: "two", candidates: [candidates[0]] };
      await compete({ token, claim }, () => service.autoClaim(other, race));
      expect(() => service.autoClaim(token, claim)).toThrow(expect.objectContaining({ code: "conflict" }));
      expect(service.taskList(other, { project, key: "退款" }).items).toMatchObject([{ state: "todo", revision: 1 }]);
      const events = service.taskEvents(other, { project }).items;
      expect(events.map(e => e.action)).toEqual(["create", "create", "claim"]);
      expect(events[2]).toMatchObject({ key: "支付", owner, revision: 2, scope: ["app/支付"] });
      const files = readdirSync(join(dir, "tasks")).map(f => JSON.parse(readFileSync(join(dir, "tasks", f), "utf8")));
      expect(files.sort((a, b) => a.cursor - b.cursor)).toEqual(events);
    } finally { service.close(); }
  }, 30000);

  it.skipIf(skip)(kind + " 确认计划原子落库，跨连接领取和交接只投影公开任务事件", () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), owner = randomUUID(), recipient = randomUUID();
    try {
      service.addProject(project, "计划");
      const a = service.addMember(owner), b = service.addMember(recipient);
      service.grant(project, owner, "editor");
      service.grant(project, recipient, "editor");
      const root = { project, key: "联调 ?@key' 🌱" };
      const input = { ...root, title: "验收", scope: ["app/页面", "api/src"] };
      const { planHash } = peer.plan(b, input);
      const apply = { ...input, planHash, optIn: true };
      vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(() => { throw new Error("fail"); });
      expect(() => service.applyPlan(a, apply)).toThrow(expect.objectContaining({ code: "internal" }));
      expect(peer.taskList(b, { project }).items).toEqual([]);
      service.applyPlan(a, apply);
      const { candidates } = peer.schedule(b, root);
      const session = "first";
      const { key, lease } = peer.autoClaim(b, { project, candidates, session, optIn: true });
      service.handoffRequest(a, { project, key, expectedRevision: 2, action: "request", reason: "私下协商" });
      peer.autoHandoff(b, { project, key, expectedRevision: 2, session, lease, optIn: true,
        recipients: [owner], progress: "已测试" });
      expect(service.schedule(a, root).candidates[0]).toMatchObject({ key, expectedRevision: 3 });
      expect(peer.schedule(b, root).candidates).toHaveLength(1);
      expect(service.changes(a, { project }).items).toHaveLength(5);
    } finally { peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 跨连接接手审批与任务交接原子提交，文件失败可安全重试`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), owner = randomUUID(), requester = randomUUID();
    const task = { project, key: "联调 ?@key' 🌱" }, scope = ["app/联调"];
    const files = (folder: string) => readdirSync(join(dir, folder)).sort().map(name =>
      JSON.parse(readFileSync(join(dir, folder, name), "utf8")));
    try {
      service.addProject(project, "交接");
      const alice = service.addMember(owner), bob = service.addMember(requester);
      service.grant(project, owner, "editor");
      service.grant(project, requester, "editor");
      service.taskWrite(alice, { ...task, action: "create", expectedRevision: 0, title: "验收" });
      const { lease } = service.taskWrite(alice, { ...task, action: "claim", expectedRevision: 1, scope, session: "s1" });
      const edit = { ...task, session: "s1", scope: ["app/联调/src"], lease };
      expect(peer.editCheck(alice, edit)).toMatchObject({ canEdit: true, leaseValid: true, uncovered: [] });
      const request = { ...task, action: "request", expectedRevision: 2, reason: "私有申请理由" } as const;
      const pending = peer.handoffRequest(bob, request);
      const brief = peer.brief(bob, { project, task: task.key, query: "验收", budget: 1024 });
      expect(brief.items[0]).toMatchObject({ key: task.key, revision: 2, kind: "task" });
      expect(brief.used).toBe(Buffer.byteLength(JSON.stringify(brief)));
      expect(JSON.stringify(brief)).not.toContain(lease);
      expect(JSON.stringify(brief)).not.toContain("私有申请理由");
      expect(pending).toMatchObject({ owner, requester, status: "pending", taskRevision: 2 });
      expect(service.handoffRequest(bob, request)).toEqual(pending);
      expect(peer.handoffRequests(alice, { project, key: task.key + " " }).items).toEqual([]);
      expect(recordArchives()).toHaveLength(1);
      const before = [files("tasks"), files("audit"), recordArchives()];
      const accept = { project, action: "accept", id: pending.id, lease: lease!, progress: "已完成第一轮" } as const;
      const publish = StagedFiles.prototype.publish;
      vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
        publish.call(this);
        throw new Error("file conflict");
      });
      expect(() => service.handoffRequest(alice, accept)).toThrow(expect.objectContaining({ code: "internal" }));
      expect([files("tasks"), files("audit"), recordArchives()]).toEqual(before);
      expect(peer.handoffRequests(alice, task).items).toEqual([pending]);
      expect(peer.editCheck(alice, edit).canEdit).toBe(true);
      const approved = peer.handoffRequest(alice, accept);
      expect(approved).toMatchObject({ status: "accepted", handoffRevision: 3 });
      expect(service.handoffRequests(bob, { ...task, box: "sent" }).items).toEqual([approved]);
      expect(service.editCheck(alice, edit).canEdit).toBe(false);
      expect(service.taskList(bob, { ...task, mine: true }).items)
        .toMatchObject([{ state: "handoff", to: requester, progress: accept.progress, revision: 3 }]);
      const claim = service.autoClaim(bob, { project, session: "s2", optIn: true,
        candidates: [{ key: task.key, scope, expectedRevision: 3 }] });
      expect(claim).toMatchObject({ state: "active", owner: requester, revision: 4 });
      const events = peer.taskEvents(alice, { project }).items;
      expect(events.map(e => e.action)).toEqual(["create", "claim", "handoff", "claim"]);
      expect(files("tasks").sort((a, b) => a.cursor - b.cursor)).toEqual(events);
      const rows = recordArchives().sort((a, b) => a.revision - b.revision);
      expect(rows).toMatchObject([
        { kind: "handoff_request", key: pending.id, revision: 1, author: requester },
        { kind: "handoff_request", key: pending.id, revision: 2, author: owner },
      ]);
      const audit = files("audit");
      expect(JSON.stringify([audit, events])).not.toContain(request.reason);
      const archived = JSON.stringify([audit, events, rows]);
      for (const secret of [lease, claim.lease, alice, bob]) expect(archived).not.toContain(secret);

      // 只撤销申请人再恢复。持有人、任务版本和租约都没有变化，旧申请仍须失效。
      const reverse = service.handoffRequest(alice, { ...request, expectedRevision: claim.revision });
      service.ungrant(project, owner);
      service.grant(project, owner, "editor");
      expect(peer.handoffRequests(bob, task).items).toEqual([{ ...reverse, status: "stale" }]);
      expect(() => peer.handoffRequest(bob, { ...accept, id: reverse.id, lease: claim.lease }))
        .toThrow(expect.objectContaining({ code: "conflict" }));
      expect(service.taskEvents(alice, { project }).items).toEqual(events);
      expect(recordArchives()).toHaveLength(3);
    } finally { peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 跨连接定向通信、收件箱翻页、回执与撤权隔离`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), sender = randomUUID(), to = randomUUID(), third = randomUUID();
    try {
      service.addProject(project, "私信");
      const alice = service.addMember(sender), bob = service.addMember(to), carol = service.addMember(third);
      service.grant(project, sender, "editor");
      service.grant(project, to, "reader");
      service.grant(project, third, "editor");
      const audit = readdirSync(join(dir, "audit"));
      const feature = " ?@key' café🌱 ".padEnd(127, "字") + " ", agent = "qa".repeat(32);
      const content = JSON.stringify({ to: third, agent: "other", note: "核对收据" });
      const input = { project, to, feature, agent, content, requestId: randomUUID() };
      const first = service.sendMessage(alice, input);
      expect(peer.sendMessage(alice, input)).toEqual(first);
      expect(() => peer.sendMessage(alice, { ...input, content: "不同" })).toThrow(expect.objectContaining({ code: "conflict" }));
      const second = service.sendMessage(alice, { ...input, requestId: randomUUID() });
      expect(peer.messages(carol, { project }).items).toEqual([]);
      expect(peer.messages(bob, { project, agent: "other" }).items).toEqual([]);
      for (const value of [feature.trimEnd(), feature.toUpperCase(), feature.normalize("NFD")]) {
        expect(peer.messages(bob, { project, feature: value }).items).toEqual([]);
      }
      expect(peer.messages(bob, { project, agent: agent.slice(0, -1) }).items).toEqual([]);
      expect(peer.start(bob, { project }).messageCenter).toEqual({ unread: 2, subscriptions: 0 });
      expect(peer.start(carol, { project })).not.toHaveProperty("messageCenter");
      expect(peer.inboxStatus(carol, { project })).toEqual({ member: third, role: "editor", unread: 0, revision: 0 });
      const query = { project, feature, agent, unread: true, limit: 1 };
      expect(peer.messages(bob, query)).toEqual({ items: [second], nextBefore: second.id });
      const ack = { project, id: second.id };
      expect(() => peer.acknowledgeMessage(carol, ack)).toThrow(expect.objectContaining({ code: "forbidden" }));
      const acknowledged = peer.acknowledgeMessage(bob, ack);
      expect(acknowledged.readAt).toBeTruthy();
      expect(service.acknowledgeMessage(bob, ack)).toEqual(acknowledged);
      expect(service.messages(bob, { ...query, before: second.id })).toEqual({ items: [first], nextBefore: null });
      expect(service.messages(alice, { project, box: "sent" }).items).toEqual([acknowledged, first]);
      const records = recordArchives();
      const counts = records.filter(row => row.kind === "unread").sort((a, b) => a.revision - b.revision);
      expect(counts.map(row => [row.key, row.author, row.revision, JSON.parse(row.content).count])).toEqual([
        [to, sender, 1, 1], [to, sender, 2, 2], [to, to, 3, 1],
      ]);
      expect(service.inboxStatus(bob, { project })).toEqual({ member: to, role: "reader", unread: 1, revision: 3 });
      expect(records.filter(row => row.kind !== "unread").map(row => row.kind).sort()).toEqual(["message", "message", "receipt"]);
      const original = records.find(row => row.key === first.id)!;
      expect(original).toMatchObject({ author: sender, kind: "message" });
      expect(records.find(row => row.kind === "receipt")).toMatchObject({ key: second.id, author: to });
      expect(JSON.stringify(records)).not.toContain(input.requestId);
      expect(JSON.parse(original.content)).toEqual({ to, feature, agent, content });
      expect(readdirSync(join(dir, "audit"))).toEqual(audit);
      expect(peer.changes(carol, { project })).toEqual({ items: [], nextCursor: null, hasMore: false });
      expect(service.context(alice, { project }).items).toEqual([]);
      service.ungrant(project, to);
      expect(() => peer.inboxStatus(bob, { project })).toThrow(expect.objectContaining({ code: "forbidden" }));
      expect(() => peer.messages(bob, { project })).toThrow(expect.objectContaining({ code: "forbidden" }));
      expect(() => peer.acknowledgeMessage(bob, { project, id: first.id })).toThrow(expect.objectContaining({ code: "forbidden" }));
      expect(() => peer.sendMessage(alice, input)).toThrow(expect.objectContaining({ code: "invalid" }));
    } finally { peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 收件人和筛选字段仅匹配 JSON 字符串`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir);
    const repo = new TeamRepositories(teamDatabaseConfig() ?? join(dir, "team.db"));
    const project = randomUUID(), author = randomUUID();
    try {
      service.addProject(project, "消息类型");
      service.addMember(author);
      // 直接在回滚事务里构造异常记录。正常发送入口已经拒绝非字符串。
      const rollback = new Error("rollback");
      expect(() => repo.write(() => {
        for (const [envelope, filter, expected] of [
          [{ to: 123 }, {}, 0],
          [{ to: "123", agent: 123 }, { agent: "123" }, 0],
          [{ to: "123", feature: true }, { feature: "true" }, 0],
          [{ to: "123", feature: null }, { feature: "null" }, 0],
          [{ to: "123", feature: [1] }, { feature: "[1]" }, 0],
          [{ to: "123", agent: "123", feature: "true" }, { agent: "123", feature: "true" }, 1],
        ] as const) {
          const key = randomUUID().replaceAll("-", "").repeat(2);
          repo.append({ project, author, key, kind: "message", revision: 1, createdAt: new Date().toISOString(),
            content: JSON.stringify({ content: "正文", ...envelope }) }, randomUUID());
          const query = { box: "inbox" as const, limit: 1, id: key, ...filter };
          expect(repo.messageRows(project, "123", query)).toHaveLength(expected);
        }
        throw rollback;
      })).toThrow(rollback);
    } finally { repo.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 订阅按公开游标分页，空页确认、失败回滚和撤权独立于公开流`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), sender = randomUUID(), member = randomUUID();
    try {
      service.addProject(project, "订阅");
      const writer = service.addMember(sender), reader = service.addMember(member);
      service.grant(project, sender, "editor");
      service.grant(project, member, "reader");
      const name = "cart", feature = "购物车 🌱";
      const query = { project, name, limit: 1 };
      const subscription = { project, name, feature, action: "set", types: ["task", "memory", "record"], expectedRevision: 0 };
      const created = service.writeSubscription(reader, subscription);
      expect(created.after).toBeNull();
      expect(peer.subscriptions(writer, { project }).items).toEqual([]);
      service.publish(writer, { project, kind: "spec", key: feature, content: "规范", expectedRevision: 0 });
      service.taskWrite(writer, { project, key: feature, action: "create", title: "验收", expectedRevision: 0 });
      service.memoryWrite(writer, { project, scope: "feature", feature, key: "接口", content: "正文", source: "验收", expectedRevision: 0 });
      service.publish(writer, { project, kind: "progress", key: feature, content: "进度", expectedRevision: 0 });
      const brief = peer.brief(reader, { project, task: feature, query: "正文" });
      expect(brief.incompleteRules).toBe(false);
      expect(brief.items.filter(row => row.kind === "featureMemory")).toMatchObject([{ key: "接口", text: "正文" }]);
      expect(brief.items.map(row => row.text)).toEqual(expect.arrayContaining(["规范", "进度"]));
      const feed = peer.changes(reader, { project });
      expect(feed.items.map(row => row.type)).toEqual(["record", "task", "memory", "record"]);
      const first = peer.subscriptionEvents(reader, query);
      expect(first).toEqual({ name, revision: created.revision, after: null, items: [], nextCursor: feed.items[0].cursor, hasMore: true });
      const ack = { project, name, action: "ack", expectedRevision: first.revision, after: first.after, cursor: first.nextCursor };
      const publish = StagedFiles.prototype.publish;
      vi.spyOn(StagedFiles.prototype, "publish").mockImplementationOnce(function(this: StagedFiles) {
        publish.call(this);
        throw new Error("file conflict");
      });
      expect(() => peer.writeSubscription(reader, ack)).toThrow(expect.objectContaining({ code: "internal" }));
      expect(service.subscriptionEvents(reader, query)).toEqual(first);
      expect(recordArchives().filter(row => row.kind === "subscription")).toHaveLength(1);
      const next = service.writeSubscription(reader, ack);
      expect(() => peer.writeSubscription(reader, ack)).toThrow(expect.objectContaining({ code: "conflict" }));
      const rest = peer.subscriptionEvents(reader, { project, name });
      expect(rest).toEqual({ name, revision: next.revision, after: first.nextCursor,
        items: feed.items.slice(1), nextCursor: feed.nextCursor, hasMore: false });
      peer.writeSubscription(reader, { ...ack, expectedRevision: rest.revision, after: rest.after, cursor: rest.nextCursor });
      expect(service.subscriptionEvents(reader, query)).toMatchObject({ items: [], after: feed.nextCursor, hasMore: false });
      const records = recordArchives().filter(row => row.kind === "subscription").sort((a, b) => a.revision - b.revision);
      expect(records).toHaveLength(3);
      expect(records.map(row => JSON.parse(row.content)[0].after)).toEqual([null, first.nextCursor, feed.nextCursor]);
      expect(JSON.parse(records[2].content)).toEqual(service.subscriptions(reader, { project }).items);
      expect(service.changes(writer, { project })).toEqual(feed);
      expect(service.context(writer, { project }).items).toHaveLength(2);
      service.ungrant(project, member);
      for (const read of [() => peer.subscriptions(reader, { project }), () => peer.subscriptionEvents(reader, query),
        () => peer.writeSubscription(reader, ack)]) expect(read).toThrow(expect.objectContaining({ code: "forbidden" }));
    } finally { peer.close(); service.close(); }
  }, 30000);

  it.skipIf(skip)(`${kind} 公开单键按修订号取最新，保留历史、分页和撤权边界`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    const service = new TeamService(dir);
    const project = randomUUID(), other = randomUUID(), member = randomUUID(), reader = randomUUID();
    const key = " ?@member' 文🌱 ";
    try {
      const editor = service.addMember(member), token = service.addMember(reader);
      for (const id of [project, other]) {
        service.addProject(id, "单键查询");
        service.grant(id, member, "editor");
      }
      service.grant(project, reader, "reader");
      vi.useFakeTimers({ toFake: ["Date"] });
      const heads = [];
      for (const kind of ["spec", "decision", "progress", "handoff"] as const) {
        const query = { project, kind, key };
        vi.setSystemTime(new Date("2026-02-01"));
        const first = service.publish(editor, { ...query, expectedRevision: 0, content: "初版" });
        vi.setSystemTime(new Date("2026-01-01"));
        const last = service.publish(editor, { ...query, expectedRevision: 1, content: kind });
        heads.unshift(last);
        expect(service.history(token, query)).toEqual({ items: [last, first], nextOffset: null });
        expect(service.context(token, { ...query, offset: 1 })).toEqual({ items: [], nextOffset: null });
      }
      const record = { project, key, kind: "spec", expectedRevision: 0, content: "其他" } as const;
      service.publish(editor, { ...record, project: other });
      service.publish(editor, { ...record, key: key.trimEnd() });
      for (const head of heads) {
        expect(service.context(token, { project, kind: head.kind, key, limit: 1 })).toEqual({ items: [head], nextOffset: null });
      }
      expect(service.context(token, { project, key, limit: 2 })).toEqual({ items: heads.slice(0, 2), nextOffset: 2 });
      const query = { project, key, kind: "spec" } as const;
      expect(service.context(token, { ...query, key: "missing" })).toEqual({ items: [], nextOffset: null });
      expect(() => service.context(token, { ...query, project: other })).toThrow(expect.objectContaining({ code: "forbidden" }));
      service.ungrant(project, reader);
      expect(() => service.context(token, query)).toThrow(expect.objectContaining({ code: "forbidden" }));
    } finally {
      vi.useRealTimers();
      service.close();
    }
  }, 30000);

  it.skipIf(skip)(`${kind} 经验草稿隔离、跨连接审核、状态过滤与双写审计`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    expect(teamDatabaseConfig()?.kind ?? "sqlite").toBe(kind);
    const service = new TeamService(dir), peer = new TeamService(dir);
    const project = randomUUID(), member = randomUUID(), reader = randomUUID();
    const archives = (folder: "records" | "audit") => readdirSync(join(dir, folder)).map(file =>
      JSON.parse(readFileSync(join(dir, folder, file), "utf8")));
    try {
      service.addProject(project, "经验治理");
      const token = service.addMember(member), other = service.addMember(reader);
      service.grant(project, member, "editor");
      service.grant(project, reader, "reader");
      const admin = service.adminRotate();
      const list = (status?: string) => peer.adminGovernance(admin, { project, action: "list", status });
      expect(list()).toMatchObject({ policy: { enabled: false, revision: 0 }, items: [] });
      const task = { project, key: "联调 ?@key' 🌱" };
      service.taskWrite(token, { ...task, action: "create", expectedRevision: 0, title: "验证发布" });
      const claimed = service.taskWrite(token, { ...task, action: "claim", expectedRevision: 1, session: "client" });
      service.adminGovernance(admin, { project, action: "policy", enabled: true, ttlDays: 60, expectedRevision: 0 });
      const after = peer.start(other, { project }).changeCursor;
      const draft = { category: "practice", title: "回归 café", content: '核对 "École" 🌱', source: "docs/check.md" } as const;
      const { key, revision } = service.capture(token, {
        project, task: task.key, expectedRevision: claimed.revision, lease: claimed.lease!, draft,
      });
      expect(revision).toBe(1);
      expect(list("pending")).toMatchObject({
        policy: { enabled: true, ttlDays: 60, revision: 1 }, items: [{ ...draft, key, revision, status: "pending" }],
      });
      expect(peer.adminWorkbench(admin, { project }).pending.experiences).toBe(1);
      expect(list("published")).toMatchObject({ items: [] });
      expect(peer.experiences(other, { project }).items).toEqual([]);
      expect(peer.context(other, { project }).items).toEqual([]);
      expect(peer.changes(other, { project, after }).items).toEqual([]);
      expect(peer.start(other, { project }).changeCursor).toBe(after);

      const review = { project, action: "review", decision: "publish", key, expectedRevision: revision, reason: "已复核" };
      peer.adminGovernance(admin, review);
      expect(service.adminWorkbench(admin, { project }).pending.experiences).toBe(0);
      expect(() => service.adminGovernance(admin, review)).toThrow(expect.objectContaining({ code: "conflict" }));
      expect(list("pending")).toMatchObject({ items: [] });
      expect(list("published")).toMatchObject({ items: [{ key, revision: 2, status: "published" }] });
      expect(service.experiences(other, { project }).items).toMatchObject([{ ...draft, key, revision: 2 }]);

      const records = archives("records").filter(row => row.key === key).sort((a, b) => a.revision - b.revision);
      expect(records.map(row => [row.revision, JSON.parse(row.content).status])).toEqual([[1, "pending"], [2, "published"]]);
      const audit = peer.adminOverview(admin, { project }).audit.items;
      expect(audit.filter(row => row.target === key)).toMatchObject([
        { actor: "@admin", revision: 2 }, { actor: member, revision: 1 },
      ]);
      expect(archives("audit").filter(row => row.project === project).sort((a, b) => b.id - a.id)).toEqual(audit);
      const files = JSON.stringify([records, audit]);
      expect(files).not.toContain(claimed.lease);
      expect(JSON.stringify(audit)).not.toContain(draft.title);
      service.adminRevoke();
    } finally {
      peer.close();
      service.close();
    }
  }, 30000);

  it.skipIf(skip)(`${kind} 跨连接范围冲突、知识导入与退役、规范提案及版本化完成审核`, () => {
    if (raw) vi.stubEnv("TWIG_TEAM_DATABASE_URL", raw);
    expect(teamDatabaseConfig()?.kind ?? "sqlite").toBe(kind);
    const service = new TeamService(dir);
    const peer = new TeamService(dir);
    const project = randomUUID(), member = randomUUID();
    const error = (code: string) => expect.objectContaining({ name: "TeamError", code });
    try {
      service.addProject(project, "合成场景");
      const token = service.addMember(member);
      service.grant(project, member, "editor");
      const admin = service.adminRotate();
      const manage = (input: Record<string, unknown>) => service.adminLibrary(admin, { project, ...input });
      const policy = { action: "policy", requireScope: true, requireReview: true,
        repositories: ["app"], standard: "先测试", overrides: [{ repo: "app", standard: "检查页面" }] };
      const legacy = { project, key: "legacy" };
      service.taskWrite(token, { ...legacy, action: "create", expectedRevision: 0, title: "旧任务" });
      const active = peer.taskWrite(token, { ...legacy, action: "claim", expectedRevision: 1, session: "old" });
      expect(() => manage({ ...policy, expectedRevision: 0 })).toThrow(error("scope_required"));
      expect(peer.knowledge(token, { project }).policy.revision).toBe(0);
      expect(existsSync(join(dir, "records"))).toBe(false);
      peer.taskWrite(token, { ...legacy, action: "release", expectedRevision: 2, lease: active.lease });
      manage({ ...policy, expectedRevision: 0 });
      const item = { kind: "api", repo: "app", source: "docs/cart.md", title: "购物车 · café", summary: 'ListItems 🌱 GET "École"' };
      expect(manage({ action: "compare", items: [item] })).toMatchObject([{ expectedRevision: 0 }]);
      manage({ action: "import", confirmed: true, items: [{ ...item, expectedRevision: 0 }] });
      const page = peer.knowledge(token, { project, kind: item.kind, repo: item.repo, query: "listitems" });
      expect(page.items).toMatchObject([{ ...item, revision: 1 }]);
      expect(peer.knowledge(token, { project, query: 'get "école"' }).items).toEqual(page.items);
      expect(peer.knowledge(token, { project, query: "CAFÉ" }).items).toEqual(page.items);
      expect(peer.knowledge(token, { project, query: "CAFE" }).items).toEqual([]);
      expect(peer.knowledge(token, { project, query: "summary" }).items).toEqual([]);
      expect(page.policy).toMatchObject({ requireScope: true, requireReview: true, revision: 1 });
      const spec = { project, key: "流程", content: "先验收再完成", expectedRevision: 0 };
      expect(() => peer.publish(token, { ...spec, kind: "spec" })).toThrow(error("review_required"));
      const proposal = peer.propose(token, spec);
      expect(service.context(token, { project }).items).toEqual([]);
      expect(manage({ action: "list" })).toMatchObject({ proposals: [proposal] });
      manage({ action: "review", policyRevision: 1, key: proposal.key, expectedRevision: proposal.revision, approve: true });
      expect(peer.context(token, { project }).items).toMatchObject([{ kind: "spec", content: spec.content, author: member }]);

      const task = { project, key: "购物车" };
      const create = { ...task, action: "create", expectedRevision: 0, title: "联调" } as const;
      service.taskWrite(token, create);
      service.taskWrite(token, { ...create, key: "other" });
      const claim = { ...task, action: "claim", session: "client", expectedRevision: 1 } as const;
      expect(peer.taskCheck(token, task).canClaim).toBe(false);
      expect(() => peer.taskWrite(token, claim)).toThrow(error("scope_required"));
      const scope = ["app/购物车/src"];
      const { lease } = service.taskWrite(token, { ...claim, scope });
      const other = { ...claim, key: "other", scope: ["app/购物车/SRC/view.ts"] };
      expect(peer.taskCheck(token, { project, key: other.key, scope: other.scope }).conflicts)
        .toMatchObject([{ key: task.key, owner: member, path: scope[0] }]);
      expect(() => peer.taskWrite(token, other)).toThrow(error("conflict"));
      const progress = peer.taskWrite(token, { ...task, action: "progress", lease, expectedRevision: 2, progress: "已测" });
      const complete = { ...task, action: "complete", lease, expectedRevision: progress.revision } as const;
      expect(() => service.taskWrite(token, complete)).toThrow(error("review_required"));
      const { specStamp } = manage({ action: "list" }) as { specStamp: string };
      expect(specStamp).toHaveLength(64);
      const gate = { action: "gate", key: task.key, specStamp, approve: true, evidence: "验收通过", taskRevision: progress.revision };
      const view = () => peer.adminWorkbench(admin, { project, q: " 联调 " });
      expect(view()).toMatchObject({ total: 2, counts: { review: 1, todo: 2 }, pending: { proposals: 0 } });
      manage({ ...gate, policyRevision: 1, expectedRevision: 0 });
      expect(view().counts.active).toBe(1);
      manage({ ...policy, standard: "新版要求", expectedRevision: 1 });
      expect(view().items[0]).toMatchObject({ stage: "review", gate: { revision: 1 } });
      expect(() => peer.taskWrite(token, complete)).toThrow(error("review_required"));
      manage({ ...gate, policyRevision: 2, expectedRevision: 1 });
      expect(peer.taskWrite(token, complete).state).toBe("done");
      expect(service.taskWrite(token, other).scope).toEqual(other.scope);
      manage({ action: "retire", key: page.items[0].key, expectedRevision: 1 });
      expect(peer.knowledge(token, { project }).items).toEqual([]);
      expect(peer.knowledge(token, { project, query: "listitems" }).items).toEqual([]);

      const archives = (folder: string) => readdirSync(join(dir, folder)).map(file =>
        JSON.parse(readFileSync(join(dir, folder, file), "utf8")));
      expect(archives("records").map(r => r.kind).sort()).toEqual([
        "gate", "gate", "knowledge", "knowledge", "policy", "policy", "proposal", "proposal", "spec",
      ]);
      expect(archives("tasks").sort((a, b) => a.cursor - b.cursor)).toEqual(peer.taskEvents(token, { project }).items);
      expect(existsSync(join(dir, "team.db"))).toBe(kind === "sqlite");
      expect(view().counts.ready).toBe(1);
      const { snapshot } = service.adminDelivery(admin, task);
      service.adminDelivery(admin, { ...task, action: "confirm", expectedRevision: 0, snapshot, note: "通过" });
      expect(view().counts.confirmed).toBe(1);
      expect(peer.delivery(token, task)).toMatchObject({ status: "confirmed", revision: 1 });
      service.revoke(member);
      service.adminRevoke();
    } finally {
      peer.close();
      service.close();
    }
  }, 30000);
}

it.skipIf(!process.env.TWIG_TEST_POSTGRESQL_URL || process.env.TWIG_TEST_DISPOSABLE !== "1")(
  "PostgreSQL 缺少 Unicode 排序规则时只搜索有效知识，跨批匹配后再分页", () => {
    vi.stubEnv("TWIG_TEAM_DATABASE_URL", process.env.TWIG_TEST_POSTGRESQL_URL);
    // 仅屏蔽服务端的排序规则列表，所有数据读写仍走真实 PG。
    const execute = TeamConnection.prototype.execute;
    let probes = 0;
    vi.spyOn(TeamConnection.prototype, "execute").mockImplementation(function(this: TeamConnection, sql, values, timeout) {
      if (sql.includes("FROM pg_catalog.pg_collation")) {
        probes++;
        return { rows: [], changes: 0, lastInsertRowid: 0 };
      }
      return execute.call(this, sql, values, timeout);
    });
    const service = new TeamService(dir);
    const project = randomUUID(), member = randomUUID();
    try {
      service.addProject(project, "知识检索");
      const admin = service.adminRotate(), token = service.addMember(member);
      service.grant(project, member, "editor");
      service.publish(token, { project, key: "流程", kind: "spec", content: "École", expectedRevision: 0 });
      const items = Array.from({ length: 132 }, (_, i) => ({
        repo: "app", kind: "api", source: "api.md", title: String(i), expectedRevision: 0,
        summary: i === 0 || i >= 130 ? "École" : "无关",
      }));
      for (let i = 0; i < items.length; i += 50) {
        service.adminLibrary(admin, { project, action: "import", confirmed: true, items: items.slice(i, i + 50) });
      }
      expect(readdirSync(join(dir, "records"))).toHaveLength(items.length + 1);
      expect(probes).toBe(0);
      const query = { project, query: "éCOLE", limit: 1 };
      const first = service.knowledge(token, query);
      expect(first).toMatchObject({ items: [{ title: "131" }], nextOffset: 1 });
      service.adminLibrary(admin, { project, action: "retire", key: first.items[0].key, expectedRevision: 1 });
      expect(service.knowledge(token, query)).toMatchObject({ items: [{ title: "130" }], nextOffset: 1 });
      expect(service.knowledge(token, { ...query, offset: 1 })).toMatchObject({ items: [{ title: "0" }], nextOffset: null });
      expect(service.knowledge(token, { ...query, query: "summary" }).items).toEqual([]);
      expect(probes).toBe(1);
    } finally { service.close(); }
  }, 30000);

it("缺失授权表的 v5 迁移在首次打开即失败并回退版本及新对象", () => {
  const file = join(dir, "team.db");
  new TeamRepositories(file).close();
  const old = new Database(file);
  try {
    old.exec("DROP TABLE team_grants; DROP TABLE team_integrations; DROP TRIGGER team_record_change;" +
      "DROP TRIGGER team_memory_change; DROP TRIGGER team_task_change; DROP TABLE team_changes; PRAGMA user_version=5");
    expect(() => new TeamRepositories(file)).toThrow(/结构不完整/);
    expect(old.pragma("user_version", { simple: true })).toBe(5);
    expect(old.prepare("SELECT name FROM sqlite_schema WHERE name IN ('team_changes','team_integrations')").all()).toEqual([]);
  } finally { old.close(); }
});

for (const kind of ["mysql", "postgresql"] as const) {
  const url = process.env[kind === "mysql" ? "TWIG_TEST_MYSQL_URL" : "TWIG_TEST_POSTGRESQL_URL"];
  const test = it.skipIf(!url || process.env.TWIG_TEST_DISPOSABLE !== "1");

  test(kind + " 提交丢应答后重连核对公有和私有档案，离线时保留清单供重启恢复", () => {
    vi.stubEnv("TWIG_TEAM_DATABASE_URL", url);
    const project = randomUUID(), one = randomUUID(), two = randomUUID();
    const home = join(dir, "home");
    let service = new TeamService(home);
    try {
      service.addProject(project, project);
      const token = service.addMember(one), peer = service.addMember(two);
      service.grant(project, one, "editor");
      service.grant(project, two, "editor");
      const execute = TeamConnection.prototype.execute;
      let fail: "before" | "after" | "offline" | undefined, offline = false;
      vi.spyOn(TeamConnection.prototype, "execute").mockImplementation(function(this: TeamConnection, sql, params, timeout) {
        if (offline) throw new Error("unreachable");
        if (sql === "COMMIT" && fail) {
          if (fail !== "before") execute.call(this, sql, params, timeout);
          offline = fail === "offline";
          fail = undefined;
          throw new Error("connection lost");
        }
        return execute.call(this, sql, params, timeout);
      });
      const files = () => readdirSync(home, { recursive: true }).filter(name => String(name).endsWith(".json")).sort();
      const markers = () => readdirSync(home).filter(name => name.startsWith(".twig-commit-"));
      const record = { project, key: "a", kind: "progress", content: "first", expectedRevision: 0 } as const;
      const msg = { project, content: "private", requestId: "one", to: two };
      renameSync(home, home + "-old");
      mkdirSync(home);
      expect(() => service.publish(token, record)).toThrow(/存储/);
      expect(() => service.sendMessage(token, msg)).toThrow(/存储/);
      expect(readdirSync(home)).toEqual([]);
      rmSync(home, { recursive: true });
      renameSync(home + "-old", home);
      expect(files()).toHaveLength(5);
      for (const attempt of [() => service.publish(token, record), () => service.sendMessage(token, msg)]) {
        fail = "before";
        expect(attempt).toThrow(/存储/);
        expect(files()).toHaveLength(5);
        expect(markers()).toEqual([]);
      }
      fail = "after";
      const first = service.publish(token, record);
      expect(files()).toHaveLength(7);
      expect(service.context(peer, { project }).items).toEqual([first]);
      fail = "after";
      service.sendMessage(token, msg);
      expect(files()).toHaveLength(9);
      expect(service.inboxStatus(peer, { project }).unread).toBe(1);
      expect(markers()).toEqual([]);
      fail = "offline";
      expect(() => service.publish(token, { ...record, expectedRevision: 1 })).toThrow(/存储/);
      expect(markers()).toHaveLength(1);
      const before = files();
      expect(before).toHaveLength(11);
      service.close();
      offline = false;
      service = new TeamService(home);
      expect(markers()).toEqual([]);
      expect(files()).toEqual(before);
      expect(service.history(peer, { project, key: record.key, kind: record.kind }).items).toHaveLength(2);
      const archives = readdirSync(join(home, "records")).map(name => JSON.parse(readFileSync(join(home, "records", name), "utf8")));
      expect(archives.map(row => row.kind).sort()).toEqual(["message", "progress", "progress", "unread"]);
    } finally { service.close(); }
  }, 30000);

  test(kind + " 大量待交接任务撤权按批次写入，模拟每次往返 50 ms", () => {
    vi.stubEnv("TWIG_TEAM_DATABASE_URL", url);
    const project = randomUUID(), owner = randomUUID(), member = randomUUID();
    const service = new TeamService(dir);
    const db = new TeamRepositories(teamDatabaseConfig()!);
    try {
      service.addProject(project, project);
      const token = service.addMember(owner), recipient = service.addMember(member);
      service.grant(project, owner, "editor");
      service.grant(project, member, "editor");
      const count = 130;
      for (let i = 0; i < count; i++) {
        const task = { project, key: String(i) };
        service.taskWrite(token, { ...task, action: "create", expectedRevision: 0, title: task.key });
        const { lease } = service.taskWrite(token, { ...task, action: "claim", session: "a", expectedRevision: 1 });
        service.taskWrite(token, { ...task, action: "handoff", lease, to: member, progress: "ready", expectedRevision: 2 });
      }
      const execute = TeamConnection.prototype.execute, timer = new Int32Array(new SharedArrayBuffer(4));
      const spy = vi.spyOn(TeamConnection.prototype, "execute").mockImplementation(function(this: TeamConnection, sql, params, timeout) {
        const result = execute.call(this, sql, params, timeout);
        Atomics.wait(timer, 0, 0, 50);
        return result;
      });
      service.revoke(member);
      expect(spy.mock.calls.length).toBeLessThan(32);
      spy.mockRestore();
      expect(service.authenticate(recipient)).toBeNull();
      const events = db.taskEvents(project, count * 3, count + 1);
      expect(events.map(row => row.cursor)).toEqual(Array.from({ length: count }, (_, i) => count * 3 + i + 1));
      expect(events.every(row => row.action === "release" && row.state === "todo")).toBe(true);
      expect(db.taskHeads({ project }, 0, count).every(row => !row.assigned && row.event.revision === 4)).toBe(true);
      const audit = db.audit({ project }, count + 1).filter(row => row.action === "task.release");
      expect(audit).toHaveLength(count);
      const read = (folder: string) => readdirSync(join(dir, folder)).map(file =>
        JSON.parse(readFileSync(join(dir, folder, file), "utf8")));
      expect(read("audit").filter(row => row.action === "task.release").sort((a, b) => b.id - a.id)).toEqual(audit);
      expect(read("tasks").filter(row => row.action === "release").sort((a, b) => a.cursor - b.cursor)).toEqual(events);
      expect(db.changes(project, null, count * 4 + 1)?.filter(row => row.type === "task" && row.action === "release"))
        .toHaveLength(count);
    } finally { db.close(); service.close(); }
  }, 90000);
}
