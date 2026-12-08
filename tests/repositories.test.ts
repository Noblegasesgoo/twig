import { describe, expect, it } from "vitest";
import { openMemoryDb } from "../src/storage/db.js";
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
    expect(repos.nextSessionSeq(p.id, "feat-a")).toBe(1);
    repos.appendSession(p.id, "feat-a", 1, "首次", "内容", "2026-12-08T10:00:00+08:00", null);
    repos.appendSession(p.id, "feat-a", 2, "二次", "内容", "2026-12-08T11:00:00+08:00", "2026-12-08T12:00:00+08:00");
    repos.appendDecision(p.id, "feat-a", 1, "D-1", "选项A");
    expect(repos.listSessions(p.id, "feat-a")).toHaveLength(2);
    expect(repos.latestSession(p.id, "feat-a")!.seq).toBe(2);
    expect(repos.listDecisions(p.id, "feat-a")).toHaveLength(1);
    // 另一功能互不影响
    expect(repos.nextSessionSeq(p.id, "feat-b")).toBe(1);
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
