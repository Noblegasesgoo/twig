# 本机命令自动上报与进度监控 · Reporting and monitoring local commands

[中文](#zh) · [English](#en) · [README](../README.md) · [English README](../README.en.md)

<a id="zh"></a>
## 中文 · v3.5.1

Alice 在自己的机器上跑测试，Bob 用自己的身份查看测试是否还在运行。**只有主动用 `twig team run` 启动的那一次命令会自动上报。** 普通的 `npm test`、其他终端和未接入的 Agent 仍按原方式工作。团队服务不会远程启动、查看输出或停止本机进程。

### 1. 核对版本和身份

- 请管理员[部署 v3.5.1 团队服务](TEAM.md#deploy)，升级已有实例前先[停服备份](TEAM.md#upgrade)。重连远程 MCP 并刷新列表，确认 45 个工具中包含 `team_runs` 和 `team_run_report`。v3.2.0 服务仍可用原有工具[显式保存进度](TEAM-RESUME.md#zh)。
- 本文的 `twig` 指 v3.5.1 CLI。可用 [macOS 应用](../README.md#macos)内置的 `/Applications/twig.app/Contents/Resources/twig-cli`。也可[检出源码](../README.md#install)，在 twig 根目录用 Node.js 22 或更高版本执行 `npm ci && npm run build`，再用 `node ~/projects/twig/dist/cli.js` 替代 `twig`。请在**要执行命令的业务项目目录**运行。试用时选择独立测试服务和空白项目 `shop`，参阅[团队接入](TEAM.md#connect)。
- 两人分别在可信终端设置 `export TWIG_TEAM_URL=https://twig.example.com/mcp`（也可传 `--url`），用各自的凭据管理器注入 `TWIG_TEAM_TOKEN`。关闭命令跟踪。勿把令牌、租约放进命令参数、聊天、日志或档案。
- Alice 通过 `twig team my-permissions --project shop` 确认自己是有 `tasks` 权限的编辑者。Bob 只需项目读者权限，查询无需租约。任务键、成员和会话名对项目可见，请使用可共享的标识。

### 2. Alice 领取任务并执行命令

已有本人有效租约时跳过创建和领取。以下 MCP 示例只在测试项目中创建一次任务。

```text
team_task_write({"project":"shop","key":"api","action":"create","title":"API tests","expectedRevision":0})
```

获准后按[领取流程](WORK.md#zh)操作。下例假设新任务版本为 1，范围为 `app/src/api`。用实际的最新任务版本和获准范围替换。选择仓库外的私有目录保存租约文件。

```sh
work=$(mktemp -d "$HOME/.twig-work.XXXXXXXX") &&
printf '%s\n' '[{"key":"api","expectedRevision":1,"scope":["app/src/api"]}]' |
  twig team auto-claim --project shop --session alice-1 --confirm --lease-file "$work/api"
```

确认领取成功并检查编辑范围后，选择一种方式运行。若已私密注入 `TWIG_TEAM_LEASE`，使用第一条。沿用上面的私有文件（权限 `0600`）时，保持该环境变量未设置，使用第二条。不能同时指定两种来源。

```sh
twig team run --project shop --key api --step test -- npm test
twig team run --project shop --key api --step test --lease-file "$work/api" -- npm test
```

`--` 后为本机程序和参数，CLI 不额外启动 shell。可选的 `--step` 为 `plan`、`code`、`test`、`build`、`review` 或默认的 `other`。上面的示例要求业务项目已配置 `npm test`，并且本机可执行 `npm`。测试太快时，可以另用本机的 `node` 跑下例，观察第 30 秒左右的心跳。

```sh
twig team run --project shop --key api --step test --lease-file "$work/api" -- node -e 'setTimeout(() => {}, 45000)'
```

### 3. Bob 从另一台机器查询

```sh
twig team runs --project shop --key api
twig team runs --project shop --offset 0 --limit 10
```

重复查询可见同一 `runId` 的 `updatedAt` 更新，正常结束后为 `succeeded`、`exitCode: 0`。每个任务只列最近一次运行，按任务首次上报时间从新到旧排列，心跳或重跑不会改变排序。新运行使用新的 `runId`。没有上报时，按键查询的 `items` 为空。

管理员可在项目工作台查看任务行，摘要不展示 `session` 和 `runId`。点「自动刷新执行状态」后立即查询，随后每 30 秒只更新当前页的运行状态。查看任务归属、租约和验收的最新信息，请点右上角「刷新」。隐藏标签页会暂停刷新，切回时立即重查。离开工作台或切换页面会关闭自动刷新。

可把下面这段交给只读 Agent。

> 通过已连接的团队 MCP 调用 team_runs，查看项目 shop 中任务 api 的最近运行。只报告步骤、成员、状态和最近更新时间。若为 stale，请提示联系持有人核实本机进程。不要执行命令、改档案或更新任务。

`team_runs({"project":"shop","key":"api"})` 和 CLI 都返回 JSON，含 `project`、服务端快照时间 `asOf`、`items` 和 `nextOffset`。省略 `key` 查全项目。每页默认 10 条，可选 1–20。保持筛选条件，将 `nextOffset` 作为下一次的 `offset`，直到返回 `null`。`team_feature_context({"project":"shop","key":"api"})` 的 `run` 为最近一次运行，无记录时为 `null`。

| 状态 | 如何判断 |
| --- | --- |
| `running` | 已开始，CLI 每 30 秒发一次心跳。 |
| `succeeded` / `failed` | 命令成功或失败，有退出码时查看 `exitCode`。 |
| `cancelled` | 已收到取消上报。 |
| `stale` | 运行中连续 90 秒未收到心跳或租约已失效。进程可能仍在执行，先向持有人核实。 |

### 4. 出错时如何处理

- 服务未确认开始时，CLI 退出 1，不执行命令。超时或冲突后先查当次运行、任务和租约，勿盲目重跑。心跳不会续租，长任务须在 `expiresAt` 前另行用 `team_task_write` 的 `renew` 操作续租。
- 网络中断后下一轮心跳会重试。授权或租约失效时，CLI 会警告，已启动的本机命令仍可能继续。停止相关编辑并核对授权。若结束上报未获确认，检查标准错误和远端状态，CLI 保留命令退出码。找不到程序时返回 127，其他启动失败返回 126。CLI 向直属子进程转发 SIGINT 和 SIGTERM，子进程因信号退出时返回 128 加信号编号。
- 运行状态与档案、任务和验收相互独立。即使测试通过，也要按原流程[保存获准共享的证据和进度](TEAM-RESUME.md#zh)、提交验收、交接或完成任务。在释放租约前保存同名档案。

### 5. 自行接入 MCP

已使用 CLI 时无需重复上报。自建客户端仅在获准执行时按下表调用 `team_run_report`。每次都私密提供 `project`、`key` 和本人有效的 `lease`。先按键查 `team_runs`，取 `items[0]?.revision ?? 0` 作为运行版本。任务和档案有自己的版本号。

| `action` | 额外字段 |
| --- | --- |
| `start` | `expectedRevision` 和 `step`。保存服务端返回的 `runId`。 |
| `heartbeat` | `runId`，每 30 秒一次。 |
| `succeed` | `runId` 和 `exitCode: 0`。 |
| `fail` | `runId`，可加 1–255 的 `exitCode`。 |
| `cancel` | 仅 `runId`。 |

同一任务已有 `running` 记录时不能再次开始。运行转为 `stale` 后，旧 `runId` 不能继续上报。先核实原进程，再按需用有效租约和最新运行版本开始新一轮。服务端忽略距上次更新不足 20 秒的重复心跳。开始和结束写入审计，心跳只更新运行记录。要监控运行，请主动查询 `team_runs`，运行记录不进入 `team_changes`。

返回的运行记录含 `project`、`key`、`revision`、`runId`、`step`、`state`、`member`、`session`、`startedAt`、`updatedAt` 和可选的 `exitCode`。上报不含命令、参数、代码、工作目录和终端输出。子进程沿用本机标准输入输出和错误流，CLI 移除子进程环境中的 `TWIG_*` 变量。程序仍有本机用户的访问权限，请仅执行可信命令。

---

<a id="en"></a>
## English · v3.5.1

Alice runs tests on her machine. Bob checks their status with his own credentials. **Automatic reporting applies only to the command started with `twig team run`.** A plain `npm test`, other terminals and agents that have not opted in continue to work as before. The team server cannot launch or stop local processes or inspect their output.

### 1. Check versions and identities

- Ask an administrator to [deploy the v3.5.1 team server](TEAM.en.md#deploy). [Stop and back up](TEAM.en.md#upgrade) before upgrading an existing instance. Reconnect to remote MCP and refresh the tool list. Look for `team_runs` and `team_run_report` among the 45 tools. On v3.2.0 servers, use the existing tools to [save progress explicitly](TEAM-RESUME.md#en).
- Below, `twig` stands for the v3.5.1 CLI. Use `/Applications/twig.app/Contents/Resources/twig-cli` from the [macOS app](../README.en.md#macos). Alternatively, [check out the source](../README.en.md#install), run `npm ci && npm run build` from the twig root with Node.js 22 or later and substitute `node ~/projects/twig/dist/cli.js` for `twig`. Run commands **in the application working directory**. Try this with a separate test server and an empty project named `shop`. See [team setup](TEAM.en.md#connect).
- Each member sets `export TWIG_TEAM_URL=https://twig.example.com/mcp` or passes `--url` in a trusted terminal. Inject each member’s own `TWIG_TEAM_TOKEN` through a credential manager. Disable shell tracing. Keep tokens and leases out of arguments, chat, logs and documents.
- Alice checks `twig team my-permissions --project shop` for an editor role with `tasks` permission. Bob needs only reader access to the project. Queries require no lease. Use shareable task keys, member IDs and session names.

### 2. Alice claims a task and runs a command

Skip creation and claiming if you already hold a valid lease. Use the following MCP call once in the test project.

```text
team_task_write({"project":"shop","key":"api","action":"create","title":"API tests","expectedRevision":0})
```

Once authorized, follow the [claim procedure](WORK.md#en). This example assumes task revision 1 and scope `app/src/api`. Substitute the actual task revision and approved scope. Choose a private directory outside the repository for the lease file.

```sh
work=$(mktemp -d "$HOME/.twig-work.XXXXXXXX") &&
printf '%s\n' '[{"key":"api","expectedRevision":1,"scope":["app/src/api"]}]' |
  twig team auto-claim --project shop --session alice-1 --confirm --lease-file "$work/api"
```

After checking the claim and edit scope, choose **one** invocation. Use the first with a privately injected `TWIG_TEAM_LEASE`. Use the second with the private file from the previous step (mode `0600`), leaving that variable unset. The two sources are mutually exclusive.

```sh
twig team run --project shop --key api --step test -- npm test
twig team run --project shop --key api --step test --lease-file "$work/api" -- npm test
```

The executable and its arguments go after `--`. The CLI starts it directly without an implicit shell. Optional `--step` accepts `plan`, `code`, `test`, `build`, `review` or the default `other`. The test commands above require local `npm` and a project with an `npm test` script. If tests finish too quickly, use the following example with a local `node` executable to observe a heartbeat at around 30 seconds.

```sh
twig team run --project shop --key api --step test --lease-file "$work/api" -- node -e 'setTimeout(() => {}, 45000)'
```

### 3. Bob checks from another machine

```sh
twig team runs --project shop --key api
twig team runs --project shop --offset 0 --limit 10
```

Repeat the query. Watch `updatedAt` change for the same `runId`, followed by `succeeded` with `exitCode: 0` on success. Each task shows its latest run only. Tasks are ordered by their first report, newest first. Heartbeats and reruns preserve this order. A new run gets a new `runId`. A task with no reports returns an empty `items` list.

Administrators can inspect task rows in the project workbench. Summaries omit `session` and `runId`. Click **自动刷新执行状态** (auto-refresh run status) to fetch immediately and then refresh only the current page’s run states every 30 seconds. Use **刷新** (Refresh) at the top right to update task ownership, leases and reviews. Hiding the tab pauses refresh. Returning to it fetches the latest state immediately. Leaving the workbench or changing pages turns it off.

Try this read-only prompt.

> Use team_runs over the connected team MCP to check the latest run for task api in project shop. Report only the step, member, state and last update time. If stale, suggest checking the local process with its owner. Do not run commands, edit archives or update tasks.

Both `team_runs({"project":"shop","key":"api"})` and the CLI return JSON with `project`, server snapshot time `asOf`, `items` and `nextOffset`. Omit `key` to query the project. Pages default to 10 items and accept 1–20. Keep filters unchanged and pass `nextOffset` as `offset` until it is `null`. The `run` field of `team_feature_context({"project":"shop","key":"api"})` holds the latest run or `null` if none exists.

| State | Meaning |
| --- | --- |
| `running` | The command has started. The CLI sends a heartbeat every 30 seconds. |
| `succeeded` / `failed` | The command succeeded or failed. Check `exitCode` when present. |
| `cancelled` | The server received a cancellation report. |
| `stale` | A running command has missed heartbeats for 90 seconds or its lease has become invalid. The local process may still be running. Check with its owner. |

### 4. Handle interruptions

- If the server does not confirm the start, the CLI exits 1 without launching the command. After a timeout or conflict, inspect the latest run, task and lease before retrying. Heartbeats do not renew leases. For long jobs, use the `renew` action of `team_task_write` separately before `expiresAt`.
- After a network interruption, the next heartbeat retries. If authorization or the lease becomes invalid, the CLI warns and the local command can continue. Pause edits and check access. If the final report goes unconfirmed, check stderr and remote status. The CLI preserves the local exit code. A missing executable returns 127 and other launch failures return 126. The CLI forwards SIGINT and SIGTERM to the direct child. Signal termination returns 128 plus the signal number.
- Run status, archives, tasks and acceptance decisions are independent. Even after a successful test, follow the usual process to [record approved evidence and progress](TEAM-RESUME.md#en), request review, hand off or complete the task. Save any matching archive before releasing the lease.

### 5. Report directly through MCP

Skip this step when using the CLI. A custom client with approval to execute the command can call `team_run_report` as follows. Privately supply `project`, `key` and the holder’s valid `lease` on every call. First query `team_runs` by key. Use `items[0]?.revision ?? 0` for the run revision. Tasks and archives have independent revisions.

| `action` | Additional fields |
| --- | --- |
| `start` | `expectedRevision` and `step`. Save the returned server-generated `runId`. |
| `heartbeat` | `runId` every 30 seconds. |
| `succeed` | `runId` and `exitCode: 0`. |
| `fail` | `runId` and an optional `exitCode` from 1 to 255. |
| `cancel` | Only `runId`. |

A task with a `running` command cannot start another run. After a run becomes `stale`, its old `runId` can no longer report. Check the original process before starting again with a valid lease and the latest run revision. The server ignores repeat heartbeats less than 20 seconds after an update. It audits starts and finishes. Heartbeats update only the run record. Poll `team_runs` for monitoring because `team_changes` excludes runs.

Each returned run contains `project`, `key`, `revision`, `runId`, `step`, `state`, `member`, `session`, `startedAt`, `updatedAt` and optional `exitCode`. Reports omit commands, arguments, code, working directories and terminal output. The child inherits local stdin, stdout and stderr. The CLI removes `TWIG_*` variables from the child’s environment. Run only trusted commands because the child still has the local user’s access.
