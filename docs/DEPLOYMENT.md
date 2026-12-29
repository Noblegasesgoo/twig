# 团队服务部署与故障恢复 · Deployment and recovery

[中文](#zh) · [English](#en) · [Linux](#linux) · [Docker](#docker) · [四机试点 / Pilot](#pilot) · [异机恢复 / Recovery](#recovery)

<a id="zh"></a>
## v3.5.1 稳定版

请先[检出 v3.5.1](TEAM.md#deploy)，在含 `compose.yaml` 的根目录操作。v2.9.0 不支持新版诊断。先在隔离副本试点，服务与主机工具使用同一构建，**每套数据只允许一个正在服务的实例**。下面的新建示例使用默认 SQLite。已有部署须先核实实际后端、数据目录或卷、配置、凭据和恢复点，停写并[备份](TEAM-BACKUP.md#zh)。不要把运行服务或签发令牌当成探测手段，这些命令可能创建或升级团队库。

- 从 v2.9.0、v3.0.0、v3.0.1、v3.1.0、v3.2.0、v3.3.0、v3.4.0 或 v3.5.0 升级到 v3.5.1 时沿用 SQLite 团队库 7、外部库 2。更早的库参照[升级说明](TEAM.md#upgrade)。MySQL、PostgreSQL 与密钥库按[专用连接和密钥文件](DATA-SOURCES.md)配置。部署、管理和恢复命令须沿用相同环境及叠加文件。不得通过移除连接配置来排障，这会切换到 SQLite。
- `GET /healthz` 检查 HTTP 存活。`GET /readyz` 实际读取团队表，核对库版本、数据目录访问权限、卷可用空间和已有追加目录。匿名响应仅有 200 `{"ok":true}` 或 503 `{"ok":false}`，沿用 Host 和 Origin 校验。运行中若数据目录或 SQLite 文件被同名替换，就绪检查会失败。探针以进程启动时的设备和文件编号为准，不会试写、全量核验档案或验证解密。若启动前就挂错卷，新库也可能就绪。切换前必须核对已知项目和审计。
- `team doctor` 并行匿名 GET 这两个路径，各限 5 秒。地址优先级为 `--url`、`TWIG_TEAM_URL`、本机 `127.0.0.1` 的 `TWIG_TEAM_PORT`（默认 8578）。接受 HTTPS 源或末尾带 `/mcp` 的地址，明文仅限回环。拒绝用户信息、查询参数、片段和跳转。无需令牌，不读取本地团队目录或打开库。`ok`、`live`、`ready` 全真时退出 0，否则退出非零。地址无效时在请求前拒绝。
- 存活失败先核对服务、端口、证书、代理和响应时间。仅就绪失败时先在主机直连，排除旧版本或代理缺路由。用专用管理员令牌进入「部署健康」查看脱敏分项和建议。若数据库故障阻断鉴权，从主机检查挂载、空间、权限、数据库连接与证书。隔离写入后恢复原卷或同批次备份，再复查。切勿反复初始化或删除日志。

<a id="en"></a>
## v3.5.1 stable release

[Check out v3.5.1](TEAM.en.md#deploy) and run commands beside `compose.yaml`. The v2.9.0 release predates these diagnostics. Test an isolated copy first. Use matching host tools and **one active server per dataset**. Fresh examples below use SQLite. For existing deployments, confirm the actual database, directory or volume, configuration, credentials and recovery point. Stop writes and [back up](TEAM-BACKUP.md#en) first. Starting a server or issuing credentials may create or upgrade a database.

- Team SQLite schema 7 and external schema 2 are unchanged from v2.9.0, v3.0.0, v3.0.1, v3.1.0, v3.2.0, v3.3.0, v3.4.0 and v3.5.0. See [earlier upgrades](TEAM.en.md#upgrade). For MySQL, PostgreSQL or a vault, follow the [connection and key file guide](DATA-SOURCES.en.md). Keep the same environment and overlays for service and host commands. Removing the external database configuration would select SQLite.
- `GET /healthz` checks HTTP liveness. `GET /readyz` reads the team tables and checks the schema version, data directory access, free space and existing archive directories. It returns only 200 `{"ok":true}` or 503 `{"ok":false}` to valid anonymous requests. Host and Origin checks still apply. Replacing the data directory or SQLite file while the server is running fails readiness. The check compares device and inode numbers with those seen at startup. It does not test writes, verify all archives or decrypt credentials. An empty database on the wrong volume can still pass if mounted before startup. Verify known projects and audit records before cutover.
- `team doctor` sends both anonymous GETs in parallel with a five-second timeout each. Precedence is `--url`, then `TWIG_TEAM_URL`, then `127.0.0.1` on `TWIG_TEAM_PORT` (default 8578). Supply an HTTPS origin or an address ending in `/mcp`. HTTP is restricted to loopback. User information, query strings, fragments and redirects are rejected. No token, team files or local database are needed. Exit 0 requires `ok`, `live` and `ready` all true. Invalid addresses fail before any request.
- If liveness fails, check the process, port, certificate, proxy and latency. If only readiness fails, probe directly on the host to rule out an older server or missing proxy route. Use the admin-only deployment health view for redacted checks and remediation. If authentication also fails, check mounts, space, permissions, database connectivity and certificates from the host. Stop writes, recover the original volume or a matched snapshot, then retest. Avoid reinitializing storage or removing journals.

<a id="linux"></a>
## Linux 源码 · Source deployment

使用专用非 root 账户、Node.js 22、npm 和带匹配 SQLite 绑定的 glibc Linux。示例假定全新账户、未设置团队变量。仅在私有终端签发并立即保存管理员令牌。示例创建全新目录，若已存在则停止。另开终端执行诊断。

Use a dedicated non-root account, Node.js 22, npm and glibc Linux with a matching bundled SQLite binding. Start with a fresh account and no team variables. Issue the admin token in a private terminal and store it immediately. Stop if the directory already exists. Run diagnostics from a second terminal.

```sh
set -eu
umask 077
npm ci --include=dev --omit=optional --ignore-scripts
npm run build
node scripts/verify-deployment.mjs
export TWIG_TEAM_HOME="$HOME/twig-pilot"
export TWIG_TEAM_PUBLIC_URL=https://twig.example.com
mkdir -m 700 "$TWIG_TEAM_HOME"
node dist/cli.js team admin rotate
node dist/cli.js team serve --host 127.0.0.1 --port 8578
```

```sh
node dist/cli.js team doctor --url http://127.0.0.1:8578
```

长期运行时，将上面的前台进程交给服务管理器。示例为 systemd 用户单元，按实际路径修改，先停前台服务。SQLite 的启动前检查可拦截缺失的库文件。外部库改为检查专用连接文件和卷挂载，勿照抄 SQLite 检查。

For persistent operation, stop the foreground process and supervise the same command. Adapt the paths in this systemd user unit. The SQLite preflight blocks startup on a missing database. For an external database, check the connection file and mount instead.

```ini
[Unit]
Description=twig team pilot

[Service]
WorkingDirectory=%h/src/twig-v300
Environment=TWIG_TEAM_HOME=%h/twig-pilot
Environment=TWIG_TEAM_PUBLIC_URL=https://twig.example.com
UMask=0077
ExecStartPre=/usr/bin/test -s %h/twig-pilot/team.db
ExecStart=/usr/bin/node dist/cli.js team serve --host 127.0.0.1 --port 8578
Restart=on-failure
RestartSec=10
NoNewPrivileges=yes

[Install]
WantedBy=default.target
```

保存为 `~/.config/systemd/user/twig-team.service` 后，执行以下命令。按主机政策配置注销后运行，并验证重启行为。<br>
Save as `~/.config/systemd/user/twig-team.service`. Arrange persistence after logout under host policy and test a restart.

```sh
systemctl --user daemon-reload
systemctl --user enable --now twig-team.service
systemctl --user status twig-team.service
```

<a id="docker"></a>
## Docker Compose

在隔离的 Linux Docker Engine 28+ 和 Compose 上选择全新项目名，先检查 8578 未占用。镜像构建时以 `node` 身份运行同一个脚本。可单独在无外网、无持久卷的容器中复验。保留项目名和 `team-data` 命名卷，不要执行 `down -v`。后续启动前核对卷身份及库文件，避免误用空卷。

On an isolated Linux host with Docker Engine 28+ and Compose, choose a new project name and a free port 8578. Image build runs the same test as the `node` user. Repeat it in a network-isolated container without a persistent volume. Retain the project name and `team-data` volume. Avoid `down -v`. Check the volume identity and database file before subsequent starts.

```sh
set -eu
export TWIG_TEAM_PUBLIC_URL=https://twig.example.com
pilot() { docker compose -p twig-pilot -f compose.yaml "$@"; }
pilot config --quiet
pilot build twig-team
image=$(pilot config --images)
docker run --rm --network none --read-only --cap-drop ALL --tmpfs /tmp:rw,mode=1777 "$image" node scripts/verify-deployment.mjs
pilot up -d --wait --wait-timeout 90
pilot ps
pilot exec -T twig-team node dist/cli.js team doctor
pilot exec -T twig-team node dist/cli.js team admin rotate
```

Compose 每 15 秒运行一次 `team doctor`，超时 10 秒，启动宽限 5 秒，连续 3 次失败标记异常。健康状态本身不会自动修复数据或切换实例。最后一条命令仅在首次签发或主动轮换时执行。<br>
Compose runs `team doctor` every 15 seconds, with a 10-second timeout, a 5-second start period and 3 retries. Unhealthy status alone cannot repair storage or cut over. Run the last command only for initial issuance or deliberate rotation.

<a id="pilot"></a>
## 四机试点 · Four-machine pilot

1. **A** 主机运行唯一服务和同机 HTTPS 反代。替换示例域名，设置 `TWIG_TEAM_PUBLIC_URL` 为实际 HTTPS 源。该变量不会启用 TLS。仅将成员入口暴露给可信网络，保留 Host、Origin、Authorization 和原路径。禁记凭据、正文、邀请与令牌。管理入口仅限主机或受控管理网络。<br>
   **A** hosts the sole server and HTTPS proxy. Substitute the real origin in `TWIG_TEAM_PUBLIC_URL` and configure TLS separately. Expose member routes only to trusted networks. Preserve Host, Origin, Authorization and paths. Keep credentials and bodies out of logs. Restrict admin access to the host or a controlled management network.
2. **B、C、D** 各自使用独立工作区和一次性邀请加入 `pilot`。B、C 为 editor，D 为 reader。各自安全注入 `TWIG_TEAM_TOKEN`，管理员令牌不得交给客户端。按下方示例核对实际权限。远程诊断需额外允许可信来源访问两个探针，若只在 A 上诊断则省略探针转发。<br>
   **B, C and D** join `pilot` from separate workspaces using individual invitations. Give B and C editor access and D reader access. Inject a distinct `TWIG_TEAM_TOKEN` privately on each machine. Keep admin credentials off clients. Check effective permissions as shown below. Enable the two probe paths for trusted callers only when using remote diagnostics.
3. B 创建并领取限定范围的任务，C 验证冲突后接手，D 验证可读且写入被拒绝。A 核对任务、审计和交付结论，重启后复查，再撤销一个试点授权验证旧请求被拒。具体流程见[试运行指南](TEAM-V2.md)。<br>
   B creates and claims a scoped task. C confirms the conflict, then takes over after handoff. D verifies read access and a denied write. A checks tasks, audit and delivery decisions after a restart, then revokes a pilot grant and checks that a stale request fails. See the [handoff examples](TEAM.en.md).

```caddyfile
twig.example.com {
    @members path /join /join/* /messages /team-assets/* /mcp
    reverse_proxy @members 127.0.0.1:8578
    @checks {
        path /healthz /readyz
        remote_ip 192.0.2.0/24
    }
    reverse_proxy @checks 127.0.0.1:8578
}
```

替换示例监控网段，禁用探针缓存。代理未转发时只在 A 上运行 doctor。<br>
Replace the example monitoring subnet. Disable probe caching. Run doctor on A only if these routes are private to the host.

```sh
export TWIG_TEAM_URL=https://twig.example.com/mcp
node dist/cli.js team doctor
node dist/cli.js team my-permissions --project pilot
```

<a id="recovery"></a>
## 异机灾备演练 · Cross-host recovery drill

**SQLite** · 在 A 停止所有写入、服务和主机管理进程。将快照写入独立加密存储。记录停写时间、构建标识、权限、最新任务与审计、独立保存的 SHA-256。用受控加密通道传输到隔离新主机，单独交付原主密钥和配置。示例使用两机上的本地路径 `/srv/twig-dr`，预建 0700 目录，限相应运行账号读写。Compose 模式须核对容器 `node` 的 UID 映射。下方两种方式选择其一。<br>
**SQLite** · Stop all writers, the service and host tools on A. Use separate encrypted storage. Record the freeze time, build ID, access rules, latest tasks and audit entries. Keep the returned SHA-256 independently. Transfer the snapshot securely to an isolated new host, delivering the original master key and configuration separately. Prepare private local storage at `/srv/twig-dr` on each host (0700, service account only). Check the container's mapped `node` UID. Choose one workflow.

**Linux** · 源主机 / source host

```sh
set -eu
umask 077
systemctl --user stop twig-team.service
node dist/cli.js team --data-dir "$HOME/twig-pilot" backup --output /srv/twig-dr/snapshot
```

**Linux** · 新主机 / destination host

```sh
set -eu
umask 077
read -r digest
export TWIG_TEAM_HOME="$HOME/twig-recovered"
node dist/cli.js team verify --input /srv/twig-dr/snapshot --sha256 "$digest"
node dist/cli.js team restore --input /srv/twig-dr/snapshot --sha256 "$digest" --dry-run
node dist/cli.js team restore --input /srv/twig-dr/snapshot --sha256 "$digest"
node dist/cli.js team access
node dist/cli.js team invite list
```

**Compose** · 源主机 / source host

```sh
set -eu
pilot() { docker compose -p twig-pilot -f compose.yaml "$@"; }
pilot stop twig-team
pilot run --no-deps --rm -T -v /srv/twig-dr:/backup twig-team node dist/cli.js team backup --output /backup/snapshot
```

**Compose** · 新主机。使用全新项目与卷，恢复后始终保留 `compose.restore.yaml`。该文件将团队目录设为 `/data/restored`，缺库时拒绝启动。<br>
**Compose** · On the destination host use a fresh project and volume. Retain `compose.restore.yaml` for every subsequent command. This overlay selects `/data/restored` and blocks startup if its database is missing.

```sh
set -eu
read -r digest
standby() { docker compose -p twig-recovery -f compose.yaml -f compose.restore.yaml "$@"; }
offline() { standby run --no-deps --rm -T -v /srv/twig-dr:/backup:ro twig-team node dist/cli.js team "$@"; }
standby config --quiet
standby build twig-team
offline verify --input /backup/snapshot --sha256 "$digest"
offline restore --input /backup/snapshot --sha256 "$digest" --dry-run
offline restore --input /backup/snapshot --sha256 "$digest"
offline access
offline invite list
```

**MySQL / PostgreSQL** · 按[原生备份与恢复](TEAM-BACKUP.md#external)在同一停写窗口保存数据库及全部档案。恢复到专用空库，核对表计数、序列与档案，再指向恢复库和配套卷。不要使用上述 SQLite 命令或恢复叠加文件。<br>
Use the [native backup and recovery procedure](TEAM-BACKUP.md#external) for the database and all archives in the same write freeze. Restore to a dedicated empty database. Verify counts, sequences and archives before selecting that database and matching volume. Skip the SQLite commands and restore overlay.

**切换前** · 保持新主机隔离、旧主机停写。核对项目、授权和操作限制，撤销失效邀请，检查租约，轮换管理员及有效成员令牌。恢复原密钥、白名单与入口配置。源码服务按新目录更新服务单元，Compose 用 `standby up -d --wait`。复查 doctor、已知记录、审计、允许和拒绝操作、集成解密。通过后才切换 HTTPS 入口，客户端丢弃旧游标重新获取快照。记录最后可恢复写入和恢复耗时。失败则保持隔离，另存新写入，恢复同一批次快照及对应版本，防止双写。<br>
**Before cutover** · Keep the destination isolated and the old host fenced. Check projects, grants and restrictions, revoke obsolete invitations, review leases, rotate admin and active member credentials, and restore keys, allowlists and origin settings. Update the source service unit for the new directory or run `standby up -d --wait`. Verify doctor, known records, audit, allowed and denied operations, and integration decryption. Switch HTTPS only after acceptance. Clients must discard old cursors and fetch a fresh baseline. Record the last recovered write and elapsed recovery time. On failure, keep isolation, preserve any new writes and restore a matched snapshot and build. Avoid concurrent writers.

**脚本边界** · `node scripts/verify-deployment.mjs` 使用回环随机端口和临时 SQLite，验证页面资源、就绪异常与恢复、CLI、停服备份、新目录恢复、权限、审计和令牌轮换。仅模拟两个目录，不能替代真实四机、异机传输、容器、代理证书或外部库演练。<br>
**Script scope** · `node scripts/verify-deployment.mjs` checks UI assets, readiness failure and recovery, CLI, offline backup, fresh-directory restoration, permissions, audit and credential rotation using disposable SQLite and a random loopback port. Two local directories simulate recovery. Verify actual machines, transfer, containers, proxy certificates and external databases separately.
