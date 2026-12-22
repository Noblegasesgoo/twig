// node --import tsx scripts/verify-business.mjs --sql mysql|postgresql
// Only use dedicated, empty test databases. Separate sessions require real tables,
// so each fixture has a fresh random name and is removed in reverse creation order.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { sourceCatalog, sourcePreview } from "../src/storage/businessSource.ts";

const [flag, engine] = process.argv.slice(2);
if (flag !== "--sql" || !["mysql", "postgresql"].includes(engine)) {
  throw new Error("Pass --sql mysql or --sql postgresql with its dedicated TWIG_TEST_*_URL");
}
const pg = engine === "postgresql";
const envName = pg ? "TWIG_TEST_POSTGRESQL_URL" : "TWIG_TEST_MYSQL_URL";
let stage = "configuration";
async function verify() {
  const url = new URL(process.env[envName]);
  assert.ok(pg ? ["postgres:", "postgresql:"].includes(url.protocol) : url.protocol === "mysql:");
  const database = url.pathname.slice(1);
  assert.match(database, /^[a-zA-Z0-9_-]{1,63}$/);
  assert.ok(!url.hash && ["", "?sslmode=disable", "?sslmode=verify-full"].includes(url.search));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const local = ["127.0.0.1", "::1", "localhost"].includes(host);
  const tls = url.searchParams.get("sslmode") || (local ? "disable" : "verify-full");
  assert.ok(pg || tls === "disable" || !isIP(host));
  const options = { host, database, port: Number(url.port || (pg ? 5432 : 3306)), user: decodeURIComponent(url.username) };
  const password = decodeURIComponent(url.password);
  const config = { ...options, engine, schema: pg ? "public" : database, tls };
  stage = "initial catalog";
  assert.deepEqual(await sourceCatalog(config, password), []);
  const connection = { ...options, password };
  let admin;
  if (pg) {
    const { Client } = await import("pg");
    admin = new Client({ ...connection, ssl: tls === "verify-full" && { rejectUnauthorized: true },
      connectionTimeoutMillis: 5000, statement_timeout: 5000 });
    await admin.connect();
  } else {
    const { createConnection } = await import("mysql2/promise");
    admin = await createConnection({ ...connection, connectTimeout: 5000, flags: ["-LOCAL_FILES"],
      ssl: tls === "verify-full" ? { rejectUnauthorized: true, verifyIdentity: true } : undefined });
  }
  const q = pg ? '"' : "`";
  const quote = name => q + name.replaceAll(q, q + q) + q;
  const relation = name => quote(config.schema) + "." + quote(name);
  const suffix = randomUUID().replaceAll("-", "");
  const table = "biz_" + suffix;
  const team = "team_" + suffix;
  const view = "view_" + suffix;
  const title = "display" + q + "name";
  const columns = ["id", title, "note"];
  const cleanup = [];
  try {
    // A filtered business catalog can hide views, team tables or sensitive-only
    // tables. Never infer an empty test database from that catalog alone.
    stage = "empty database check";
    const existing = pg
      ? (await admin.query(`SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
          AND c.relkind IN ('r','p','v','m','S','f') LIMIT 1`)).rows
      : (await admin.query("SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() LIMIT 1"))[0];
    assert.equal(existing.length, 0);
    stage = "fixtures";
    await admin.query(`CREATE TABLE ${relation(table)} (
      id BIGINT, ${quote(title)} TEXT, note TEXT, password_hash TEXT, ${quote("API-Key")} TEXT,
      access_token TEXT, clientSecret TEXT, ${quote("密钥")} TEXT,
      raw_data ${pg ? "BYTEA" : "BLOB"}, payload JSON,
      calculated BIGINT GENERATED ALWAYS AS (id + 1) STORED)${pg ? "" : " ENGINE=InnoDB"}`);
    cleanup.push("DROP TABLE " + relation(table));
    await admin.query(`INSERT INTO ${relation(table)} (id, ${quote(title)}, note)
      VALUES ${Array(23).fill("(9007199254740993, REPEAT('树🌿', 200), NULL)").join(",")}`);
    await admin.query(`CREATE TABLE ${relation(team)} (id INT)`);
    cleanup.push("DROP TABLE " + relation(team));
    await admin.query(`CREATE VIEW ${relation(view)} AS SELECT id FROM ${relation(table)}`);
    cleanup.push("DROP VIEW " + relation(view));
    stage = "catalog filtering";
    assert.deepEqual(await sourceCatalog(config, password), [{ table, columns }]);
    stage = "projection and bounds";
    const preview = (name, selected, limit = 1) => sourcePreview(config, password, name, selected, limit);
    const selected = ["note", title, "id"];
    const row = [null, "树🌿".repeat(128), "9007199254740993"];
    assert.deepEqual(await preview(table, selected, 20), { columns: selected, rows: Array(20).fill(row) });
    assert.deepEqual(await preview(table, ["id"]), { columns: ["id"], rows: [[row[2]]] });
    stage = "denials";
    for (const name of [view, team, table.toUpperCase(), table + "; SELECT 1"]) {
      await assert.rejects(preview(name, ["id"]), /^Error: 业务数据库只读访问失败/);
    }
    for (const column of ["ID", "clientSecret", "access_token", "raw_data", "payload", "calculated", "id, note"]) {
      await assert.rejects(preview(table, [column]), /^Error: 业务数据库只读访问失败/);
    }
  } finally {
    try {
      for (const statement of cleanup.reverse()) await admin.query(statement);
    } finally {
      await admin.end();
    }
  }
  stage = "cleanup";
  assert.deepEqual(await sourceCatalog(config, password), []);
}
try {
  await verify();
  console.log(`${engine} business source checks passed`);
} catch {
  console.error(`${engine} business source check failed at ${stage}. Check ${envName} and test schema privileges.`);
  process.exitCode = 1;
}
