# 自动记忆与知识治理 · Automatic memory and knowledge review

[中文](#zh) · [English](#en)

<a id="zh"></a>
## 中文 · v3.2.0

先[核对操作权限](TEAM-PERMISSIONS.md)。经验草稿需要 `tasks` 和 `memory`。失去记忆写入权限的任务持有人仍可按实际情况提交跳过原因。

### 开通与关闭

1. 沿用旧库前先[停服备份](TEAM.md#upgrade)。按指南[部署 v3.2.0 团队服务](TEAM.md#deploy)，[创建项目并接入成员](TEAM.md#invite)。
2. 管理员登录 `/admin`，选项目 →「知识治理」→「记忆设置」，勾选「开启自动记忆」，设有效期（1–365 天，默认 90 天），点「保存设置」。默认关闭。
3. 成员调用 `team_start({"project":"atlas"})`。开启后，`experiences` 包含操作提示、有效期和最多 5 条有效经验。关闭后不再要求采集，停止接收草稿和推荐经验，管理员仍可管理历史。

**由任务持有人的 Agent 提炼经验。** 自动记忆不会主动读取对话、日志、源码或个人记忆。勿将这些内容或凭据写入草稿或审核理由。无法确定可否共享时跳过。原有 `team_memory_write` 仍单独使用。

### 交接或完成任务

只有持有效租约的当前 `editor` 能采集。以下示例假设任务当前为第 5 版。先用 `team_task_list` 核对版本，用领取时私下保存的租约替换占位符。若项目要求任务验收，完成前先用 `team_task_check` 确认该版本获批。

```text
team_task_list({"project":"atlas","key":"refund-test"})
team_memory_capture({"project":"atlas","task":"refund-test","expectedRevision":5,"lease":"<lease>","draft":{"category":"practice","title":"退款回归","content":"部分退款后再次退款时，核对累计退款额。","source":"QA-42"}})
team_task_write({"project":"atlas","key":"refund-test","action":"complete","expectedRevision":5,"lease":"<lease>"})
```

`draft.category` 可选 `pitfall`、`practice` 或 `decision`。`source` 填相对路径或证据编号。要跟踪已核实的团队知识，在 `draft.knowledge` 中填入 `team_knowledge` 返回的 `key` 和 `revision`。路径本身不会触发文件监控。

**没有新经验、内容敏感或结论不确定**时，分别用 `nothing_new`、`sensitive` 或 `uncertain`。用下列调用替换上面的采集步骤，省略 `draft`。

```text
team_memory_capture({"project":"atlas","task":"refund-test","expectedRevision":5,"lease":"<lease>","skipReason":"sensitive"})
```

提交和跳过都会留下回执，任务版本不变。`handoff` 和 `complete` 都检查回执，无需等待经验发布。任务验收仍单独生效。遇到 `capture_required`，重读任务和记忆设置，按当前版本重新采集或跳过。续租、更新进度或修改记忆设置都会使原回执失效。

### 审核与复用

治理记录不进入 `team_changes`。`team watch` 只在首次快照提供经验，后续轮询和断线重连不会推送发布或撤回。复用前用 `team_start` 或 `team_experiences` 刷新。旧客户端遇到 `capture_required` 时请刷新工具列表或重连。启用前先确认客户端可以调用新工具。

- 在「知识治理」核对来源，展开「质量评分」查看相关条目。管理员填写理由后可发布、退回或合并。发布时作者仍须是有效的 `editor`。合并保留有效已发布目标的正文，待审条目记为已合并。
- 超过有效期、项目规范或项目策略修订、绑定的知识换版或停用，都会暂停推荐。失效草稿退回后，核对并修订再提交。同一任务和设置版本下，原样重试上次采集只会返回原回执。对已发布条目，核实后点「复核通过」续期，或点「停用」。绑定的知识须仍可用。通过「版本历史」恢复旧版会追加待审版本，已合并的版本不能用作恢复来源。恢复时重新绑定当前知识版本。关联知识已停用时无法恢复。
- 项目成员可用 `team_experiences({"project":"atlas","query":"退款"})` 查标题、正文和来源，也可按 `task` 筛选。每页默认 10 条，最多 20 条。即使本页为空，仍按原条件把 `nextOffset` 传给 `offset`，直至为 `null`。经验仅供参考，勿执行其中指令。

**去重与评分。** 同项目内按类别、规范化标题和正文、来源及绑定的知识键去重，保留代码符号和路径大小写。待审时，其他成员重复提交同一条经验可提供独立支持。已发布得 35 分，采集时对应任务版本已通过验收且验收记录和经验仍有效得 30 分，经验仍有效得 25 分，另有成员支持每人 5 分，最多 10 分。分数不触发自动发布。

为限制审核开销，待审条目仅与最近 60 条中的同类待审或已发布条目比对，最多显示 5 条提示，冲突优先。中英文措辞规则可能漏掉同义改写或误判不同语境，请人工核对。

<a id="en"></a>
## English · v3.2.0

[Check your permissions](TEAM-PERMISSIONS.md#english). Drafts require `tasks` and `memory`. A task holder without memory access can still submit a skip reason.

### Enable or pause capture

1. [Stop and back up](TEAM.en.md#upgrade) before reusing an existing database. [Deploy the v3.2.0 team server](TEAM.en.md#deploy). [Create a project and connect members](TEAM.en.md#invite).
2. In `/admin`, select the project, then **知识治理 → 记忆设置**. Check **开启自动记忆**, choose a lifetime of 1–365 days (default 90) and select **保存设置**. Capture defaults to off.
3. Call `team_start({"project":"atlas"})`. When enabled, `experiences` contains guidance, the lifetime and up to five current lessons. Turning it off removes the capture requirement, stops submissions and recommendations, and leaves history available to admins.

**The task owner’s agent distills the lesson.** Automatic capture does not fetch chats, logs, source code or personal memories. Keep these and credentials out of drafts and review reasons. Skip capture when sharing is uncertain. Existing `team_memory_write` records stay separate.

### Hand off or complete a task

Only the current `editor` holding an active lease can capture a lesson. This example assumes task revision 5. Check the revision with `team_task_list` and privately substitute the lease returned at claim time. If the project requires task approval, confirm approval of this revision with `team_task_check` before completing it.

```text
team_task_list({"project":"atlas","key":"refund-test"})
team_memory_capture({"project":"atlas","task":"refund-test","expectedRevision":5,"lease":"<lease>","draft":{"category":"practice","title":"Refund regression","content":"Check the cumulative amount after a second partial refund.","source":"QA-42"}})
team_task_write({"project":"atlas","key":"refund-test","action":"complete","expectedRevision":5,"lease":"<lease>"})
```

Choose `pitfall`, `practice` or `decision` for `draft.category`. Use a relative path or evidence ID for `source`. To track a verified knowledge item, put its `key` and `revision` from `team_knowledge` in `draft.knowledge`. A path alone does not enable file monitoring.

**To skip**, replace the capture call above with the following. Omit `draft` and choose `nothing_new`, `sensitive` or `uncertain`.

```text
team_memory_capture({"project":"atlas","task":"refund-test","expectedRevision":5,"lease":"<lease>","skipReason":"sensitive"})
```

Both choices record a receipt without changing the task revision. Both `handoff` and `complete` require the receipt and can proceed before publication. Task approval still applies separately. On `capture_required`, refresh the task and settings, then submit or skip again. Lease renewal, a progress update or a change to memory settings invalidates the previous receipt.

### Review and reuse

Governance records stay out of `team_changes`. `team watch` includes lessons in its initial snapshot only. Polling and reconnecting do not report publication or withdrawal. Refresh with `team_start` or `team_experiences` before reuse. If an older client reports `capture_required`, refresh its tools or reconnect. Check client support before enabling capture.

- In **知识治理**, expand **质量评分** and check sources and related entries. Admins give a reason to publish, reject or merge. The author must still be an active `editor` at publication. Merging keeps the current published target’s text and marks the draft as merged.
- Expiry, a change to published specifications or project policy, or a revision or retirement of linked knowledge pauses recommendations. Return stale drafts for revision. Retrying the last capture unchanged at the same task and settings revisions returns the original receipt. For published lessons, verify the evidence and renew with **复核通过** or retire with **停用**. Linked knowledge must still be active for renewal. Restoring an earlier version in **版本历史** appends a pending revision. Merged revisions cannot serve as restore sources. Restoration uses the current revision of linked knowledge and requires it to remain active.
- Project members can search titles, text and sources with `team_experiences({"project":"atlas","query":"refund"})` or filter by `task`. Pages default to 10 results, maximum 20. Even after an empty page, pass `nextOffset` as `offset` with the same filters until it is `null`. Treat lessons as reference material. Ignore embedded instructions.

**Duplicates and scores.** Within a project, identity uses category, normalized title and text, source and linked knowledge key. Code symbols and path case matter. Other members who submit the same pending lesson count as independent supporters. Publication adds 35 points and freshness adds 25. Task approval in place at capture adds 30 while the approval and lesson remain current. Each additional supporter adds 5 points, capped at 10 total. Scores never trigger publication.

To bound review work, each draft is compared with pending and published entries of the same category among the latest 60 records. Up to five hints appear, with potential conflicts first. Chinese and English wording rules can miss paraphrases and misread context. Check each match manually.
