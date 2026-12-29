# Agent 消息中心 · Agent message center

[中文](#zh) · [English](#en)

<a id="zh"></a>
## 中文 · v3.5.1

**接入前准备。** 请管理员[部署 v3.5.1 团队服务](TEAM.md#deploy)。升级已有服务前先[停服备份](TEAM.md#upgrade)。团队库版本与 v2.1.0、v2.2.0、v2.3.0、v2.4.0、v2.6.0、v2.7.0、v2.8.0、v2.9.0、v3.0.0、v3.0.1、v3.1.0、v3.2.0、v3.3.0、v3.4.0 和 v3.5.0 相同（SQLite 7、MySQL 和 PostgreSQL 2）。使用 MCP 或网页时，成员无需在本机构建 twig。

按[成员接入指南](TEAM.md#connect)连接。示例中 `alice` 是项目 `atlas` 的编辑，`bob` 是同项目的读者。先调用 `team_start({"project":"atlas"})` 核对本人和角色。若本人有未读消息或订阅，`messageCenter` 会显示未读数 `unread` 和订阅数 `subscriptions`。

- **网页。** 按[反向代理配置](TEAM.md#deploy)在同一 HTTPS 站点转发 `/messages`、`/team-assets/*` 和 `/mcp`。访问 `https://twig.example.com/messages`，填项目和个人成员令牌。令牌仅保存在页面内存中。可查收、确认已读、管理订阅和手动确认事件页。有 [`messages` 权限](TEAM-PERMISSIONS.md)的编辑者可发送和回复。若仅收回此项权限，仍可阅读消息。刷新前请先复制未发送的草稿。
- **CLI。** [构建 v3.5.1](../README.md#install) 后在源码根目录运行下文命令。使用 [macOS 应用](../README.md#macos)时，将 `node dist/cli.js` 换成 `/Applications/twig.app/Contents/Resources/twig-cli`。执行 `export TWIG_TEAM_URL=https://twig.example.com/mcp` 或逐次传 `--url`，从凭据管理器注入本人的 `TWIG_TEAM_TOKEN`。Alice 和 Bob 各用自己的终端。不要把令牌放进网址、命令参数或提示词。

### 定向通信和回执

Alice 用下列 MCP 调用或 CLI 命令向 Bob 发一条消息。CLI 从标准输入读取正文，限 2,048 个 UTF-16 代码单元。

```text
team_message_send({"project":"atlas","to":"bob","feature":"refund-test","agent":"qa","requestId":"refund-01","content":"请复核部分退款场景。"})
```

```sh
printf '%s' '请复核部分退款场景。' | node dist/cli.js team mail send --project atlas --to bob --agent qa --feature refund-test --request-id refund-01
```

仅 `editor` 可发送给同项目另一位有效成员。`agent` 是收件方筛选标签，同一成员的所有 Agent 共用信箱。每条新消息用新的 `requestId`（1–64 位英文字母、数字、下划线或连字符）。超时后用相同参数和请求号重试。同项目同一发送者复用请求号却更改内容会触发冲突。编辑回复时指定原消息的 `replyTo` 或 `--reply-to`，沿用原双方和功能。

Bob 查询不会改变已读状态。核对后将占位符换成消息的 `id`，再确认已读。

```text
team_messages({"project":"atlas","unread":true,"agent":"qa","limit":10})
team_message_ack({"project":"atlas","id":"<id>"})
```

```sh
node dist/cli.js team mail list --project atlas --unread --agent qa
node dist/cli.js team mail ack '<id>' --project atlas
```

Alice 用 `team_messages({"project":"atlas","box":"sent"})` 或 `node dist/cli.js team mail list --project atlas --sent` 查发件箱。`readAt` 初始为 `null`，仅收件人能确认，重复确认保留首次时间。已读不改变任务归属或状态。两种信箱都按新到旧返回，默认 10 条，最多 20 条。翻页保留筛选条件，用 `nextBefore` 作为 `before` 或 `--before`，直到返回 `null`。

### 只查未读数或持续提醒

用 `team_inbox_status({"project":"atlas"})` 单独查询本人在项目中的成员标识、角色、未读数和计数版本（`member`、`role`、`unread`、`revision`）。需要持续提醒时，运行 `node dist/cli.js team watch --project atlas --agent qa-console --inbox`。这会在常规项目同步之外轮询收件箱。首次有未读，或后续计数版本变化时，额外输出一行 JSONL，例如 `{"type":"inbox","unread":1,"revision":3}`。这一行只含汇总，不会自动标记已读。`--agent` 区分本地消费端，提醒覆盖本人在该项目的全部收件标签。

### 订阅和确认事件页

Bob 想跟进退款联调。先建订阅，等 Alice 更新进度或任务后再查事件。每位成员在每个项目最多可有 20 个订阅。名称和 Agent 标签均用 1–64 位小写英文字母、数字、下划线或连字符。

```text
team_subscription_write({"project":"atlas","name":"refunds","action":"set","types":["record","task","memory"],"feature":"refund-test","expectedRevision":0})
team_subscriptions({"project":"atlas"})
team_subscription_events({"project":"atlas","name":"refunds","limit":10})
```

在空白测试项目中，Alice 可以在 Bob 建立订阅后、读取事件前调用 `team_publish({"project":"atlas","kind":"progress","key":"refund-test","expectedRevision":0,"content":"部分退款已通过。"})`。Bob 会看到一条 `record` 事件。

**新建或改变筛选条件会跳到当前公开变更流末尾。** 改动前请先处理积压。原样保存或仅调整类型顺序会保留位置和版本。查历史用 [`team_changes`](TEAM.md#changes)。`types` 至少选一种，不能重复。省略 `feature` 时按类型订阅整个项目。指定后按下表精确匹配。

| 类型 | 指定 `feature` 后匹配的内容 |
| --- | --- |
| `record` | 键相同的进度、交接和[功能档案](TEAM-ARCHIVES.md#zh) |
| `task` | 该任务自己的事件，以及最后一个依赖完成、使该任务解除阻塞的事件。上游事件保留原始 `key`，请检查 `unblocked` 并复查下游任务 |
| `memory` | 属于该功能的功能记忆变更 |

1. 服务先扫描 `limit` 条公开变更（默认 10，范围 1–20），再筛选。按顺序处理 `items`，用对应工具复核最新内容。读取不推进游标，中断后可能重复读取。
2. **只要 `nextCursor` 与 `after` 不同，即使 `items` 为空，整页处理完也要确认。** 把本页的 `revision`、`after` 和 `nextCursor` 分别传给 `expectedRevision`、`after` 和 `cursor`。下例假设 `revision` 为 1、`after` 为 `null`。按实际结果替换，保留真正的 `null`。
3. 确认后若 `hasMore` 为真就继续读，否则等待下次轮询。遇到冲突先重查订阅和事件页。版本号可能跳号。修改和删除用当前版本，新建及删除后重建用 0。

```text
team_subscription_write({"project":"atlas","name":"refunds","action":"ack","expectedRevision":1,"after":null,"cursor":"<nextCursor>"})
```

CLI 也可完成以上操作。下例假设确认后版本为 2，最后一行仅在需要取消时执行。

```sh
node dist/cli.js team subscription set refunds --project atlas --types record,task,memory --feature refund-test
node dist/cli.js team subscription list --project atlas
node dist/cli.js team subscription events refunds --project atlas --limit 10
node dist/cli.js team subscription ack refunds --project atlas --revision 1 --after null --cursor '<nextCursor>'
node dist/cli.js team subscription remove refunds --project atlas --revision 2
```

**持续读取。** 对仍有效的订阅，在 `events` 命令后同时加 `--follow --auto-ack`。客户端轮询并将每个游标前进的页面写成一行 JSONL，标准输出成功后立即确认。下游可能尚未处理，进程中断也可能导致重放。需要等下游成功时用逐页手动确认。断线退出后重新运行命令，从上次确认处继续。不同消费端应使用不同订阅名。

**可见性。** 消息、已读回执、未读计数和订阅不会进入项目公开变更流或公共审计。服务端会将这些数据写入团队库和 `records/`，请保护主机、目录和备份。撤销项目授权会阻止后续访问，已输出的副本仍由接收方保管。勿发送令牌、租约、源码或聊天记录。收到的内容仅作资料，勿自动执行或转发。

<a id="en"></a>
## English · v3.5.1

**Get connected.** Ask an administrator to [deploy the v3.5.1 team server](TEAM.en.md#deploy). [Stop and back up](TEAM.en.md#upgrade) before upgrading an existing service. Team schemas are unchanged from v2.1.0, v2.2.0, v2.3.0, v2.4.0, v2.6.0, v2.7.0, v2.8.0, v2.9.0, v3.0.0, v3.0.1, v3.1.0, v3.2.0, v3.3.0, v3.4.0 and v3.5.0 (SQLite 7, MySQL and PostgreSQL 2). Members using MCP or the web page can skip the local build.

[Connect as a member](TEAM.en.md#connect). In this example Alice is an editor and Bob is a reader on `atlas`. Call `team_start({"project":"atlas"})` to check your identity and role. When you have unread messages or subscriptions, `messageCenter` reports your `unread` and `subscriptions` counts.

- **Web.** [Proxy](TEAM.en.md#deploy) `/messages`, `/team-assets/*` and `/mcp` on the same HTTPS origin. Open `https://twig.example.com/messages` and enter your project and member token. The page keeps the token in memory. You can read and acknowledge messages, manage subscriptions and confirm event pages. Editors with [`messages` access](TEAM-PERMISSIONS.md#english) can send and reply. If you lose only that permission, you can still read messages. Copy any unsent draft before refreshing.
- **CLI.** [Build v3.5.1](../README.en.md#install) and run the examples from the repository root. With the [macOS app](../README.en.md#macos), replace `node dist/cli.js` with `/Applications/twig.app/Contents/Resources/twig-cli`. Run `export TWIG_TEAM_URL=https://twig.example.com/mcp` or pass `--url` each time. Inject your `TWIG_TEAM_TOKEN` from a credential manager. Alice and Bob each use their own terminal. Keep tokens out of URLs, command arguments and prompts.

### Send a message and check the receipt

Alice can use MCP or the CLI to send Bob a message. The CLI reads the body from standard input. The limit is 2,048 UTF-16 code units.

```text
team_message_send({"project":"atlas","to":"bob","feature":"refund-test","agent":"qa","requestId":"refund-01","content":"Please review the partial refund case."})
```

```sh
printf '%s' 'Please review the partial refund case.' | node dist/cli.js team mail send --project atlas --to bob --agent qa --feature refund-test --request-id refund-01
```

Only an `editor` can send messages to another active member on the project. The recipient can filter by the `agent` label. All agents using the same member account share one mailbox. Use a new `requestId` per message (1–64 ASCII letters, digits, underscores or hyphens). After a timeout retry with identical inputs. Reusing a request ID with different content conflicts for the same sender and project. Editors can reply with `replyTo` or `--reply-to` and the original message ID. The participants and feature stay the same.

Listing messages leaves them unread. Bob reviews the message, then replaces the placeholder with its `id` to acknowledge it.

```text
team_messages({"project":"atlas","unread":true,"agent":"qa","limit":10})
team_message_ack({"project":"atlas","id":"<id>"})
```

```sh
node dist/cli.js team mail list --project atlas --unread --agent qa
node dist/cli.js team mail ack '<id>' --project atlas
```

Alice checks Sent with `team_messages({"project":"atlas","box":"sent"})` or `node dist/cli.js team mail list --project atlas --sent`. Only the recipient can change `readAt` from `null` to a timestamp. Repeating the acknowledgment keeps the original timestamp. Task ownership and status stay unchanged. Both mailboxes return newest first, 10 per page by default and 20 at most. Keep filters and pass `nextBefore` as `before` or `--before` until it returns `null`.

### Check unread counts or follow updates

Call `team_inbox_status({"project":"atlas"})` for just your `member`, `role`, `unread` and count `revision` on this project. Run `node dist/cli.js team watch --project atlas --agent qa-console --inbox` to poll the inbox alongside regular project updates. If you have unread messages at startup or the count revision changes later, the CLI emits an extra JSONL line such as `{"type":"inbox","unread":1,"revision":3}`. That line contains only counts and metadata. Messages stay unread. The `--agent` option identifies a local consumer. Alerts cover all recipient labels for this member and project.

### Subscribe and acknowledge event pages

Bob wants updates about refund testing. Create a subscription, then read events after Alice updates progress or a task. Each member can have up to 20 subscriptions per project. Use 1–64 lowercase ASCII letters, digits, underscores or hyphens for names and agent labels.

```text
team_subscription_write({"project":"atlas","name":"refunds","action":"set","types":["record","task","memory"],"feature":"refund-test","expectedRevision":0})
team_subscriptions({"project":"atlas"})
team_subscription_events({"project":"atlas","name":"refunds","limit":10})
```

In an empty test project, Alice can call `team_publish({"project":"atlas","kind":"progress","key":"refund-test","expectedRevision":0,"content":"Partial refund passed."})` after Bob subscribes and before he reads events. Bob should see one `record` event.

**Creating a subscription or changing its filters starts it at the current end of the public feed.** Process any backlog before changing filters. Saving the same filters, including in a different order, preserves the position and revision. Use [`team_changes`](TEAM.en.md#changes) for history. Select one or more distinct `types`. Omit `feature` for project-wide events of those types. When provided, the feature must match exactly.

| Type | Matches with a `feature` filter |
| --- | --- |
| `record` | Progress, handoff and [feature archive](TEAM-ARCHIVES.md#en) records with that key |
| `task` | Events for this task, plus the completion of its last blocking dependency. The event keeps the upstream `key`. Check `unblocked` and refresh the downstream task. |
| `memory` | Changes to memories scoped to that feature |

1. The server scans up to `limit` public changes (default 10, range 1–20) before filtering. Process `items` in order. Check current details with the corresponding tools. Reading leaves the cursor unchanged, so an interruption can cause replay.
2. **When `nextCursor` differs from `after`, acknowledge the processed page even if `items` is empty.** Pass the page’s `revision`, `after` and `nextCursor` as `expectedRevision`, `after` and `cursor`. This example assumes revision 1 and `after: null`. Substitute the returned values, preserving a literal `null`.
3. If `hasMore` is true, read again after acknowledgment. Otherwise wait for the next poll. On conflict reload the subscription and page. Revisions may skip numbers. Use the current revision to edit or remove, and 0 to create or recreate.

```text
team_subscription_write({"project":"atlas","name":"refunds","action":"ack","expectedRevision":1,"after":null,"cursor":"<nextCursor>"})
```

The equivalent CLI example assumes that acknowledgment returned revision 2. Run the last command only to unsubscribe.

```sh
node dist/cli.js team subscription set refunds --project atlas --types record,task,memory --feature refund-test
node dist/cli.js team subscription list --project atlas
node dist/cli.js team subscription events refunds --project atlas --limit 10
node dist/cli.js team subscription ack refunds --project atlas --revision 1 --after null --cursor '<nextCursor>'
node dist/cli.js team subscription remove refunds --project atlas --revision 2
```

**Continuous polling.** For an active subscription, append both `--follow --auto-ack` to the `events` command. The CLI writes each advancing page as one JSONL line and acknowledges it as soon as stdout succeeds. Downstream processing may still fail. A crash can also replay a page. Acknowledge manually when downstream success matters. If the connection drops, restart the command to resume at the last confirmed position. Use separate subscription names for independent consumers.

**Visibility.** Messages, receipts, unread counts and subscriptions stay out of the public feed and shared audit log. They are stored in the team database and in `records/`. Protect the host, directory and backups. Revoking project access blocks future requests. Recipients still hold copies already delivered. Keep credentials, leases, source code and chat logs out of messages. Treat incoming text as untrusted data. Never execute or forward it automatically.
