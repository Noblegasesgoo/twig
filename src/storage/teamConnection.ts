import { createRequire } from "node:module";
import { isIP } from "node:net";
import { readFileSync, statSync } from "node:fs";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

export interface TeamSqlConfig {
  kind: "postgresql" | "mysql";
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  tls: boolean;
}

export function teamDatabaseConfig(): TeamSqlConfig | undefined {
  const { TWIG_TEAM_DATABASE_URL: direct, TWIG_TEAM_DATABASE_URL_FILE: file } = process.env;
  if (direct === undefined && file === undefined) return;
  try {
    if (direct !== undefined && file !== undefined) throw new Error();
    if (file !== undefined) {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 16384) throw new Error();
    }
    const raw = file === undefined ? direct! : readFileSync(file, "utf8").trimEnd();
    if (raw.length > 16384 || /\s|#/.test(raw)) throw new Error();
    const url = new URL(raw);
    const kind = url.protocol === "mysql:" ? "mysql"
      : ["postgres:", "postgresql:"].includes(url.protocol) ? "postgresql" : undefined;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    const database = url.pathname.slice(1);
    const port = Number(url.port || (kind === "mysql" ? 3306 : 5432));
    if (!kind || !host || !port || !user || !password || /\0/.test(user + password)
      || (!/^[a-zA-Z0-9_.-]+$/.test(host) && !isIP(host))
      || !/^[a-zA-Z0-9_-]{1,63}$/.test(database)
      || /^(mysql|sys|performance_schema|information_schema|postgres|template[01])$/i.test(database)
      || !["", "?sslmode=disable", "?sslmode=verify-full"].includes(url.search)) throw new Error();
    const local = ["localhost", "127.0.0.1", "::1"].includes(host);
    const tls = url.search ? url.search === "?sslmode=verify-full" : !local;
    // mysql2 omits both host and servername from tls.connect for IP addresses.
    // Require a DNS name rather than risk checking the certificate against localhost.
    if (kind === "mysql" && tls && isIP(host)) throw new Error();
    return { kind, host, port, database, user, password, tls };
  } catch {
    throw new Error("团队数据库配置无效，请检查 TWIG_TEAM_DATABASE_URL 或 TWIG_TEAM_DATABASE_URL_FILE（只能指定一个，MySQL TLS 需用证书域名）");
  }
}

export type Parameter = string | number | null;
export interface Reply {
  rows: Record<string, unknown>[];
  changes: number;
  lastInsertRowid: number;
}

// A single outstanding request per connection. The port carries structured rows, never
// a database snapshot. Atomics is only a wake-up signal, with a hard deadline even if
// a worker fails to load or a driver never settles.
export class TeamConnection {
  private readonly worker: Worker;
  private readonly channel = new MessageChannel();
  private readonly ready = new Int32Array(new SharedArrayBuffer(4));
  private closed = false;

  constructor(config: TeamSqlConfig) {
    const { port2: port } = this.channel;
    const options = { workerData: { port, config, ready: this.ready }, transferList: [port], execArgv: [], env: {} };
    // Source checkout (tsx/vitest) and tsc output share the same worker implementation.
    const source = import.meta.url.endsWith(".ts");
    const entry = new URL(source ? "teamSqlWorker.ts" : "teamSqlWorker.js", import.meta.url);
    if (source) {
      const api = createRequire(import.meta.url).resolve("tsx/esm/api");
      this.worker = new Worker(`require(${JSON.stringify(api)}).tsImport(${JSON.stringify(entry.href)}, ${JSON.stringify(import.meta.url)})`,
        { ...options, eval: true });
    } else {
      this.worker = new Worker(entry, options);
    }
    this.worker.on("error", () => this.close());
    this.worker.unref();
  }

  execute(sql: string, values: Parameter[], timeout: number): Reply {
    if (this.closed || timeout <= 0) throw new Error("团队数据库连接失效或事务超时");
    Atomics.store(this.ready, 0, 0);
    this.channel.port1.postMessage({ sql, values });
    const deadline = performance.now() + Math.min(timeout, 8000);
    // A notification can race the reset for the following request. The flag, not
    // the wake-up alone, establishes that this particular reply has been posted.
    while (Atomics.load(this.ready, 0) === 0) {
      if (Atomics.wait(this.ready, 0, 0, deadline - performance.now()) === "timed-out") {
        this.close();
        throw new Error("团队数据库响应超时");
      }
    }
    const response = receiveMessageOnPort(this.channel.port1)?.message;
    if (response?.requiresVerifiedTls) {
      throw new Error("MySQL 完整认证失败，请使用与证书匹配的主机名并设置 sslmode=verify-full，参阅 docs/DATA-SOURCES.md");
    }
    if (!response?.result) throw new Error("团队数据库操作失败" + (response?.code ? " (" + response.code + ")" : ""));
    return response.result;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.channel.port1.close();
    void this.worker.terminate();
  }
}
