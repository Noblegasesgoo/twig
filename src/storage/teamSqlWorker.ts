import { workerData, type MessagePort } from "node:worker_threads";
import type { Parameter, Reply, TeamSqlConfig } from "./teamConnection.js";

const { port, ready, config }: { port: MessagePort; ready: Int32Array; config: TeamSqlConfig } = workerData;
type Query = (sql: string, values: Parameter[]) => Promise<Reply>;

function safeInteger(value: string) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error();
  return number;
}

async function connect(): Promise<Query> {
  const { kind, tls, ...options } = config;
  if (kind === "postgresql") {
    const { Client, types } = await import("pg");
    types.setTypeParser(types.builtins.INT8, safeInteger);
    const client = new Client({
      ...options, ssl: tls && { rejectUnauthorized: true },
      connectionTimeoutMillis: 5000, statement_timeout: 5000, lock_timeout: 5000,
      idle_in_transaction_session_timeout: 15000, application_name: "twig-team",
    });
    client.on("error", () => { /* The next call fails closed. Never reconnect inside a transaction. */ });
    await client.connect();
    return async (sql, values) => {
      const result = await client.query(sql, values);
      return { rows: result.rows, changes: result.rowCount ?? 0, lastInsertRowid: result.rows[0]?.id ?? 0 };
    };
  }

  const { createConnection } = await import("mysql2/promise");
  const client = await createConnection({
    ...options, ssl: tls ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
    charset: "utf8mb4", connectTimeout: 5000, multipleStatements: false, supportBigNumbers: true,
    maxPreparedStatements: 100,
  });
  client.on("error", () => { /* As above, the next call fails closed. */ });
  return async (sql, values) => {
    // mysql2 binds JS numbers as DOUBLE, which some MySQL versions reject for LIMIT.
    const [rows] = values.length
      ? await client.execute({ sql, timeout: 5000 }, values.map(v => typeof v === "number" ? String(v) : v))
      : await client.query({ sql, timeout: 5000 });
    if (Array.isArray(rows)) return { rows: rows as Record<string, unknown>[], changes: 0, lastInsertRowid: 0 };
    return { rows: [], changes: rows.affectedRows, lastInsertRowid: rows.insertId };
  };
}

let query: Query | undefined;
port.on("message", async ({ sql, values }) => {
  try {
    query ??= await connect();
    port.postMessage({ result: await query(sql, values) });
  } catch (error) {
    // Driver exceptions can include passwords, SQL or bound values. Only send a numeric
    // MySQL errno or a PostgreSQL SQLSTATE to the caller.
    const { code, errno } = error as { code?: string; errno?: number };
    if (code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED") {
      port.postMessage({ requiresVerifiedTls: true });
      return;
    }
    port.postMessage({ code: Number.isInteger(errno) ? errno : /^[0-9A-Z]{5}$/.test(code ?? "") ? code : undefined });
  } finally {
    Atomics.store(ready, 0, 1);
    Atomics.notify(ready, 0);
  }
});
