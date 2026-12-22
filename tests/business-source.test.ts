import { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceConfig } from "../src/domain/integrations.js";
import { sourceCatalog, sourcePreview } from "../src/storage/businessSource.js";

// Mock both drivers regardless of the developer's environment. The opt-in script
// exercises the same public API against dedicated PostgreSQL/MySQL databases.
const driver = vi.hoisted(() => ({
  open: vi.fn(), run: vi.fn(), close: vi.fn(), connect: vi.fn(),
}));
vi.mock("pg", () => ({
  Client: class {
    constructor(options: unknown) { driver.open(options); }
    on() {}
    connect = driver.connect;
    end = driver.close;
    async query({ text, values, queryMode }: { text: string; values?: string[]; queryMode: string }) {
      return { rows: await driver.run(text, values, queryMode) };
    }
  },
}));
vi.mock("mysql2/promise", () => ({
  async createConnection(options: unknown) {
    driver.open(options);
    await driver.connect();
    const request = async ({ sql }: { sql: string }, params?: string[]) => [await driver.run(sql, params)];
    return { on() {}, end: driver.close, query: request, execute: request };
  },
}));

const denied = "业务数据库只读访问失败";
const config: SourceConfig = {
  engine: "postgresql", host: "db.example", database: "business", schema: "public",
  port: 5432, user: "reader", tls: "verify-full",
};

beforeEach(() => {
  vi.resetAllMocks();
  driver.run.mockImplementation((sql: string) => {
    if (sql.includes("ORDER BY")) return [
      ["accounts", "id"], ["accounts", "note"], ["team_admin", "id"], ["TEAM_meta", "id"],
      ...["password", "pass_word", "pwd", "client-secret", "access_Token", "ApiKey", "private_key",
        "密钥", "密碼", "口令", "令牌", "ＳＥＣＲＥＴ"].map(column => ["accounts", column]),
    ];
    if (sql.includes("LIMIT 1")) return [[null, "🍐".repeat(300)], ["extra", "row"]];
    return [];
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("rejects invalid scope, URI hosts and TLS downgrade before starting a connection", async () => {
  for (const changes of [
    { host: "postgres://other/db" }, { host: "/tmp" }, { database: "mysql" }, { schema: "pg_catalog" },
    { schema: "information_schema" }, { schema: "pg_temp_1" }, { tls: "prefer" }, { engine: "mysql" },
    { engine: "mysql", schema: "business", host: "127.0.0.1" },
  ]) await expect(sourceCatalog({ ...config, ...changes } as SourceConfig, "p")).rejects.toThrow(denied);
  await expect(sourceCatalog(config, "")).rejects.toThrow(denied);
  expect(driver.open).not.toHaveBeenCalled();
});

it("rejects invalid dimensions before opening any connection", async () => {
  for (const limit of [0, -1, 21, 0.5, Infinity, NaN, "1; SELECT 1" as unknown as number]) {
    await expect(sourcePreview(config, "p", "accounts", ["id"], limit)).rejects.toThrow(denied);
  }
  for (const columns of [[], [""], ["id", "id"], Array.from({ length: 21 }, (_, i) => String(i))]) {
    await expect(sourcePreview(config, "p", "accounts", columns, 1)).rejects.toThrow(denied);
  }
  expect(driver.open).not.toHaveBeenCalled();
});

describe.each(["mysql", "postgresql"] as const)("%s source", engine => {
  const pg = engine === "postgresql";
  const settings = { ...config, engine, schema: pg ? "public" : "business" };
  const q = pg ? '"' : "`";
  const quote = (name: string) => q + name.replaceAll(q, q + q) + q;
  const calls = () => driver.run.mock.calls.map(([sql]) => sql as string);

  it("enforces TLS and read-only transactions with bounded, ordered results", async () => {
    const result = await sourcePreview(settings, "p", "accounts", ["note", "id"], 1);
    expect(result).toEqual({ columns: ["note", "id"], rows: [[null, "🍐".repeat(256)]] });
    expect(driver.open).toHaveBeenCalledWith(expect.objectContaining(pg
      ? { ssl: { rejectUnauthorized: true } }
      : { ssl: { rejectUnauthorized: true, verifyIdentity: true }, flags: ["-LOCAL_FILES"], multipleStatements: false }));
    if (pg) expect(driver.run.mock.calls.every(call => call[2] === "extended")).toBe(true);
    const sql = calls();
    expect(sql.findIndex(s => s.includes("READ ONLY"))).toBeLessThan(sql.findIndex(s => s.includes("ORDER BY")));
    expect(sql.some(s => s.includes("READ ONLY"))).toBe(true);
    expect(sql.at(-2)).toContain(quote(settings.schema) + "." + quote("accounts") + " LIMIT 1");
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(driver.close).toHaveBeenCalledOnce();
  });

  it("omits credentials and team tables, checks exact names before building SQL", async () => {
    expect(await sourceCatalog(settings, "p")).toEqual([{ table: "accounts", columns: ["id", "note"] }]);
    for (const [table, column] of [
      ["accounts", "ID"], ["Accounts", "id"], ["accounts", "client-secret"], ["team_admin", "id"],
      ["accounts; DELETE FROM accounts", "id"], ["accounts", "id, password"],
    ]) await expect(sourcePreview(settings, "p", table, [column], 1)).rejects.toThrow(denied);
    expect(calls().join(" ")).not.toMatch(/DELETE|password|LIMIT [01]\b/);
  });

  it("caps the catalog and uses a bound parameter for the schema", async () => {
    const data = Array.from({ length: 210 }, (_, i) => ["table" + i, "column"]);
    driver.run.mockImplementation((sql: string) => sql.includes("ORDER BY") ? data : []);
    const catalog = await sourceCatalog(settings, "p");
    expect(catalog).toHaveLength(200);
    const statement = driver.run.mock.calls.find(([sql]) => sql.includes("ORDER BY"));
    expect(statement?.[0]).toContain("LIMIT 4096");
    expect(statement?.[1]).toEqual([settings.schema]);
  });

  it("escapes catalog-approved identifiers and fails closed on a changed catalog", async () => {
    const table = "data" + q + "table";
    const column = "item" + q + "id";
    driver.run.mockImplementation((sql: string) => sql.includes("ORDER BY") ? [[table, column]] : []);
    await sourcePreview(settings, "p", table, [column], 1);
    expect(calls().at(-2)).toContain(quote(table));
    expect(calls().at(-2)).toContain(quote(column));
    let checks = 0;
    driver.run.mockClear().mockImplementation((sql: string) =>
      sql.includes("ORDER BY") && !checks++ ? [[table, column]] : []);
    await expect(sourcePreview(settings, "p", table, [column], 1)).rejects.toThrow(denied);
    expect(checks).toBe(2);
    expect(calls().some(s => s.endsWith("LIMIT 1"))).toBe(false);
  });

  it("drops the driver error and the underlying socket on failure or stalled cleanup", async () => {
    const destroy = vi.spyOn(Socket.prototype, "destroy");
    driver.run.mockRejectedValueOnce(new Error("SELECT data, credentials: fake-password"));
    const error = await sourceCatalog(settings, "fake-password").catch(e => e);
    expect(error.message).toContain(denied);
    expect(error.stack).not.toContain("fake-password");
    expect(error.cause).toBeUndefined();
    expect(destroy).toHaveBeenCalledOnce();
    destroy.mockClear();
    vi.useFakeTimers();
    // Wait for the asynchronous driver import and query to reach cleanup.
    // Advancing earlier tests a connection timeout instead of a stalled close.
    const closing = new Promise<void>(resolve => {
      driver.close.mockImplementationOnce(() => {
        resolve();
        return new Promise<never>(() => {});
      });
    });
    const failure = expect(sourceCatalog(settings, "p")).rejects.toThrow(denied);
    await closing;
    await vi.advanceTimersByTimeAsync(10001);
    await failure;
    expect(destroy).toHaveBeenCalledOnce();
    expect(driver.close).toHaveBeenCalledOnce();
  });
});
