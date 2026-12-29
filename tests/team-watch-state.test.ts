import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkpoint } from "../src/services/teamWatchState.js";

const fail = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, fsyncSync(fd: number) { fail(); fs.fsyncSync(fd); } };
});

it("清理本进程独占创建后刷盘失败的锁，保留旧游标并允许重试", () => {
  const home = mkdtempSync(join(tmpdir(), "twig-checkpoint-"));
  vi.stubEnv("TWIG_HOME", home);
  try {
    const state = checkpoint("agent");
    state.save({ cursor: null });
    fail.mockImplementationOnce(() => { throw new Error("full"); });
    const next = { cursor: "a".repeat(32) };
    expect(() => state.save(next)).toThrow("full");
    expect(readdirSync(join(home, "team-watch"))).toEqual(["agent.json"]);
    expect(checkpoint("agent").position).toEqual({ cursor: null });
    state.save(next);
    expect(checkpoint("agent").position).toEqual(next);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
