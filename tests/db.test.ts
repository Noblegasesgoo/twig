import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/storage/db.js";

/** migrateLegacyDb 守卫：旧库迁移仅默认数据目录（~/.twig 且未显式指定 TWIG_HOME/DEVGUARD_HOME）时执行。
 *  全部用例用 fake HOME 隔离，不碰本机真实的 ~/.devguard / ~/.twig。 */
describe("migrateLegacyDb 迁移守卫", () => {
  let fakeHome: string;
  let explicitHome: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "twig-fakehome-"));
    // 预置一份「有数据」的旧库：marker 表是迁移是否发生的判据
    mkdirSync(join(fakeHome, ".devguard"), { recursive: true });
    const legacy = new Database(join(fakeHome, ".devguard", "devguard.db"));
    legacy.exec("CREATE TABLE marker (n INTEGER)");
    legacy.prepare("INSERT INTO marker VALUES (42)").run();
    legacy.close();
    for (const k of ["HOME", "TWIG_HOME", "DEVGUARD_HOME"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.HOME = fakeHome;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(fakeHome, { recursive: true, force: true });
    if (explicitHome) {
      rmSync(explicitHome, { recursive: true, force: true });
      explicitHome = "";
    }
  });

  it("默认路径（未显式指定 TWIG_HOME）：首次启动把旧库迁入 ~/.twig", () => {
    const db = openDb();
    db.close();
    const migrated = join(fakeHome, ".twig", "twig.db");
    expect(existsSync(migrated)).toBe(true);
    const check = new Database(migrated);
    expect((check.prepare("SELECT n FROM marker").get() as { n: number }).n).toBe(42);
    check.close();
  });

  it("显式 TWIG_HOME：跳过旧库迁移，隔离目录拿到全新空库", () => {
    explicitHome = mkdtempSync(join(tmpdir(), "twig-explicit-"));
    process.env.TWIG_HOME = explicitHome;
    const db = openDb();
    // 全新库：marker 表不存在，且迁移基线已跑到最新（说明是本进程新建而非拷贝旧库）
    expect(() => db.prepare("SELECT n FROM marker").get()).toThrow(/no such table/);
    const version = db.pragma("user_version", { simple: true }) as number;
    expect(version).toBeGreaterThan(0);
    db.close();
    // 旧库原封未动
    const legacy = new Database(join(fakeHome, ".devguard", "devguard.db"), { readonly: true });
    expect((legacy.prepare("SELECT n FROM marker").get() as { n: number }).n).toBe(42);
    legacy.close();
  });

  it("显式 DEVGUARD_HOME（旧变量）：同样跳过旧库迁移", () => {
    explicitHome = mkdtempSync(join(tmpdir(), "twig-legacy-explicit-"));
    process.env.DEVGUARD_HOME = explicitHome;
    const db = openDb();
    expect(() => db.prepare("SELECT n FROM marker").get()).toThrow(/no such table/);
    db.close();
    expect(existsSync(join(fakeHome, ".twig", "twig.db"))).toBe(false);
  });
});
