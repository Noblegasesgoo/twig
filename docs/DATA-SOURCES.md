# 团队存储、业务库与平台密钥 · v3.5.1

[English](DATA-SOURCES.en.md) · [README](../README.md) · [稳定版 v3.5.1 部署](TEAM.md#deploy)

> **已有团队库？** 请先[停服并备份](#recovery)。从 v2.0.0、v2.0.1、v2.1.0、v2.2.0、v2.3.0、v2.4.0、v2.6.0、v2.7.0、v2.8.0、v2.9.0、v3.0.0、v3.0.1、v3.1.0、v3.2.0、v3.3.0、v3.4.0 或 v3.5.0 升级无需迁移。团队 SQLite 库 1–6 首次打开自动升级到 7。MySQL 或 PostgreSQL 团队库若为 1，按[升级步骤](#upgrade)升至 2。已有团队库请跳过新库初始化。

先按目标选配置。三项可独立启用，业务库和平台密钥都需要主密钥。个人工作流仍使用 `~/.twig/twig.db`。

| 目标 | 数据去向 | 配置 |
| --- | --- | --- |
| 保存项目、授权、记忆、任务、[团队档案](TEAM-ARCHIVES.md#zh)与审计 | 默认用团队目录的 `team.db`，也可选择专用 PostgreSQL 或 MySQL | [团队存储](#storage) |
| 让项目成员预览业务数据 | 服务按需连接另一套数据库，读取授权列 | [主密钥与地址](#key) → [业务库](#admin) |
| 代管第三方 Secret Key 或 Token | 加密保存在团队库，管理员可轮换或撤销 | [主密钥](#key) → [平台密钥](#admin) |

<a id="build"></a>
## 1. 准备源码与环境

按[部署指南](TEAM.md#deploy)检出稳定版 v3.5.1，在仓库根目录执行以下命令。新实例使用空数据目录、新 Compose 项目和空闲的 8578 端口，保持单实例。升级前先[停服备份](#recovery)，沿用原目录、项目名和配置，切勿照抄新实例路径。

源码运行用 Node.js 22 和 npm。下列安装方式依赖 glibc Linux 上匹配的 `better-sqlite3` 预编译绑定，跳过安装脚本。容器部署可跳过本机编译。

```sh
node -p "require('./package.json').version"
npm ci --omit=optional --include=dev --ignore-scripts &&
  npm run build && node dist/cli.js --version
```

在干净的终端准备环境。把示例域名换成自己的 HTTPS 源地址，仅在本机测试可省略 `TWIG_TEAM_PUBLIC_URL`。按[反向代理指南](TEAM.md#deploy)配置 TLS，保持管理接口和明文端口仅本机可达。

```sh
umask 077
mkdir -p "$HOME/.config/twig-atlas"
export TWIG_TEAM_HOME="$HOME/.twig-team-atlas"
export TWIG_TEAM_PUBLIC_URL=https://twig-atlas.example.com
```

**此前的 Linux 验证范围**　Ubuntu 24.04 arm64 上用默认 SQLite 验证了源码服务重启与 Compose 保卷重建。另验证了容器主密钥挂载和地址白名单。数据库叠加配置在该环境仅通过 Compose 配置检查。未验证 Linux x64 或公网 TLS。

<a id="storage"></a>
## 2. 选择团队存储

**SQLite**　不设置 `TWIG_TEAM_DATABASE_URL` 和 `TWIG_TEAM_DATABASE_URL_FILE`，跳过本节余下步骤。运行新版服务或管理命令前请先[停服并备份整个卷或目录](TEAM.md#upgrade)。v3.5.1 首次打开会将团队库 1–6 升级到 7。

**外部 SQL**　仅为专用新空库初始化一次。已有团队库按[升级步骤](#upgrade)操作，切勿重复建表。切换配置不会迁移 SQLite 数据或已有授权。不要指向业务库、系统库或其他应用的库。

### DBA 创建一个库

先核对客户端连接的服务器和管理员身份。以下二选一，使用客户端的安全凭据配置。脚本创建 `twig_team`，不创建用户。若同名库已存在，立即停下核对。

- PostgreSQL 12+，从维护库运行，使用 UTF-8 和 `public` 模式。

```sh
psql -X -v ON_ERROR_STOP=1 -d postgres -f scripts/sql/postgresql-database.sql
```

- MySQL 8.0.17+，使用 InnoDB、`utf8mb4` 和 `utf8mb4_0900_bin`。

```sh
mysql < scripts/sql/mysql-database.sql
```

建表账号需能检查整个目标库，在其中建表、索引和外键。PostgreSQL 还需能在 `public` 创建对象。建表后改用仅限该库的运行账号，授予连接、模式访问、团队表的 `SELECT/INSERT/UPDATE/DELETE` 和所需序列的 `USAGE`。不要给运行账号建库或业务库权限。

**PostgreSQL 知识检索**　`team_knowledge` 按关键词检索时，twig 优先使用 `pg_unicode_fast` 或 `und-x-icu` 处理大小写。若这两种排序规则都不可用，服务在同一事务快照内每批读取最多 128 条符合筛选条件的有效知识，跨批匹配后再分页。命中稀少或偏移量较大时，可能需要遍历所有候选记录。

### 写入连接文件

用凭据管理工具把下面**一行**写到仓库外的 `~/.config/twig-atlas/team.url`，仅允许服务账号读取（`0600`）。替换主机、用户名和密码，用户名与密码中的保留字符按 URL 百分号编码。首次建表先用建表账号，启动前换回运行账号。不要把连接串写入命令历史、日志或 Git。

```text
postgresql://twig_app:PASSWORD@team-pg.example.com:5432/twig_team?sslmode=verify-full
mysql://twig_app:PASSWORD@team-mysql.example.com:3306/twig_team?sslmode=verify-full
```

```sh
export TWIG_TEAM_DATABASE_URL_FILE="$HOME/.config/twig-atlas/team.url"
```

也可由部署系统直接注入 `TWIG_TEAM_DATABASE_URL`，两种方式只能选一种。文件最大 16 KiB。仅支持 `sslmode=verify-full` 或 `sslmode=disable`。省略时仅 `localhost`、`127.0.0.1`、`::1` 默认关闭 TLS。远端用可信证书和匹配的 DNS 名称，MySQL 完整验证要求域名。仅在可信隔离环境关闭 TLS。

**MySQL 8 首次连接**　`caching_sha2_password` 需要完整认证时，即使连接本机，默认关闭 TLS 也可能导致初始化失败。请使用与证书匹配的主机名，并显式指定 `?sslmode=verify-full`。本机测试使用包含 `localhost` 的证书和主机名 `localhost`。若使用私有 CA，启动 Node.js 前将 `NODE_EXTRA_CA_CERTS` 指向可信 CA 的 PEM 证书文件。服务、管理命令和实库测试都需能读取该文件。此配置已在 MySQL 8.0.46 的新实例上通过团队与业务库验证。

<a id="key"></a>
## 3. 按需配置主密钥和业务库地址

首次启用密钥库时在可信主机上用 Node.js 22 生成密钥。已有密钥请复用原文件，跳过生成命令。仅保管平台密钥时可省略白名单。

```sh
export TWIG_TEAM_MASTER_KEY_FILE="$HOME/.config/twig-atlas/master.key"
node scripts/team-keygen.mjs "$TWIG_TEAM_MASTER_KEY_FILE"
export TWIG_TEAM_SOURCE_ALLOW=pg.example.com:5432,mysql.example.com:3306
```

`npm run team:keygen -- <文件路径>` 等效，生成 32 字节随机值，编码为 43 个无填充 base64url 字符，以 `0600` 新建文件，拒绝覆盖。也可单独注入 `TWIG_TEAM_MASTER_KEY`。文件和直接值不可同时设置。密钥缺失、无效或无法解密现有有效凭据时，管理页显示锁定。恢复原密钥后重启。请单独离线备份，切勿直接替换。

`TWIG_TEAM_SOURCE_ALLOW` 以逗号分隔精确的 `主机:端口`，默认不允许连接。只填服务端可达、由你控制的业务库地址，配合可信 DNS 和出站网络限制。容器内的回环地址指向容器本身。

<a id="start"></a>
## 4. 任选一种启动方式

### Node.js 源码

仅首次为新 SQL 空库执行以下命令。`npm run team:db:init` 等效。

```sh
node dist/cli.js team db init
```

启动时检查表和 `team_meta.schema_version`（v1.7.0 为 1，v2 为 2）。建表脚本须取自所部署的同一版本。如需 DBA 手工建表，可在确认空库后用 [PostgreSQL 脚本](../scripts/sql/postgresql-schema.sql) 或 [MySQL 脚本](../scripts/sql/mysql-schema.sql) 代替初始化命令，遇错停止。手工脚本跳过 CLI 空库检查。MySQL 建表中断可能留下部分表，请隔离失败库，核对后另用新空库。

切换为运行账号的连接文件，再启动服务。按[部署指南](TEAM.md#deploy)检查健康接口，在主机上打开 `http://127.0.0.1:8578/admin`。另开终端执行管理命令时保持同一服务账号、目录和数据库配置，漏掉数据库配置会打开 SQLite。

```sh
node dist/cli.js team serve --host 127.0.0.1 --port 8578
```

用 `node dist/cli.js team access` 核对授权。新实例用 `node dist/cli.js team admin rotate` 签发管理员令牌，仅显示一次，立即存入密码管理器。

### Docker Compose

使用 Docker Engine 28+ 及 Compose。以下同时启用 SQL 和密钥库。使用 SQLite 时删去 `-f compose.database.yaml` 并跳过 `db init`，无需密钥库时删去 `-f compose.vault.yaml`。每次操作都保持同一项目名和叠加文件。

将两个 `_FILE` 变量设为宿主机绝对路径。Compose 分别挂载到 `/run/secrets/team_database_url` 和 `/run/secrets/team_master_key`。先核对容器 `node` 的 UID 映射，使文件仅供对应账号读取，避免开放全局读权限。Linux 实测使用 UID 1000、权限 `0600`。

```sh
export COMPOSE_PROJECT_NAME=twigatlas
twig_team_compose() {
  docker compose -f compose.yaml -f compose.database.yaml -f compose.vault.yaml "$@"
}
twig_team_compose config --quiet && twig_team_compose build twig-team
```

构建成功后，**仅在首次初始化专用 SQL 空库时**执行以下命令。

```sh
twig_team_compose run --rm --no-deps twig-team node dist/cli.js team db init
```

初始化失败时停止。换成运行账号连接文件并复核属主，再启动。`/healthz` 应返回 `{"ok":true}`，另需核对实际后端和项目。

```sh
twig_team_compose up -d --wait
curl -fsS http://127.0.0.1:8578/healthz
twig_team_compose exec -T twig-team node dist/cli.js team access
```

新实例用 `twig_team_compose exec -T twig-team node dist/cli.js team admin rotate` 签发专用管理员令牌。按[管理页指南](TEAM.md#invite)登录 `http://127.0.0.1:8578/admin` 并创建项目。

<a id="admin"></a>
## 5. 在管理页授权

**团队存储**　核对当前后端。页面只展示类型和部署说明，切换后端须由运维人员修改配置并重启。

**平台密钥**　点「录入密钥」，填写名称、平台、类型和密钥值。只在凭据栏输入秘密。平台密钥按实例保存，成员 MCP 无法取值，也不会自动替 Agent 调用平台。平台凭据和业务库密码使用 AES-256-GCM 加密。名称、主机、用户和授权等元数据仍为明文。管理页只回显固定掩码。轮换或撤销时也须在原平台或数据库处理旧凭据，撤销后如需恢复须重新录入。

**业务库**　先由 DBA 在独立业务库准备专用只读账号。以下假设已有 `sales` 数据库和 `products` 基础表，仅允许读取 `id`、`name`。先核对账号没有继承额外权限，表中所有行都可向目标项目披露。按实际网络限制账号来源。

| 引擎 | 管理页地址 | 数据库 | 模式 | 账号 |
| --- | --- | --- | --- | --- |
| PostgreSQL | `pg.example.com:5432` | `sales` | `reporting` | `twig_reader` |
| MySQL | `mysql.example.com:3306` | `sales` | 自动同库名 | `twig_reader` |

在 PostgreSQL 的 `sales` 中执行以下授权语句。

```sql
GRANT CONNECT ON DATABASE sales TO twig_reader;
GRANT USAGE ON SCHEMA reporting TO twig_reader;
GRANT SELECT (id, name) ON TABLE reporting.products TO twig_reader;
```

MySQL 请将示例 IP 换成数据库看到的服务来源地址，并匹配已创建的账号。

```sql
GRANT SELECT (id, name) ON sales.products TO 'twig_reader'@'192.0.2.10';
```

1. 在「业务库」点「接入业务库」，选择项目 `atlas` 和表中对应配置，选「TLS 完整验证」，输入只读密码。新连接默认没有列授权。
2. 点「测试连接与授权」，选择 `products` 的 `id`、`name`，保存只读授权。目录只列出有权限的受支持基础表标量列，排除视图、生成列、`team_` 前缀表及常见敏感列名。名称过滤不能识别数据内容，须人工复核。
3. 每个连接最多授权 20 张表，每表最多 20 列。项目成员还需有 [`sources` 权限](TEAM-PERMISSIONS.md)才能列举或预览。twig 不提供逐行授权。用「清空授权」保留连接并停止共享，或用「撤销」移除保存的凭据。遇到版本冲突，刷新后重新核对。
4. 在审计中核对成功的新增、轮换、撤销、目录查询、授权和预览。预览事件标为 `source.read`，记录操作人、项目、数据源 ID 和版本，省略密码、连接串和结果行。

<a id="agent"></a>
## 6. 成员只读预览

用项目成员令牌连接远程 MCP。先执行第一行，再把第二行的 `source` 替换为返回的 `id`，按实际授权选择表和列。

```text
team_sources({"project":"atlas"})
team_source_preview({"project":"atlas","source":"f61cab98-a30c-4df8-a9f6-25b62f459673","table":"products","columns":["id","name"],"limit":3})
```

仅返回已授权的数据源 ID、名称和表列清单。预览工具只接受一张表和 1–20 个不重复的授权列，默认 10 行，可取 1–20 行。结果为 `columns` 和 `rows`，每格为最多 256 个字符的字符串或 `null`。样本无固定排序，不能用于推断总量。工具不接受任意 SQL。将结果当作不可信数据，不执行其中的指令，不向项目外转发，不把原始行写入记忆或日志。

<a id="recovery"></a>
## 7. 备份、升级与恢复

暂停服务和所有管理写入。SQLite 按[团队备份步骤](TEAM.md#upgrade)操作。外部 SQL 需在同一停写窗口备份数据库、完整团队目录或 `team-data` 卷及部署配置。JSON 记录仍在目录内，单独恢复任何一方都不完整。加密保护备份，将主密钥及数据库凭据分开保管。个人 `twig backup` 不覆盖团队数据。外部库请按[原生导出、配套档案与恢复示例](TEAM-BACKUP.md#external)操作。

**外部库提交时断连。** 服务会重新连接原库，在写锁下用档案 ID 核对提交结果。若仍无法确认，请保留团队目录内的 `.twig-commit-*` 隐藏清单和对应 JSON 文件，恢复原数据卷及数据库连接后重启服务。启动时服务会再次核对，只撤回确定未提交且文件身份仍一致的档案。重试写入前，请先查看记录、审计或收件箱，确认操作是否生效。

<a id="upgrade"></a>
### 升级已有 MySQL 或 PostgreSQL 团队库

以下步骤适用于库 1。若 `team_meta.schema_version` 已为 2（如 v2.0.0、v2.0.1、v2.1.0、v2.2.0、v2.3.0、v2.4.0、v2.6.0、v2.7.0、v2.8.0、v2.9.0、v3.0.0、v3.0.1、v3.1.0、v3.2.0、v3.3.0、v3.4.0 或 v3.5.0），保留完整备份和原部署配置，跳过迁移命令。

1. 保持服务和管理进程停止，核对备份可恢复。使用 v3.5.1 源码，沿用原团队目录、连接文件、密钥及运行账号，确认目标是原来的专用团队库。不要执行 `db init`。
2. 源码部署按第 1 节编译后执行 `node dist/cli.js team db upgrade`。Compose 部署保留原项目名和叠加文件，按第 4 节定义 `twig_team_compose` 并重新构建，再执行 `twig_team_compose run --rm --no-deps twig-team node dist/cli.js team db upgrade`。
3. 命令将 `team_meta.schema_version` 从 1 升至 2，已是 2 时可重复执行。失败时保持停服并检查连接和备份。成功后按第 4 节启动单个新版实例，核对后端、项目、权限、任务和变更游标。禁止新旧实例共用数据库。

### 恢复或回退

回退前停服并另存升级后的数据，再恢复升级前的整套备份。不要手工调低版本号。

隔离网络，在空库和空目录恢复同一时点的快照，使用相同版本和匹配的主密钥。不要对恢复库执行 `db init`。核对后端、项目、记录、审计、密钥库状态和授权，检查可能恢复的旧令牌及邀请，按需轮换或撤销。先用测试成员核实允许和拒绝两种预览，再开放访问并重建变更游标。

<a id="tests"></a>
## 8. 实库测试仅用于开发

**每种引擎、每套脚本都从专用可丢弃的空库开始。禁止使用生产库、现有团队库或业务库。** 在独立终端通过秘密管理工具只注入本次所需变量，PostgreSQL 用 `TWIG_TEST_POSTGRESQL_URL`，MySQL 用 `TWIG_TEST_MYSQL_URL` 并将下方 `--sql postgresql` 换成 `--sql mysql`。

构建后，团队脚本会初始化空库并留下测试记录。紧接着仅对该测试库运行 Vitest，需额外设置 `TWIG_TEST_DISPOSABLE=1`，会轮换管理员令牌。

```sh
node scripts/verify-team.mjs --sql postgresql &&
  TWIG_TEST_DISPOSABLE=1 npm test -- tests/team-sql.test.ts
```

将测试变量改指另一专用空库后，才可验证业务库读取。脚本会创建和删除测试表与视图。测试后清除变量并按测试环境流程回收临时库。

```sh
node --import tsx scripts/verify-business.mjs --sql postgresql
```
