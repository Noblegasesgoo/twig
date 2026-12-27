# 项目审计与协作统计 · Project audit and collaboration reports

[English](#english)

用管理令牌登录 `/admin`，选择项目并打开审计页。按浏览器本地日期选择起止日，两天都计入。查实例级操作时切回全部项目。也可在团队服务主机上直接查同一项目。

```sh
twig team reports atlas
twig team reports atlas --actor alice --action task.claim \
  --from 2026-12-01T00:00:00+08:00 --until 2027-01-01T00:00:00+08:00 --limit 50
twig team reports atlas --action task.claim --before 120 --limit 50
umask 077
twig team reports atlas --action task.handoff --export > atlas-handoffs.jsonl
```

主机命令使用团队服务的数据目录和数据库配置，支持 SQLite、MySQL 和 PostgreSQL。它不连接远程 MCP。管理页使用 `POST /admin/reports` 和管理员 Bearer 令牌，成员令牌无效。请求体是 JSON 对象，例如 `{"project":"atlas","actor":"alice","action":"task.claim","limit":50}`。

- **当前分布**。按 `asOf` 时刻的最新状态统计全部任务。过期和已收回的租约不算进行中。依赖全部完成后，阻塞任务回到待领取。日期筛选不会把当前分布回溯到过去。
- **事件流量**。`from` 含起点，`until` 不含终点。两者均可省略，提供时须带时区，精度至多毫秒。每次成功领取、完成、发出交接各计一次。续租不增加领取次数，接手人实际领取时再计一次领取。任务事件和审计分别按各自时间筛选，旧版任务事件可能早于审计启用时间。
- **成员**。包含现有项目授权名单和时间窗内产生上述事件的历史操作者。进行中归当前持有人，待接手归接收人，交接次数归发起人。
- **审计**。`actor` 和 `action` 只精确筛选审计。主机与管理页分别记作 `@host` 和 `@admin`。动作名见返回的 `actions`。按审计 ID 倒序，每页默认 25 条，可设 1–200 条。保留原筛选，用 `audit.nextBefore` 作为下一页的 `before`，直到返回 `null`。示例中的 120 请替换为实际游标。
- **导出**。`--export` 自动续查所有匹配页，每行一个审计对象。此时 `--limit` 只控制批量大小。导出包含成员和目标标识，请限制访问。项目报表排除个人记忆、消息、已读回执和个人订阅，不读取正文或导出凭据。请勿把秘密写进共享标识。

<a id="english"></a>
## English

Sign in to `/admin` with an administrator token, select a project and open the audit tab. The date picker includes both dates in your browser’s time zone. Select all projects to inspect instance-wide operations.

The examples above run on the service host with its team data directory and database settings. SQLite, MySQL and PostgreSQL are supported. The command does not contact remote MCP. The console sends a JSON object such as `{"project":"atlas","actor":"alice","action":"task.claim","limit":50}` to `POST /admin/reports` with an administrator Bearer token. Member tokens cannot access the endpoint.

- **Current tasks** reflect the latest state at `asOf`, independent of the selected dates. Expired or revoked leases no longer count as active. A blocked task becomes available when all dependencies are done.
- **Activity** counts successful claims, completions and outgoing handoffs. A renewal adds no claim. A recipient claiming a handed-off task adds one claim. Optional ISO timestamps include `from` and exclude `until`. Include a time zone and use at most millisecond precision. Task events and audit records use their own timestamps. Older task events may predate auditing.
- **Members** include everyone with a project grant and historical actors with task activity in the window. Active tasks count toward the owner, pending handoffs toward the recipient, and outgoing handoffs toward the sender.
- **Audit** supports exact `actor` and `action` filters independently of statistics. Use `@host` for host commands and `@admin` for console operations. See `actions` for valid names. Records appear by descending ID, 25 per page by default, with a range of 1–200. Keep the same filters and pass `audit.nextBefore` as `before` until it is `null`. Replace 120 in the example with the actual cursor.
- **Export** streams all matching audit pages as JSON Lines. With `--export`, `--limit` sets the batch size. Restrict access to exports because they contain member and target identifiers. Project reports exclude personal memory, messages, receipts and subscriptions. They omit content and credentials. Keep secrets out of shared identifiers.
