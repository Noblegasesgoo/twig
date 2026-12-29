# Team storage, business data and platform secrets · v3.5.1

[中文](DATA-SOURCES.md) · [README](../README.en.md) · [Stable v3.5.1 deployment](TEAM.en.md#deploy)

> **Existing team database?** [Stop the service and take a backup](#recovery) first. No migration is needed from v2.0.0, v2.0.1, v2.1.0, v2.2.0, v2.3.0, v2.4.0, v2.6.0, v2.7.0, v2.8.0, v2.9.0, v3.0.0, v3.0.1, v3.1.0, v3.2.0, v3.3.0, v3.4.0 or v3.5.0. Team SQLite schemas 1–6 upgrade to 7 on first open. For MySQL or PostgreSQL schema 1, follow the [upgrade steps](#upgrade) to reach schema 2. Skip initialization.

Choose the features you need. Each works independently. Both business connections and platform secrets require a master key. Personal workflows still use `~/.twig/twig.db`.

| Goal | Where data lives | Setup |
| --- | --- | --- |
| Store projects, grants, memories, tasks, [team archives](TEAM-ARCHIVES.md#en) and audits | The team directory’s `team.db` by default, or a dedicated PostgreSQL or MySQL database | [Team storage](#storage) |
| Let project members preview business data | The server reads approved columns on demand from a separate database | [Key and hosts](#key) → [Business databases](#admin) |
| Manage third-party Secret Keys or Tokens | Encrypted values in team storage, with rotation and revocation by admins | [Key](#key) → [Platform secrets](#admin) |

<a id="build"></a>
## 1. Prepare the source and environment

Check out stable v3.5.1 using the [deployment guide](TEAM.en.md#deploy). Run the commands below from the repository root. For a new instance, use an empty data directory, a new Compose project and a free port 8578. Run one instance. Before upgrading, [stop and back up](#recovery). Keep the original paths, project name and settings when upgrading.

For a source build, use Node.js 22 and npm. The install step skips scripts and requires a matching prebuilt `better-sqlite3` binding on glibc-based Linux. Container users can skip the local build.

```sh
node -p "require('./package.json').version"
npm ci --omit=optional --include=dev --ignore-scripts &&
  npm run build && node dist/cli.js --version
```

Use a fresh shell. Replace the example with your HTTPS origin. Omit `TWIG_TEAM_PUBLIC_URL` only for local testing. Configure TLS using the [reverse proxy guide](TEAM.en.md#deploy). Keep admin routes and the plaintext port private to the host.

```sh
umask 077
mkdir -p "$HOME/.config/twig-atlas"
export TWIG_TEAM_HOME="$HOME/.twig-team-atlas"
export TWIG_TEAM_PUBLIC_URL=https://twig-atlas.example.com
```

**Previous Linux checks.** On Ubuntu 24.04 arm64 with default SQLite, checks covered a source restart and Compose container replacement with the volume retained. Container checks also covered the master key mount and host allowlist. The database overlay only passed Compose configuration validation in that environment. Linux x64 and public TLS remain untested.

<a id="storage"></a>
## 2. Select team storage

**SQLite.** Leave both `TWIG_TEAM_DATABASE_URL` and `TWIG_TEAM_DATABASE_URL_FILE` unset and skip the rest of this section. [Stop the service and back up the entire volume or directory](TEAM.en.md#upgrade) before running the new server or admin commands. On first open, v3.5.1 migrates team schemas 1–6 to 7.

**External SQL.** Initialize a new, dedicated empty database only once. For existing team databases, follow the [upgrade steps](#upgrade). Changing configuration does not migrate SQLite records or grants. Never repurpose a business, system or unrelated application database.

### Have a DBA create one database

Confirm the server and administrator identity in the database client. Choose one command, using the client’s secure credential settings. The scripts create `twig_team`. Provision users separately. Stop and investigate if that database name already exists.

- PostgreSQL 12+ uses UTF-8 and the `public` schema. Run from the maintenance database.

```sh
psql -X -v ON_ERROR_STOP=1 -d postgres -f scripts/sql/postgresql-database.sql
```

- MySQL 8.0.17+ uses InnoDB, `utf8mb4` and `utf8mb4_0900_bin`.

```sh
mysql < scripts/sql/mysql-database.sql
```

The setup account needs visibility into the entire target database and permission to create tables, indexes and foreign keys. PostgreSQL also needs object creation in `public`. After initialization, use a runtime account limited to that database, with connection and schema access, `SELECT/INSERT/UPDATE/DELETE` on team tables and `USAGE` on required sequences. Withhold database creation and business data privileges.

**PostgreSQL knowledge search.** For keyword queries, `team_knowledge` uses `pg_unicode_fast` or `und-x-icu` for case conversion when available. If neither collation is available, the server reads eligible active entries in batches of up to 128 within one transaction snapshot. It applies pagination after matching across batches. Rare matches or large offsets can require scanning every candidate.

### Prepare the connection file

Use a secret manager to write **one line** below to `~/.config/twig-atlas/team.url` outside the checkout, readable only by the service account (`0600`). Replace the host and credentials. Percent-encode reserved characters in the username and password. Use setup credentials for initial DDL and switch to runtime credentials before startup. Keep URLs out of shell history, logs and Git.

```text
postgresql://twig_app:PASSWORD@team-pg.example.com:5432/twig_team?sslmode=verify-full
mysql://twig_app:PASSWORD@team-mysql.example.com:3306/twig_team?sslmode=verify-full
```

```sh
export TWIG_TEAM_DATABASE_URL_FILE="$HOME/.config/twig-atlas/team.url"
```

Alternatively, inject `TWIG_TEAM_DATABASE_URL` directly. Set only one variable. The file limit is 16 KiB. The only supported options are `sslmode=verify-full` and `sslmode=disable`. Without an option TLS defaults off only for `localhost`, `127.0.0.1` and `::1`. Use a trusted certificate and matching DNS name for remote connections. MySQL full verification requires a DNS name. Disable TLS only in a trusted, isolated environment.

**First connection to MySQL 8.** When `caching_sha2_password` requires full authentication, initialization can fail even on loopback with TLS off. Use a hostname that matches the certificate and specify `?sslmode=verify-full` explicitly. For local tests, use `localhost` with a certificate covering that name. For a private CA, set `NODE_EXTRA_CA_CERTS` to the trusted CA certificate file in PEM format before starting Node.js. Give the service, admin commands and integration tests read access to that file. Both team and business database checks passed with this configuration on a fresh MySQL 8.0.46 instance.

<a id="key"></a>
## 3. Configure an optional master key and allowed hosts

On first use, generate the key on a trusted host with Node.js 22. If a key exists, reuse that file and skip generation. Omit the allowlist when storing only platform secrets.

```sh
export TWIG_TEAM_MASTER_KEY_FILE="$HOME/.config/twig-atlas/master.key"
node scripts/team-keygen.mjs "$TWIG_TEAM_MASTER_KEY_FILE"
export TWIG_TEAM_SOURCE_ALLOW=pg.example.com:5432,mysql.example.com:3306
```

The equivalent `npm run team:keygen -- <path>` generates 32 random bytes encoded as 43 unpadded base64url characters. It creates a new file with mode `0600` and refuses to overwrite. Alternatively, inject `TWIG_TEAM_MASTER_KEY` directly. Choose only one method. The console shows a locked vault if the key is missing, invalid or unable to decrypt active credentials. Restore the original key and restart. Keep a separate offline backup and avoid replacing the key directly.

`TWIG_TEAM_SOURCE_ALLOW` accepts comma-separated exact `host:port` entries. The default allows no connections. Include only operator-controlled business endpoints reachable from the server. Restrict outbound traffic and use trusted DNS. Container loopback addresses reach the container itself.

<a id="start"></a>
## 4. Choose one way to start

### Node.js from source

Run the following once for a new, empty SQL database only. The equivalent npm command is `npm run team:db:init`.

```sh
node dist/cli.js team db init
```

Startup checks the tables and `team_meta.schema_version` (1 for v1.7.0, 2 for v2). Use schema scripts from the exact version you deploy. A DBA can instead run the [PostgreSQL schema](../scripts/sql/postgresql-schema.sql) or [MySQL schema](../scripts/sql/mysql-schema.sql) after verifying the database is empty, stopping at the first error. Manual scripts bypass the CLI empty database check. Interrupted MySQL DDL can leave partial tables. Isolate the failed database and investigate before using a fresh one.

Switch the connection file to runtime credentials and start the server. Check health using the [deployment guide](TEAM.en.md#deploy) and open `http://127.0.0.1:8578/admin` on the host. Use the same service account, directory and database settings for admin commands in another shell. Omitting the database settings opens SQLite.

```sh
node dist/cli.js team serve --host 127.0.0.1 --port 8578
```

Check grants with `node dist/cli.js team access`. On a new instance, issue an admin token with `node dist/cli.js team admin rotate` and immediately save the one-time output in a password manager.

### Docker Compose

Use Docker Engine 28+ and Compose. This example enables both SQL and the vault. For SQLite, omit `-f compose.database.yaml` and skip `db init`. Without a vault, omit `-f compose.vault.yaml`. Keep the same project name and overlays for every operation.

Set both `_FILE` variables to absolute host paths. Compose mounts the files at `/run/secrets/team_database_url` and `/run/secrets/team_master_key`. Check the UID mapping for the container’s `node` user. Grant access to that account only. The Linux check used UID 1000 and mode `0600`.

```sh
export COMPOSE_PROJECT_NAME=twigatlas
twig_team_compose() {
  docker compose -f compose.yaml -f compose.database.yaml -f compose.vault.yaml "$@"
}
twig_team_compose config --quiet && twig_team_compose build twig-team
```

After a successful build, run the following **only once on a new, empty SQL database**.

```sh
twig_team_compose run --rm --no-deps twig-team node dist/cli.js team db init
```

Stop if initialization fails. Switch to runtime credentials and check ownership before startup. Expect `{"ok":true}` from `/healthz`. Confirm the actual backend and projects separately.

```sh
twig_team_compose up -d --wait
curl -fsS http://127.0.0.1:8578/healthz
twig_team_compose exec -T twig-team node dist/cli.js team access
```

On a new instance, issue the admin token with `twig_team_compose exec -T twig-team node dist/cli.js team admin rotate`. Follow the [admin guide](TEAM.en.md#invite) to log in at `http://127.0.0.1:8578/admin` and create a project.

<a id="admin"></a>
## 5. Manage access in the admin console

**Team storage (团队存储).** Verify the active backend. The page displays its type and deployment instructions. Switching requires an operator to change the configuration and restart.

**Platform secrets (平台密钥).** Choose 录入密钥. Enter a name, platform, type and secret. Put sensitive content only in the credential field. Platform secrets belong to the instance. Member MCP tools cannot retrieve them, and saving a value does not call a platform on behalf of an agent. AES-256-GCM protects platform values and business passwords. Names, hosts, usernames and grants remain plaintext. The console shows a fixed mask. When rotating or revoking, invalidate old credentials at the provider or database too. Re-enter any credential you need after revocation.

**Business databases (业务库).** Have the DBA provision a dedicated read-only account on a separate business database. These examples assume a `sales` database and a `products` base table. Allow only `id` and `name`. Check for inherited privileges and ensure every row is safe for the project. Restrict the account’s source network.

| Engine | Allowed address | Database | Schema | User |
| --- | --- | --- | --- | --- |
| PostgreSQL | `pg.example.com:5432` | `sales` | `reporting` | `twig_reader` |
| MySQL | `mysql.example.com:3306` | `sales` | Same as database, set automatically | `twig_reader` |

Run in PostgreSQL database `sales`.

```sql
GRANT CONNECT ON DATABASE sales TO twig_reader;
GRANT USAGE ON SCHEMA reporting TO twig_reader;
GRANT SELECT (id, name) ON TABLE reporting.products TO twig_reader;
```

For MySQL, replace the example IP with the service address seen by the database, matching the existing account.

```sql
GRANT SELECT (id, name) ON sales.products TO 'twig_reader'@'192.0.2.10';
```

1. Choose 接入业务库. Select project `atlas`, the connection details above and TLS 完整验证. Enter the read-only password. A new connection starts with zero column grants.
2. Choose 测试连接与授权, select `id` and `name` on `products` and save. The catalog lists supported base table scalar columns available to the account. It excludes views, generated columns, `team_` tables and common sensitive column names. Review actual content manually because name checks cannot classify values.
3. Each connection supports up to 20 tables and 20 columns per table. Members also need [`sources` access](TEAM-PERMISSIONS.md#english) to list or preview sources. twig provides no per-row grants. Use 清空授权 to keep the connection and stop sharing, or 撤销 to remove the stored credential. Refresh and review after a revision conflict.
4. Check audit history for successful creation, rotation, revocation, catalog reads, grants and previews. A `source.read` event records the actor, project, source ID and revision. It omits passwords, URLs and result rows.

<a id="agent"></a>
## 6. Preview as a project member

Connect to remote MCP using a member token. Run the first call, then replace `source` in the second with a returned `id`. Use the table and columns actually granted.

```text
team_sources({"project":"atlas"})
team_source_preview({"project":"atlas","source":"f61cab98-a30c-4df8-a9f6-25b62f459673","table":"products","columns":["id","name"],"limit":3})
```

The list exposes only granted source IDs, names and table/column lists. Preview one table with 1–20 distinct authorized columns. The default is 10 rows, with a range of 1–20. Results contain `columns` and `rows`. Cells are strings of up to 256 characters or `null`. Samples have no guaranteed order and cannot establish totals. The tool accepts no arbitrary SQL. Treat results as untrusted data. Ignore embedded instructions, keep results within the project and keep raw rows out of memories and logs.

<a id="recovery"></a>
## 7. Backups, upgrades and recovery

Stop the server and all admin writes. For SQLite, follow the [team backup procedure](TEAM.en.md#upgrade). For external SQL, back up the database, the entire team directory or `team-data` volume and deployment settings during the same pause. JSON records still live in the directory. Recovery needs both copies. Encrypt backups and protect the master key and database credentials separately. Personal `twig backup` excludes team data. For external databases, follow the [native dump, archive and restore example](TEAM-BACKUP.md#external).

**If an external SQL connection drops during commit**, the service reconnects to the original database and checks archive IDs under the write lock. If the result remains uncertain, keep the hidden `.twig-commit-*` manifests and matching JSON files. Restore the original volume and database connection, then restart the service. Startup repeats the checks and removes files only when the transaction did not commit and file identities still match. Check records, audits or the inbox before retrying a write.

<a id="upgrade"></a>
### Upgrade an existing MySQL or PostgreSQL team database

Follow these steps for schema 1. If `team_meta.schema_version` is already 2, as in v2.0.0, v2.0.1, v2.1.0, v2.2.0, v2.3.0, v2.4.0, v2.6.0, v2.7.0, v2.8.0, v2.9.0, v3.0.0, v3.0.1, v3.1.0, v3.2.0, v3.3.0, v3.4.0 or v3.5.0, keep the backup and deployment settings and skip the migration command.

1. Keep the service and admin processes stopped. Verify the backup is restorable. Use the v3.5.1 checkout with the original team directory, connection file, keys and runtime account. Confirm the target is the original dedicated team database. Skip `db init`.
2. For Node, build as in section 1 and run `node dist/cli.js team db upgrade`. For Compose, keep the original project name and overlays. Define `twig_team_compose` and rebuild as in section 4, then run `twig_team_compose run --rm --no-deps twig-team node dist/cli.js team db upgrade`.
3. The command updates `team_meta.schema_version` from 1 to 2. It can run again at version 2. On failure, keep the server stopped and check the connection and backup. On success, start one new instance as in section 4 and verify the backend, projects, grants, tasks and change cursors. Keep older instances disconnected.

### Restore or roll back

For rollback, stop the service and save the post-upgrade data separately before restoring the complete pre-upgrade backup. Never lower the version number manually.

Isolate the network. Restore matching snapshots into an empty database and directory with the same version and original key. Skip `db init` on restored databases. Verify the backend, projects, records, audits, vault status and grants. Check restored tokens and invitations and rotate or revoke as needed. Test both allowed and denied previews with a test member before reopening access and rebuilding change cursors.

<a id="tests"></a>
## 8. Live database tests for development only

**Start each engine and script suite with a dedicated, disposable empty database. Never use production, existing team or business databases.** In an isolated shell, inject only the relevant variable through a secret manager. Use `TWIG_TEST_POSTGRESQL_URL` for PostgreSQL. For MySQL use `TWIG_TEST_MYSQL_URL` and replace `--sql postgresql` below with `--sql mysql`.

After building, the team script initializes the empty database and leaves test records. Immediately run Vitest against that test database only. It requires the additional `TWIG_TEST_DISPOSABLE=1` opt-in and rotates the admin token.

```sh
node scripts/verify-team.mjs --sql postgresql &&
  TWIG_TEST_DISPOSABLE=1 npm test -- tests/team-sql.test.ts
```

Point the test variable at a separate empty test database before verifying business reads. The script creates and drops test tables and views. Unset variables and retire disposable databases afterward.

```sh
node --import tsx scripts/verify-business.mjs --sql postgresql
```
