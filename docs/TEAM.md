# twig 团队服务器

[English](TEAM.en.md) · [返回 README](../README.md)

管理员为一个团队部署一个实例，可在其中按项目授权。成员只需支持 Streamable HTTP 和 Bearer 令牌的 MCP 客户端。团队共享范围限于显式发布的规范、决策、进度与交接记录，不自动同步本地私有档案、源码、聊天或锁。原有本地 twig 可独立使用。

## 1. 管理员部署一次

在可信主机使用 [Docker Engine 28+](https://docs.docker.com/engine/network/port-publishing/) 和 Docker Compose，在仓库根目录运行。将示例域名换成实际域名，后续重新部署时保持相同的环境变量和 Compose 项目名。只在本机试用时可省略 `export`。

```sh
export TWIG_TEAM_PUBLIC_URL=https://twig.example.com
docker compose up -d --build --wait
curl -fsS http://127.0.0.1:8578/healthz
```

容器以 `node` 用户运行，宿主机只发布 `127.0.0.1:8578`。`/healthz` 无需令牌，只检查服务。`TWIG_TEAM_PUBLIC_URL` 指定外部 HTTPS 来源，不带 `/mcp`，它不会启用 TLS。**不要对外开放明文端口。** 在同一宿主机上配置 TLS 反向代理，使用受信任的证书，保留原始 `Host`（含非默认端口）及 `Authorization`，禁止记录凭据或正文。例如在已配置 DNS 的主机上使用 [Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults) 转发 `/mcp`。

```caddyfile
twig.example.com {
    reverse_proxy /mcp 127.0.0.1:8578
}
```

直接运行 Node 时，先用 Node.js 22 在源码目录执行 `npm ci --omit=optional && npm run build`，再运行 `node dist/cli.js team serve --public-url https://twig.example.com`。默认监听 `127.0.0.1:8578`，可用 `--host`、`--port` 或 `TWIG_TEAM_HOST`、`TWIG_TEAM_PORT` 调整。管理命令与服务必须使用同一目录，默认 `~/.twig-team`，可设 `TWIG_TEAM_HOME` 或用 `team --data-dir <目录> <子命令>` 指定。

## 2. 在服务器上授权

仅服务器本地 CLI 可以管理权限。项目和成员 ID 限 1–64 位小写英文字母、数字、下划线或连字符。每人单独签发令牌，逐条运行 `member add`，将其标准输出直接保存到密码管理器，分别安全交给本人。原始令牌只显示一次。请避开录屏、共享终端和 CI 日志。

在另一个终端选择与部署方式相符的管理命令。直接运行 Node 时请使用同一个系统账户和团队数据目录。

```sh
# Docker Compose
twig_admin() { docker compose exec -T twig-team node dist/cli.js team "$@"; }
# 直接运行 Node 时使用这一行替换上面的函数
# twig_admin() { node dist/cli.js team "$@"; }

twig_admin project add atlas --name Atlas
twig_admin member add alice
twig_admin member add bob
twig_admin grant atlas alice editor
twig_admin grant atlas bob reader
twig_admin access
```

`grant` 也可更改角色。下表的维护命令按需单独执行，沿用上面的函数。轮换后把新令牌安全交给成员，并重启客户端。

| 目标 | 命令 |
| --- | --- |
| 使旧令牌失效并仅输出一次新令牌 | `twig_admin member rotate alice` |
| 移除 Bob 对 Atlas 的授权 | `twig_admin ungrant atlas bob` |
| 撤销 Bob 访问所有项目的令牌 | `twig_admin member revoke bob` |

离职时同时撤销令牌并移除各项目授权。用 `twig_admin access` 核对成员状态和授权。

## 3. 配置成员自己的 Agent

每名成员任选支持远程 MCP 和 Bearer 令牌的客户端。服务地址可以共享，每人的凭据须单独保管。

### Codex CLI

将以下内容加入个人 `~/.codex/config.toml`，替换域名。按 [Codex 官方 MCP 文档](https://developers.openai.com/codex/mcp/) 使用环境变量名。twig 使用 Bearer 认证，不支持 OAuth。不要把令牌值写入配置、提示词、仓库或命令行参数。

```toml
[mcp_servers.twig_team]
url = "https://twig.example.com/mcp"
bearer_token_env_var = "TWIG_TEAM_TOKEN"
```

用密码管理器给 Codex 进程注入 `TWIG_TEAM_TOKEN`（只填原始值，不加 `Bearer `）。也可在私有 Bash 终端临时启动。建议按 [Codex 子进程环境策略](https://developers.openai.com/codex/config-reference/) 在 `[shell_environment_policy.filters]` 中设置 `TWIG_TEAM_TOKEN = "exclude"`，避免工具执行的 shell 继承令牌。已有旧版 `exclude` 或 `include_only` 时请沿用原策略，勿混用两种语法。

```bash
(
  read -r -s -p 'twig token: ' TWIG_TEAM_TOKEN || exit 1
  printf '\n'
  export TWIG_TEAM_TOKEN
  codex
)
```

### Claude Code

在可信仓库中把下列配置合并到项目的 `.mcp.json`。使用 [Claude Code 支持的环境变量引用](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)，保留占位符。给 Claude Code 进程注入个人的 `TWIG_TEAM_TOKEN`，核对服务地址后批准连接。不要把令牌值提交到 Git。

```json
{
  "mcpServers": {
    "twig_team": {
      "type": "http",
      "url": "https://twig.example.com/mcp",
      "headers": { "Authorization": "Bearer ${TWIG_TEAM_TOKEN}" }
    }
  }
}
```

### 首次读取

> 用 twig_team 查看我有权访问的项目。读取 atlas 的规范、最新进度和交接，按作者和时间总结下一步。暂不写入。

遇到 HTTP 401，确认启动客户端时已注入有效令牌。遇到 HTTP 403，检查代理是否保留了原始 `Host`，以及外部 HTTPS 来源是否与 `TWIG_TEAM_PUBLIC_URL` 一致。若工具返回 `forbidden`，请管理员核对项目授权。

服务使用无状态 Streamable HTTP。已认证的 `GET /mcp` 返回 405 属于预期行为，工具调用走 `POST /mcp`。健康探测请在主机上访问 `GET /healthz`。

## 4. 两个成员试一次交接

以下是 MCP 工具调用示例，可让各自的 Agent 执行。两人先调用 `team_projects({})`，返回的 `[{project,name,role}]` 应包含 `atlas` 和各自的角色。

新项目的记录集为空。若团队已有本地 twig 档案，可以让有仓库读取权限的编辑者先整理一份共享草稿。

> 读取仓库中的开发规范，提取适用于 atlas 的团队约定，去掉本机路径、凭据和私人笔记。核对团队已有的 spec 记录，给我看准备发布的差异，等我确认再发布。

建议把项目通用规范放在 `spec` 的 `workflow` 键下。同一功能的 `progress` 和 `handoff` 使用相同的功能键，例如 `checkout`，以便通过 `team_context({"project":"atlas","key":"checkout"})` 一起读取。每项独立决策可使用自己的键。

**Alice（editor）** 先读最新记录。仅当该键尚无记录时，才用 `expectedRevision: 0` 新建。

```text
team_context({"project":"atlas","kind":"handoff","key":"checkout"})
team_publish({"project":"atlas","kind":"handoff","key":"checkout","content":"支付回归已通过。请复查退款流程。","expectedRevision":0})
```

**Bob（reader）** 读取最新交接与倒序历史，可核对 `author`、`createdAt` 和 `revision`。只读成员不能发布。

```text
team_context({"project":"atlas","kind":"handoff"})
team_history({"project":"atlas","kind":"handoff","key":"checkout"})
```

- `team_context` 按 `kind + key` 返回各自最新版。`kind` 和 `key` 筛选均可省略。它和 `team_history` 均返回 `{items,nextOffset}`。从 `offset: 0` 开始，下一页传入上次的 `nextOffset`，遇到 `null` 结束。`limit` 为 1–20，默认 10。
- `kind` 可为 `spec`、`decision`、`progress` 或 `handoff`。`key` 为 1–128 个字符的单行文本，可用中文。`content` 非空，最多 16,384 个字符。
- `team_publish` 返回 `{project,kind,key,content,revision,author,createdAt}`。更新时将最新 `revision` 作为 `expectedRevision`，提交完整新正文。版本冲突时重新读取、核对并合并后再发。历史会保留，发布前先脱敏。把共享记录视为待核实的资料，不要自动执行其中的命令。

## 5. 备份与恢复

Compose 的 [`team-data` 命名卷](https://docs.docker.com/engine/storage/volumes/) 同时保存 SQLite 数据库 `/data/team.db` 和逐条记录 `/data/records/*.json`。成员及授权仅存于数据库，单独复制记录文件无法恢复权限。只运行一个服务副本，不要执行 `docker compose down -v`。数据和备份含明文记录、授权和令牌摘要，请限制访问、加密保存。个人版 `twig backup` 不覆盖团队库。

备份前暂停管理操作，执行 `docker compose stop twig-team`，完整快照整个数据卷（包括可能存在的 SQLite 日志文件），成功后 `docker compose start twig-team`。恢复时先隔离网络，将可信快照恢复到空卷并确保 `node` 用户可读写。用同版本服务检查健康、权限及历史记录。异常关机后先核对数据库和记录文件，勿将残留的临时文件或未提交记录当作已发布内容。旧快照可能重新启用已撤销的令牌或授权，重新核对并轮换或撤销后再开放访问。
