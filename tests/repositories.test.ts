import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, openMemoryDb } from "../src/storage/db.js";
import { Repositories } from "../src/storage/repositories.js";

describe("Repositories", () => {
  it("项目登记幂等（按 root_path upsert）", () => {
    const repos = new Repositories(openMemoryDb());
    const a = repos.upsertProject("demo", "/tmp/demo", "doc/development", "doc/development/spec.md");
    const b = repos.upsertProject("demo-renamed", "/tmp/demo", "doc/dev", "doc/dev/spec.md");
    expect(a.id).toBe(b.id);
    expect(repos.getProjectByRoot("/tmp/demo")!.archiveRoot).toBe("doc/dev");
    expect(repos.listProjects()).toHaveLength(1);
  });

  it("会话/决策按功能独立编号，追加有序", () => {
    const repos = new Repositories(openMemoryDb());
    const p = repos.upsertProject("demo", "/tmp/demo", "doc/development", "spec.md");
    const first = repos.appendSession(p.id, "feat-a", "首次", "内容", "2026-12-08T10:00:00+08:00", null);
    const second = repos.appendSession(p.id, "feat-a", "二次", "内容", "2026-12-08T11:00:00+08:00", "2026-12-08T12:00:00+08:00");
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    const firstDecision = repos.appendDecision(p.id, "feat-a", "D-1", "选项A");
    expect(firstDecision.seq).toBe(1);
    expect(repos.appendDecision(p.id, "feat-a", "D-2", "选项B").seq).toBe(2);
    expect(repos.listSessions(p.id, "feat-a")).toHaveLength(2);
    expect(repos.latestSession(p.id, "feat-a")!.seq).toBe(2);
    expect(repos.listDecisions(p.id, "feat-a")).toHaveLength(2);
    // 另一功能互不影响
    expect(repos.appendSession(p.id, "feat-b", "首次", "内容", "2026-12-08T10:00:00+08:00", null).seq).toBe(1);
  });

  it("锁获取：他人已持锁时返回契约结构（acquired:false + holder），不抛 SqliteError", () => {
    const db = openMemoryDb();
    const repos = new Repositories(db);
    const p = repos.upsertProject("demo", "/tmp/demo", "doc/development", "spec.md");
    // 模拟并发进程在本进程判定与插入之间抢先落库
    db.prepare(`INSERT INTO session_locks (project_id, feature_key, session_id) VALUES (?, ?, ?)`).run(p.id, "feat-a", "S-A");
    expect(repos.acquireLock(p.id, "feat-a", "S-B")).toEqual({ acquired: false, holder: "S-A" });
    // 持有者重入仍幂等
    expect(repos.acquireLock(p.id, "feat-a", "S-A")).toEqual({ acquired: true, holder: "S-A" });
    // 原锁未被破坏
    expect(repos.getLock(p.id, "feat-a")!.sessionId).toBe("S-A");
  });

  it("会话追加：seq 撞 UNIQUE 时自动换号重试，不抛 SqliteError", () => {
    const db = openMemoryDb();
    const repos = new Repositories(db);
    const p = repos.upsertProject("demo", "/tmp/demo", "doc/development", "spec.md");
    // 模拟并发进程抢先写入 seq=1
    db
      .prepare(`INSERT INTO sessions (project_id, feature_key, seq, title, content, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(p.id, "feat-a", 1, "抢占", "内容", "2026-12-08T09:00:00+08:00", null);
    const entry = repos.appendSession(p.id, "feat-a", "二次", "内容", "2026-12-08T10:00:00+08:00", null);
    expect(entry.seq).toBe(2);
    expect(repos.listSessions(p.id, "feat-a")).toHaveLength(2);
  });

  it("决策追加：seq 撞 UNIQUE 时自动换号重试，不抛 SqliteError", () => {
    const db = openMemoryDb();
    const repos = new Repositories(db);
    const p = repos.upsertProject("demo", "/tmp/demo", "doc/development", "spec.md");
    // 模拟并发进程抢先写入 seq=1
    db
      .prepare(`INSERT INTO decisions (project_id, feature_key, seq, title, body) VALUES (?, ?, ?, ?, ?)`)
      .run(p.id, "feat-a", 1, "抢占", "正文");
    const entry = repos.appendDecision(p.id, "feat-a", "D-2", "正文");
    expect(entry.seq).toBe(2);
    expect(repos.listDecisions(p.id, "feat-a")).toHaveLength(2);
  });

  it("规范版本按项目隔离，latest 取最新", () => {
    const repos = new Repositories(openMemoryDb());
    const p1 = repos.upsertProject("p1", "/tmp/p1", "doc/development", "spec.md");
    const p2 = repos.upsertProject("p2", "/tmp/p2", "docs", "docs/spec.md");
    repos.saveSpec(p1.id, "1.0.0", "v1");
    repos.saveSpec(p1.id, "1.1.0", "v2");
    repos.saveSpec(p2.id, "1.0.0", "other");
    expect(repos.latestSpec(p1.id)!.version).toBe("1.1.0");
    expect(repos.latestSpec(p2.id)!.content).toBe("other");
  });
});

/** 真实跨进程竞态：两个独立 node 进程（各持独立连接）同时操作同一 db 文件（中-2 回归）。 */
describe("Repositories 跨进程并发", () => {
  const repoRoot = process.cwd();
  let tmp: string;
  let dbFile: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "twig-race-"));
    dbFile = join(tmp, "race.db");
    // 预建库与项目，避免子进程并发跑迁移
    const seed = new Repositories(openDb(dbFile));
    seed.upsertProject("race", join(tmp, "repo"), "doc/development", "doc/development/spec.md");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function runChild(sessionId: string, mode: "lock" | "session" | "decision"): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", join(repoRoot, "tests", "helpers", "race-child.ts"), dbFile, sessionId, mode],
        { cwd: repoRoot },
      );
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`子进程退出码 ${code}：${out}`))));
    });
  }

  it(
    "两进程同时 acquire_lock：恰一方成功，另一方收到契约结构而非 SqliteError",
    async () => {
      const [a, b] = await Promise.all([runChild("S-A", "lock"), runChild("S-B", "lock")]);
      const ra = JSON.parse(a) as { acquired: boolean; holder: string | null };
      const rb = JSON.parse(b) as { acquired: boolean; holder: string | null };
      const results = [ra, rb];
      expect(results.filter((r) => r.acquired)).toHaveLength(1);
      expect(results.filter((r) => !r.acquired)).toHaveLength(1);
      const loser = results.find((r) => !r.acquired)!;
      const winner = results.find((r) => r.acquired)!;
      expect(loser.holder).toBe(winner.holder);
      expect(["S-A", "S-B"]).toContain(winner.holder);
    },
    30000,
  );

  it(
    "两进程同时 append_decision：双方成功且 seq 不重复",
    async () => {
      const [a, b] = await Promise.all([runChild("S-A", "decision"), runChild("S-B", "decision")]);
      const seqs = [JSON.parse(a).seq as number, JSON.parse(b).seq as number].sort();
      expect(seqs).toEqual([1, 2]);
    },
    30000,
  );

  it(
    "两进程同时 append_session：双方成功且 seq 不重复",
    async () => {
      const [a, b] = await Promise.all([runChild("S-A", "session"), runChild("S-B", "session")]);
      const seqs = [JSON.parse(a).seq as number, JSON.parse(b).seq as number].sort();
      expect(seqs).toEqual([1, 2]);
    },
    30000,
  );
});
