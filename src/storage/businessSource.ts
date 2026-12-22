import { businessSql } from "./repositories.js";
import { isIP, Socket } from "node:net";
import type { SourceConfig, SourceTable } from "../domain/integrations.js";

type SourceQuery = (sql: string, params?: string[]) => Promise<unknown[][]>;
const sourceFailure = "业务数据库只读访问失败，请检查连接、权限和所选字段";

export function validateSource(config: SourceConfig, password: string) {
  const { engine, host, port, database, schema, user, tls } = config;
  const reserved = /^(?:mysql|sys|performance_schema|information_schema|postgres|template[01]|pg_.*)$/i;
  if (!["mysql", "postgresql"].includes(engine) || !["verify-full", "disable"].includes(tls)
    || typeof host !== "string" || host.length > 253 || !(isIP(host) || /^[a-z0-9_][a-z0-9_.-]*$/i.test(host))
    || !Number.isInteger(port) || port < 1 || port > 65535
    || [database, schema, user, password].some(s => typeof s !== "string" || !s || s.includes("\0"))
    || [database, schema].some(s => reserved.test(s) || !/^[\p{L}\p{N}_.-]{1,64}$/u.test(s))
    // mysql2 omits the TLS server name for IPs. Require a DNS name for identity verification.
    || engine === "mysql" && (schema !== database || tls === "verify-full" && isIP(host))) throw new Error();
}

// One physical connection for one operation, including the catalog recheck. The socket
// deadline also covers TLS/authentication, blocked rollbacks and peers that never close.
async function readSource<T>(config: SourceConfig, password: string, read: (query: SourceQuery) => Promise<T>): Promise<T> {
  const socket = new Socket();
  let timer: NodeJS.Timeout | undefined;
  async function run() {
    validateSource(config, password);
    const { engine, host, port, user, database, tls } = config;
    const options = { host, port, user, database, password };
    let query: SourceQuery;
    let close: () => Promise<void>;
    if (engine === "postgresql") {
      const { Client } = await import("pg");
      const client = new Client({
        ...options, stream: () => socket, ssl: tls === "verify-full" && { rejectUnauthorized: true },
        options: "-c search_path=pg_catalog -c default_transaction_read_only=on",
        client_encoding: "UTF8", connectionTimeoutMillis: 4000, statement_timeout: 3000,
        query_timeout: 4000, lock_timeout: 2000, idle_in_transaction_session_timeout: 5000,
      });
      close = () => client.end();
      client.on("error", () => socket.destroy());
      await client.connect();
      query = async (text, values) => {
        const statement = { text, values, queryMode: "extended", rowMode: "array" as const };
        return (await client.query(statement)).rows;
      };
      await query(businessSql.pgBegin);
    } else {
      const { createConnection } = await import("mysql2/promise");
      const client = await createConnection({
        ...options, stream: () => socket.connect(port, host), charset: "utf8mb4",
        ssl: tls === "verify-full" ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
        connectTimeout: 4000, multipleStatements: false, flags: ["-LOCAL_FILES"], rowsAsArray: true,
      });
      close = () => client.end();
      client.on("error", () => socket.destroy());
      query = async (sql, params) => {
        const statement = { sql, timeout: 4000 };
        const [rows] = params ? await client.execute(statement, params) : await client.query(statement);
        return rows as unknown[][];
      };
      await query(businessSql.mysqlTimeout);
      await query(businessSql.mysqlBegin);
    }
    const result = await read(query);
    await query(businessSql.rollback);
    await close();
    return result;
  }
  try {
    return await Promise.race([run(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error()), 10000);
    })]);
  } catch {
    // Never include driver exceptions, bound values, credentials, SQL, or a nested cause.
    throw new Error(sourceFailure);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

function sensitiveSourceColumn(name: string) {
  const key = name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return /pass(word|wd|phrase|code)?|pwd|pswd|token|secret|credential|apikey|accesskey|privatekey|signingkey|encryptionkey|authkey|^key$|hash|salt|cookie|session|authorization|bearer|otp|^pin$|密码|口令|密钥|秘钥|令牌|凭证|验证码|密碼|金鑰|憑證/u.test(key);
}

async function inspectSource(config: SourceConfig, query: SourceQuery, target?: string): Promise<SourceTable[]> {
  // Restrict by actual column privileges. Only built-in scalar types are safe to cast.
  const sql = businessSql.catalog(config.engine, target);
  const rows = await query(sql, target === undefined ? [config.schema] : [config.schema, target]);
  const tables = new Map<string, string[]>();
  for (const [name, column] of rows) {
    if (typeof name !== "string" || typeof column !== "string" || /^team_/i.test(name)
      || /[\x00-\x1f\x7f]/u.test(name + column) || sensitiveSourceColumn(column)) continue;
    if (!tables.has(name) && tables.size >= 200) break;
    const columns = tables.get(name) ?? [];
    columns.push(column);
    tables.set(name, columns);
  }
  return Array.from(tables, ([table, columns]) => ({ table, columns }));
}

export async function sourceCatalog(config: SourceConfig, password: string): Promise<SourceTable[]> {
  const source = { ...config };
  return readSource(source, password, query => inspectSource(source, query));
}

export async function sourcePreview(config: SourceConfig, password: string, table: string, columns: string[], limit: number):
  Promise<{ columns: string[]; rows: (string | null)[][] }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20 || typeof table !== "string" || !table || table.length > 128
    || !Array.isArray(columns) || !columns.length || columns.length > 20 || new Set(columns).size !== columns.length
    || columns.some(c => typeof c !== "string" || !c || c.length > 128)) throw new Error(sourceFailure);
  const source = { ...config };
  const selected = [...columns];
  return readSource(source, password, async query => {
    const check = async () => {
      const match = (await inspectSource(source, query, table)).find(t => t.table === table);
      if (!match || !selected.every(c => match.columns.includes(c))) throw new Error();
    };
    await check();
    const statements = businessSql.preview(source.engine, source.schema, table, selected, limit);
    // Hold the relation/metadata lock during the final catalog check and read.
    await query(statements.lock);
    await check();
    const result = await query(statements.read);
    const rows = result.slice(0, limit).map(row => selected.map((_, i) => {
      const cell = row[i];
      if (cell === null) return null;
      if (typeof cell !== "string") throw new Error();
      return Array.from(cell).slice(0, 256).join("");
    }));
    return { columns: selected, rows };
  });
}
