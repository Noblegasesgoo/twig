# 团队备份与恢复 · Team backup and restore

[中文](#zh) · [English](#en) · [MySQL / PostgreSQL](#external)

v3.5.1 团队功能档案的每次修订和每次接受的运行状态更新都写入团队库和 `records/`。请在同一停写窗口备份，恢复后用 `team_archive_read` 抽查最新和历史版本。个人版备份不含这些档案。

In v3.5.1 each feature archive revision and each accepted run update go into the team database and `records/`. Back up both while writes are stopped. After restoring, check current and past revisions with `team_archive_read`. Personal backups exclude these archives.

<a id="zh"></a>
## SQLite 团队库

**先停止所有团队服务、后台作业和主机管理操作。** 保持停写直到同一批次的备份完成。用团队运行账号在受信任、仅本人可写的本地目录操作，确保内存和磁盘充足。以下团队命令自 v2.9.0 起在主机 CLI 提供，v3.5.1 沿用此流程，源码构建后可用 `node dist/cli.js` 代替 `twig`。Web 和 MCP 没有这些入口。个人版 `twig backup` 不含团队数据。

1. 核实部署使用默认 SQLite、团队目录以及对应版本。目录优先级为 `--data-dir`、`TWIG_TEAM_HOME`、`~/.twig-team`。若设置了 `TWIG_TEAM_DATABASE_URL` 或 `TWIG_TEAM_DATABASE_URL_FILE`，三个命令都会拒绝运行，按[外部库流程](#external)操作。不要通过取消配置来备份遗留的 SQLite 文件。
2. 使用下方示例，在独立目录创建备份。将返回的 `sha256` 保存在受保护的独立记录中。备份含成员凭据摘要、邀请和租约摘要、权限、私有消息、个人记忆、审计、明文历史与集成密文。**整个备份需加密保存**。分别保管部署配置、数据库凭据和原集成主密钥。工具不读取主密钥，不复制无关文件，不校验解密能力。
3. 恢复演练时，在隔离环境先核对独立保存的摘要，执行预演，最后恢复到全新目录。目标父目录须已存在，目标自身即使为空也不能存在，不能嵌套在源内。请使用绝对路径，避开链接和 `..`。不要把服务指向备份目录。
4. 使用与快照匹配的服务和主机工具打开恢复库。v3.5.1 沿用团队 SQLite 7、外部库 2 及现有备份格式，但旧程序可能不认识新增记录或权限。切勿用旧版打开新版快照。参见[跨主机演练](DEPLOYMENT.md#recovery)。检查下方清单，保留原库和原备份，确认无误后才切换一个实例。回退时先另存新写入，再恢复升级前整套快照和对应程序，切勿混用不同时间点的库与档案。

<a id="en"></a>
## SQLite team database

**Stop all team servers, jobs and host admin writes** for the entire backup window. Run as the service account in trusted local directories writable only by that account. Check free RAM and disk space. These host-only team commands are available in v2.9.0, v3.0.0, v3.0.1, v3.1.0, v3.2.0, v3.3.0, v3.4.0 and v3.5.1. A source build can use `node dist/cli.js` in place of `twig`. Web and MCP do not expose them. Personal `twig backup` excludes team data.

1. Confirm the actual backend, version and home directory. `--data-dir` takes precedence over `TWIG_TEAM_HOME`, then `~/.twig-team`. All three commands reject either database URL variable, including `TWIG_TEAM_DATABASE_URL_FILE`. Follow the [external database procedure](#external). Removing the configuration could select a stale SQLite file.
2. Create a separate backup using the example below. Store the returned `sha256` in an independent protected record. **Encrypt the entire backup at rest.** It contains credential, invitation and lease hashes, access rules, private messages, personal memories, audit events, plaintext history and encrypted integrations. Keep deployment settings, database credentials and the original integration master key separately. The commands never load that key, copy unrelated files or test decryption.
3. Rehearse recovery in isolation. Check against the independent digest, run the dry run, then restore to a fresh path. The parent must exist. Even an empty destination or a child of the source is rejected. Use absolute paths without links or `..`. Never start the service on the backup directory.
4. Open the recovered database with server and host tools matching the snapshot. v3.5.1 keeps SQLite schema 7, external schema 2 and the existing backup format. Older binaries may miss new records or access rules. Never open a newer snapshot with an older binary. See the [cross-host drill](DEPLOYMENT.md#recovery). Complete the checks below and keep both original copies before switching a single instance. Before rollback, preserve newer writes separately. Restore the pre-upgrade set and matching binaries together.

### 命令示例 · Commands

```bash
set -eu
umask 077
export TWIG_TEAM_HOME="$HOME/.twig-team"
snapshot="$HOME/twig-recovery-01"
target="$HOME/twig-rehearsal-01"
twig team backup --output "$snapshot"
```

从独立记录输入原摘要。校验和预演均不写入目标。
Enter the original digest from the independent record. Verification and dry run leave the destination untouched.

```bash
read -r digest
twig team verify --input "$snapshot" --sha256 "$digest"
twig team --data-dir "$target" restore --input "$snapshot" --sha256 "$digest" --dry-run
twig team --data-dir "$target" restore --input "$snapshot" --sha256 "$digest"
twig team --data-dir "$target" access
twig team --data-dir "$target" invite list
```

### 边界与故障处理 · Limits and failures

- 支持 POSIX 本地文件系统，标准 SQLite 团队库 7，默认回滚日志模式。备份连接需要可写权限以持有独占锁。数据库上限 512 MiB，单份 JSON 4 MiB，清单 64 MiB。较大、定制结构、旧版或 WAL 库请停服后使用[完整卷快照](TEAM.md#upgrade)，连同日志保留，勿手工删除日志或降低版本。
- `manifest.json` 记录数据库及五类 JSON 文件的 SHA-256。校验检查库结构、完整性、外键、集成封装、各表与档案的对应关系，以及当前任务和同项目依赖是否与最新任务事件一致。支持 SQLite 通过 `ANALYZE` 创建的标准统计表。没有独立摘要时只能检测不一致，无法识别整套替换。只恢复来源可信的备份。失败时停止切换，排查日志、缺档、链接、权限和空间。异常断电可能留下同级 `.twig-team-*` 暂存目录，应隔离检查。
- Use local POSIX storage, stock SQLite team schema 7 and default rollback journaling. Backup needs write access to take an exclusive lock. Limits are 512 MiB per database, 4 MiB per JSON event and 64 MiB per manifest. For larger, custom, older or WAL databases, take an [offline volume snapshot](TEAM.en.md#upgrade) with journals intact. Never delete journals or lower version markers.
- `manifest.json` records SHA-256 for the database and every file in the five archive categories. Checks cover schema, integrity, foreign keys, integration envelopes, correspondence between rows and files, and whether each task and its in-project dependencies match the latest task event. Standard SQLite statistics tables created by `ANALYZE` are supported. Without an independent digest a complete replacement can go undetected. Only restore trusted backups. On failure, stop the cutover and investigate journals, missing files, links, permissions and space. A power loss may leave a sensitive sibling `.twig-team-*` staging directory. Isolate and inspect it.

<a id="external"></a>
## PostgreSQL / MySQL

在同一停写窗口导出专用团队库和五类档案。示例使用 Bash、`shasum` 与原生客户端。先根据[数据库指南](DATA-SOURCES.md#storage)核对主机、TLS、账号及专用库名，使用客户端安全凭据文件。以下以 `twig_team` 为源，恢复到 DBA 新建的 `twig_recovered`。不要把 URL 或密码写入命令。备份和恢复分别选择对应引擎。任何一步失败，隔离该批次，换新目录和新库重试。

Export the dedicated team database and five archive categories in the same stopped window. The example uses Bash, `shasum` and native clients. Confirm the server, TLS, accounts and database against the [database guide](DATA-SOURCES.en.md#storage). Use secure client credential files. The example backs up `twig_team` and creates a fresh `twig_recovered` as DBA. Keep URLs and passwords out of commands. Select the matching engine at both ends. On any failure, isolate the incomplete set and retry with fresh destinations.

```bash
set -euo pipefail
umask 077
engine=postgresql   # or mysql
src="${TWIG_TEAM_HOME:?set the absolute path to the stopped team home}"
batch="$HOME/twig-native-01"
mkdir "$batch"
mkdir "$batch/archive"
case "$engine" in
  postgresql) pg_dump -Fc -f "$batch/postgresql.dump" twig_team ;;
  mysql) mysqldump --single-transaction --no-tablespaces --set-gtid-purged=OFF \
    --default-character-set=utf8mb4 twig_team > "$batch/mysql.dump" ;;
  *) exit 1 ;;
esac

copy_archives() (
  shopt -s nullglob dotglob
  test -d "$1" && test ! -L "$1" || exit 1
  for dir in records memories tasks invitations audit; do
    from="$1/$dir"
    test ! -L "$from" || exit 1
    test -e "$from" || continue
    test -d "$from" || exit 1
    mkdir "$2/$dir"
    for file in "$from"/*; do
      [[ ${file##*/} =~ ^[a-f0-9-]{36}\.json$ ]] || exit 1
      [[ -f "$file" && ! -L "$file" ]] || exit 1
      test -n "$(find "$file" -links 1 -print)" || exit 1
      cp "$file" "$2/$dir/"
    done
  done
)
copy_archives "$src" "$batch/archive"

checksums() (
  cd "$1"
  shasum -a 256 "$engine.dump"
  find archive -type f -print | LC_ALL=C sort | while IFS= read -r path; do
    shasum -a 256 "$path"
  done
)
checksums "$batch" > "$batch/SHA256SUMS"
shasum -a 256 "$batch/SHA256SUMS"
```

单独保管最后一个摘要。恢复时在隔离主机上重新定义上述函数和变量，核对客户端的目标服务器。将 `batch` 设为可信备份路径，从独立记录输入原摘要。
Store the last digest separately. For recovery, define the same functions and variables on an isolated host, check the destination server, set `batch` to the trusted backup and enter the independently recorded digest.

```bash
set -euo pipefail
umask 077
read -r digest
test "$(shasum -a 256 "$batch/SHA256SUMS" | cut -d ' ' -f 1)" = "$digest"
checksums "$batch" | cmp - "$batch/SHA256SUMS"
target="$HOME/twig-native-recovered"
mkdir "$target"
copy_archives "$batch/archive" "$target"
diff -qr "$batch/archive" "$target"
case "$engine" in
  postgresql)
    createdb -T template0 -E UTF8 twig_recovered
    pg_restore --exit-on-error --single-transaction --no-owner --no-privileges \
      -d twig_recovered "$batch/postgresql.dump" ;;
  mysql)
    mysql -e 'CREATE DATABASE twig_recovered CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin'
    mysql --default-character-set=utf8mb4 twig_recovered < "$batch/mysql.dump" ;;
  *) exit 1 ;;
esac
```

原生摘要只验证文件传输。请 DBA 核对源与目标各表计数、库版本、序列及 `file_id` 与五类文件名的对应关系。按部署指南重建最小权限运行账号，配置指向恢复库的新连接文件与新的 `TWIG_TEAM_HOME`，核对实际后端。不要运行 `team db init`。
Native checksums verify file transfer only. Have the DBA compare table counts, schema version, sequences and each `file_id` against the five directories. Recreate least-privilege runtime grants, select the recovered database via a new connection file, set the new `TWIG_TEAM_HOME` and confirm the actual backend. Skip `team db init`.

### 重新开放前 · Before reopening

- 保持网络隔离。核对项目、授权、`twig team permissions <project> <member>`、任务与审计。旧快照可能恢复已撤销的权限、令牌、邀请或租约。逐一检查并撤销不应保留的项目，轮换管理员和有效成员令牌，安全分发新值，避免记入日志。重新挂载原主密钥和地址白名单，核对密钥库及允许和拒绝两种访问。客户端丢弃旧游标，从新快照重建基线。
- Keep the network isolated. Check projects, grants, `twig team permissions <project> <member>`, tasks and audit history. A snapshot may revive revoked grants, tokens, invitations or leases. Revoke unwanted access, review all outstanding invitations and leases, rotate admin and active member tokens, and distribute replacements without logging them. Reattach the original master key and host allowlist, check vault readiness, and test both permitted and denied actions. Clients should discard previous cursors and rebuild their baseline.
