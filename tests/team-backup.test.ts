import { spawnSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backupTeam, restoreTeam, verifyTeamBackup } from "../src/services/teamBackup.js";
import { TeamService } from "../src/services/teamService.js";

const project = "orchard", member = "agent";
const record = { project, key: "v1", kind: "spec", expectedRevision: 0, content: "中文\n🌱" } as const;
let root: string, home: string, backup: string, target: string, service: TeamService, token: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "twig-team-backup-")));
  home = join(root, "home");
  backup = join(root, "backup");
  target = join(root, "target");
  vi.stubEnv("TWIG_HOME", join(root, "personal"));
  vi.stubEnv("TWIG_TEAM_HOME", home);
  service = new TeamService(home);
  service.addProject(project, "果园");
  token = service.addMember(member);
  service.grant(project, member, "editor");
  service.publish(token, record);
});

afterEach(() => {
  service.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function first(dir: string, folder = "records") {
  const path = join(dir, folder);
  return join(path, readdirSync(path)[0]);
}

it("恢复五类追加档案、权限限制、审计、任务、邀请和集成密文，凭据与主密钥不进备份或输出", async () => {
  const master = Buffer.alloc(32, 12).toString("base64url");
  const secret = "fake-integration-secret";
  vi.stubEnv("TWIG_TEAM_MASTER_KEY", master);
  const admin = service.adminRotate();
  await service.adminIntegration(admin, { action: "secret.create", name: "测试", platform: "测试", type: "token", value: secret });
  const invitation = service.inviteCreate({ project, member: "other", role: "reader", ttlMinutes: 20 });
  const key = "orchard-task";
  service.taskWrite(token, { project, key, title: key, action: "create", expectedRevision: 0 });
  const claimed = service.taskWrite(token, { project, key, session: "session", action: "claim", expectedRevision: 1 });
  const memory = { project, key, scope: "personal" as const };
  service.memoryWrite(token, { ...memory, content: "个人", source: "记录", expiresAt: "2020-01-01T00:00:00Z", expectedRevision: 0 });
  service.memoryWrite(token, { ...memory, invalidate: true, reason: "作废", expectedRevision: 1 });
  service.hostPermissions({ project, member, action: "update", denied: ["records"], expectedRevision: 0 });
  const access = service.access();
  const audit = service.adminOverview(admin, {}).audit;
  const start = service.start(token, { project });
  service.close();
  vi.stubEnv("TWIG_TEAM_MASTER_KEY", undefined);
  writeFileSync(join(home, "vault.key"), master);

  const result = backupTeam(home, backup);
  const { sha256 } = result;
  expect(sha256).toBe(hash("sha256", readFileSync(join(backup, "manifest.json"))));
  expect(verifyTeamBackup(backup, sha256)).toMatchObject({ credentials: 1, sha256 });
  expect(restoreTeam(backup, target, { sha256, dryRun: true })).toMatchObject({ dryRun: true, sha256 });
  expect(existsSync(target)).toBe(false);
  expect(restoreTeam(backup, target, { sha256 })).toMatchObject({ dryRun: false, sha256 });
  expect(readdirSync(target).sort()).toEqual(["audit", "invitations", "memories", "records", "tasks", "team.db"]);
  expect(existsSync(join(backup, "vault.key"))).toBe(false);
  expect(existsSync(join(root, "personal"))).toBe(false);
  for (const path of readdirSync(backup, { recursive: true, encoding: "utf8" })) {
    const file = join(backup, path);
    const stat = lstatSync(file);
    expect(stat.mode & 0o077).toBe(0);
    if (!stat.isFile()) continue;
    const bytes = readFileSync(file);
    for (const value of [secret, master, admin, token, invitation.code, claimed.lease!]) {
      expect(bytes.includes(value)).toBe(false);
      expect(JSON.stringify(result)).not.toContain(value);
    }
    if (path === "manifest.json") continue;
    expect(bytes.equals(readFileSync(join(home, path)))).toBe(true);
    expect(bytes.equals(readFileSync(join(target, path)))).toBe(true);
  }
  const restored = new TeamService(target);
  try {
    expect(restored.access()).toEqual(access);
    expect(restored.adminOverview(admin, {}).audit).toEqual(audit);
    expect(restored.start(token, { project })).toMatchObject({ changeCursor: start.changeCursor,
      permissions: { denied: ["records"], revision: 1 } });
    expect(() => restored.publish(token, { ...record, expectedRevision: 1 })).toThrow(expect.objectContaining({ code: "forbidden" }));
    expect(restored.invitePreview(invitation.code).id).toBe(invitation.id);
    expect(restored.memoryHistory(token, memory).items.map(row => row.status)).toEqual(["invalidated", "expired"]);
    expect(await restored.adminIntegration(admin, { action: "list" })).toMatchObject({ vault: "locked" });
    vi.stubEnv("TWIG_TEAM_MASTER_KEY", master);
    expect(await restored.adminIntegration(admin, { action: "list" })).toMatchObject({ vault: "ready" });
    expect(restored.taskWrite(token, { project, key, action: "complete", expectedRevision: 2, lease: claimed.lease }))
      .toMatchObject({ state: "done" });
    expect(verifyTeamBackup(backup).sha256).toBe(sha256);
  } finally { restored.close(); }
});

it.each(["manifest", "database", "wrong database", "missing", "tamper", "extra", "link", "hardlink", "sidecar", "unexpected"])(
  "损坏备份被拒，校验、预演、恢复均不留半成品 (%s)", fault => {
    service.close();
    backupTeam(home, backup);
    const file = first(backup);
    const db = join(backup, "team.db");
    const manifest = join(backup, "manifest.json");
    switch (fault) {
      case "manifest": writeFileSync(manifest, '{"path":"../../escape"}'); break;
      case "database": writeFileSync(db, "invalid"); break;
      case "wrong database": {
        const peer = new TeamService(backup);
        peer.rotate(member);
        peer.close();
        break;
      }
      case "missing": unlinkSync(file); break;
      case "tamper": writeFileSync(file, JSON.stringify({ ...record, content: "other" }) + "\n"); break;
      case "extra": writeFileSync(join(backup, "records", randomUUID() + ".json"), "{}"); break;
      case "link": unlinkSync(file); symlinkSync(first(home), file); break;
      case "hardlink": linkSync(file, join(root, "link")); break;
      case "sidecar": symlinkSync(db, db + "-journal"); break;
      case "unexpected": writeFileSync(join(backup, ".env"), "private"); break;
    }
    const before = readdirSync(root).sort();
    expect(() => verifyTeamBackup(backup)).toThrow();
    expect(() => restoreTeam(backup, target, { dryRun: true })).toThrow();
    expect(() => restoreTeam(backup, target)).toThrow();
    expect(readdirSync(root).sort()).toEqual(before);
  });

it("拒绝目录嵌套、链接、空目标、覆盖及摘要不匹配，保留原有数据", () => {
  service.close();
  symlinkSync(root, join(root, "alias"));
  for (const path of [home, join(home, "copy"), join(root, "alias", "copy"), home + "/../copy"]) {
    expect(() => backupTeam(home, path)).toThrow();
  }
  const { sha256 } = backupTeam(home, backup);
  expect(() => backupTeam(home, backup)).toThrow();
  expect(() => restoreTeam(backup, target, { sha256: "0".repeat(64) })).toThrow("SHA-256");
  expect(() => restoreTeam(backup, join(backup, "copy"))).toThrow();
  expect(() => restoreTeam(backup, home)).toThrow();
  mkdirSync(target);
  expect(() => restoreTeam(backup, target)).toThrow();
  expect(readdirSync(target)).toEqual([]);
  expect(verifyTeamBackup(backup, sha256)).toMatchObject({ sha256 });
});

it("源库正写入、结构不完整或有遗留日志时拒绝备份，不建空库，不改源库", () => {
  service.close();
  expect(() => backupTeam(target, backup)).toThrow();
  const path = join(home, "team.db");
  const db = new Database(path);
  try {
    db.transaction(() => expect(() => backupTeam(home, backup)).toThrow()).immediate();
    const before = readFileSync(path);
    symlinkSync(path, path + "-wal");
    expect(() => backupTeam(home, backup)).toThrow();
    unlinkSync(path + "-wal");
    expect(readFileSync(path).equals(before)).toBe(true);
    db.exec("DROP TRIGGER team_record_change");
    expect(() => backupTeam(home, backup)).toThrow();
    expect(readdirSync(root)).toEqual(["home"]);
  } finally { db.close(); }
});

it("快照期间其他连接拿不到写锁，发布时并发创建的空目标也不覆盖", () => {
  service.close();
  const serialize = Database.prototype.serialize;
  const peer = new Database(join(home, "team.db"), { timeout: 0 });
  let locked = false;
  vi.spyOn(Database.prototype, "serialize").mockImplementationOnce(function(this: Database.Database) {
    try { peer.transaction(() => {}).immediate(); }
    catch (err) { locked = err instanceof Database.SqliteError && err.code === "SQLITE_BUSY"; }
    mkdirSync(backup);
    return serialize.call(this);
  });
  try {
    expect(() => backupTeam(home, backup)).toThrow();
    expect(locked).toBe(true);
    expect(readdirSync(backup)).toEqual([]);
    expect(readdirSync(root).sort()).toEqual(["backup", "home"]);
  } finally { peer.close(); }
});

it("源档案被替换、丢失或混入无关文件时拒绝备份，不回显内容", () => {
  service.close();
  const path = first(home);
  const data = JSON.parse(readFileSync(path, "utf8"));
  const exposed = "private-value";
  writeFileSync(path, JSON.stringify({ ...data, content: exposed }) + "\n");
  expect(() => backupTeam(home, backup)).toThrow("档案与数据库内容不一致");
  unlinkSync(path);
  expect(() => backupTeam(home, backup)).toThrow();
  writeFileSync(join(home, "records", exposed), exposed);
  expect(() => backupTeam(home, backup)).toThrow(/^((?!private-value).)*$/);
  expect(readdirSync(root)).toEqual(["home"]);
});

it.each(["TWIG_TEAM_DATABASE_URL", "TWIG_TEAM_DATABASE_URL_FILE"])("检测 %s 即拒绝 SQLite 流程，不读取或回显凭据", key => {
  service.close();
  vi.stubEnv(key, "postgresql://admin:private-value@localhost/test");
  for (const action of [() => backupTeam(home, backup), () => verifyTeamBackup(backup), () => restoreTeam(backup, target)]) {
    expect(action).toThrow(/^外部团队库.*pg_dump.*mysqldump.*TEAM-BACKUP.md$/);
  }
  expect(readdirSync(root)).toEqual(["home"]);
});

it("主机 CLI 支持 TWIG_TEAM_HOME、显式目录优先及只读预演", () => {
  service.close();
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "team", ...args], {
      encoding: "utf8", timeout: 10000, env: { ...process.env, HOME: root },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(token);
    return JSON.parse(result.stdout);
  };
  const { sha256 } = cli("backup", "--output", backup);
  expect(cli("verify", "--input", backup, "--sha256", sha256)).toMatchObject({ sha256 });
  expect(cli("--data-dir", target, "restore", "--input", backup, "--dry-run")).toMatchObject({ dryRun: true, sha256 });
  expect(existsSync(target)).toBe(false);
  expect(cli("--data-dir", target, "restore", "--input", backup)).toMatchObject({ dryRun: false, sha256 });
  expect(readFileSync(join(target, "team.db")).equals(readFileSync(join(home, "team.db")))).toBe(true);
}, 45000);

it("保留 SQLite ANALYZE 统计表与撤权后已清理指派的过期任务", () => {
  const task = { project, key: "expired" };
  service.taskWrite(token, { ...task, title: task.key, action: "create", expectedRevision: 0 });
  service.taskWrite(token, { ...task, action: "claim", session: "session", ttlSeconds: 30, expectedRevision: 1 });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 31_000);
    service.ungrant(project, member);
    service.grant(project, member, "editor");
  } finally { vi.useRealTimers(); }
  service.close();
  const db = new Database(join(home, "team.db"));
  try { db.exec("ANALYZE"); } finally { db.close(); }
  const { sha256 } = backupTeam(home, backup);
  expect(verifyTeamBackup(backup, sha256).sha256).toBe(sha256);
  restoreTeam(backup, target, { sha256 });
  const restored = new TeamService(target);
  try {
    expect(restored.taskList(token, task).items[0]).toMatchObject({ state: "todo", revision: 2 });
  } finally { restored.close(); }
});

it.each([
  "DELETE FROM team_tasks",
  "UPDATE team_tasks SET cursor=1, assignee=NULL, lease_hash=NULL",
  "UPDATE team_task_events SET key='wrong' WHERE revision=2",
  "UPDATE team_tasks SET assignee=NULL",
  "UPDATE team_tasks SET done=1",
])("拒绝外键仍有效但任务与事件快照不一致的源库 (%s)", statement => {
  const task = { project, key: "open" };
  service.taskWrite(token, { ...task, title: task.key, action: "create", expectedRevision: 0 });
  service.taskWrite(token, { ...task, action: "claim", session: "session", expectedRevision: 1 });
  service.close();
  const db = new Database(join(home, "team.db"));
  try {
    db.exec(statement);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
  expect(() => backupTeam(home, backup)).toThrow();
  expect(readdirSync(root)).toEqual(["home"]);
});

it.each(["missing", "wrong"])("按项目验证任务依赖，拒绝恢复后会提前解除阻塞的快照 (%s)", fault => {
  service.addProject("other", "同名任务");
  service.grant("other", member, "editor");
  for (const id of [project, "other"]) {
    const create = { project: id, title: "任务", action: "create", expectedRevision: 0 } as const;
    for (const key of ["a", "b", "c"]) service.taskWrite(token, { ...create, key });
    service.taskWrite(token, { ...create, key: "next", dependsOn: id === project ? ["b", "a"] : ["c"] });
  }
  service.close();
  const { sha256 } = backupTeam(home, backup);
  expect(verifyTeamBackup(backup, sha256).sha256).toBe(sha256);
  const db = new Database(join(home, "team.db"));
  try {
    if (fault === "missing") db.exec("DELETE FROM team_task_dependencies WHERE project='other'");
    else db.exec("UPDATE team_task_dependencies SET dependency='a' WHERE project='other'");
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
  expect(() => backupTeam(home, target)).toThrow();
  expect(existsSync(target)).toBe(false);
});

it("停服恢复后可读功能档案的六份文档及历史，并从原版本继续追加", () => {
  const feature = { project, key: "采摘" };
  const original = service.archiveWrite(token, { ...feature, title: "采摘记录", expectedRevision: 0 });
  const latest = service.archiveWrite(token, { ...feature, documents: { sessions: "# 交接\n已核对 🍎" }, expectedRevision: 1 });
  const index = service.archiveIndex(token, { project });
  service.close();
  const { sha256 } = backupTeam(home, backup);
  restoreTeam(backup, target, { sha256 });
  service = new TeamService(target);
  expect(service.archiveIndex(token, { project })).toEqual(index);
  expect(service.archiveRead(token, { ...feature, revision: 1 })).toEqual(original);
  expect(service.archiveRead(token, feature)).toEqual(latest);
  const checklist = "- [x] 核对采摘明细";
  const continued = service.archiveWrite(token, { ...feature, documents: { checklist }, expectedRevision: 2 });
  expect(continued).toMatchObject({ revision: 3, documents: { ...latest.documents, checklist } });
  expect(service.archiveRead(token, { ...feature, revision: 2 })).toEqual(latest);
  expect(readdirSync(join(target, "records"))).toHaveLength(4);
  expect(verifyTeamBackup(backup, sha256).sha256).toBe(sha256);
});

it("恢复后保留交付决定和审计，成员仍无法读取管理员备注", () => {
  const admin = service.adminRotate();
  const task = { project, key: "deploy" };
  service.taskWrite(token, { ...task, title: "交付演练", action: "create", expectedRevision: 0 });
  const { lease } = service.taskWrite(token, { ...task, session: "agent", action: "claim", expectedRevision: 1 });
  service.taskWrite(token, { ...task, action: "complete", progress: "通过", lease, expectedRevision: 2 });
  const { snapshot } = service.adminDelivery(admin, task);
  const note = "内部交付说明";
  service.adminDelivery(admin, { ...task, action: "confirm", snapshot, expectedRevision: 0, note });
  service.close();
  const { sha256 } = backupTeam(home, backup);
  restoreTeam(backup, target, { sha256 });
  service = new TeamService(target);
  expect(service.adminWorkbench(admin, { project }).counts.confirmed).toBe(1);
  expect(service.adminDelivery(admin, task)).toMatchObject({ revision: 1, snapshot, history: [{ note }] });
  expect(JSON.stringify(service.delivery(token, task))).not.toContain(note);
  expect(JSON.stringify(service.adminReports(admin, { project }))).toContain("delivery.confirm");
});

it.each(["record", "memory", "personal", "private", "invitation"])("备份拒绝来源不一致的变更或缺失创建事件 %s", mode => {
  service.addProject("other", "另一个项目");
  service.memoryWrite(token, { project, key: "m", scope: "project", source: "docs", content: "one", expectedRevision: 0 });
  service.memoryWrite(token, { project, key: "m", scope: "personal", source: "docs", content: "two", expectedRevision: 0 });
  service.hostPermissions({ project, member, action: "update", denied: ["records"], expectedRevision: 0 });
  service.inviteCreate({ project, member: "new", role: "reader", ttlMinutes: 10 });
  const db = new Database(join(home, "team.db"));
  try {
    if (mode === "invitation") {
      db.exec("DELETE FROM team_invitation_events WHERE action='create'");
      unlinkSync(first(home, "invitations"));
    } else if (mode === "private") {
      db.exec("UPDATE team_changes SET record_id=(SELECT id FROM team_records WHERE kind='permissions') WHERE record_id IS NOT NULL");
    } else if (mode === "personal") {
      db.exec("UPDATE team_changes SET memory_id=(SELECT id FROM team_memories WHERE scope='personal') WHERE memory_id IS NOT NULL");
    } else db.exec("UPDATE team_changes SET project='other' WHERE " + mode + "_id IS NOT NULL");
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { db.close(); }
  expect(() => backupTeam(home, backup)).toThrow();
  expect(existsSync(backup)).toBe(false);
});
