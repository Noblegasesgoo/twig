# 项目操作权限 · Project permissions

[English](#english)

自 v2.9.0 起，管理员可以在已有项目角色内按成员收紧权限。v3.1.0 保留这些限制。**升级前请停服，备份数据库和配套档案，替换所有旧服务和主机工具。** v2.9.0 之前的服务不会执行这些限制。团队库结构沿用 SQLite 7、外部库 2。打开更早的 SQLite 库可能触发原有迁移。未配置限制的项目沿用原角色行为。

管理员登录 `/admin`，在项目授权列表点「操作权限」，取消勾选并保存。管理台会核对读取时的角色、授权版本和权限版本，冲突时需刷新。以下是服务主机上的等价操作，假设 `atlas` 的编辑者 `alice` 尚无限制。示例使用默认团队目录，也可以在 `team` 后指定 `--data-dir`。每次写入前重新查询，用返回的 `revision`、`grantVersion` 和 `role` 替换示例值。重新授权时即使角色相同，`grantVersion` 也会变化。

```sh
twig team permissions atlas alice
twig team permissions atlas alice --revision 0 --grant-version 8 --role editor --deny plans sources
twig team reports atlas --action permissions.update
twig team permissions atlas alice
twig team permissions atlas alice --revision 1 --grant-version 8 --role editor --reset
```

`--deny` **替换整份限制列表**，保留已有禁项时也要列出。`--reset` 恢复当前角色上限。撤销授权、重新授权或改变角色不会删除禁项。成员配置好 `TWIG_TEAM_URL` 和自己的 `TWIG_TEAM_TOKEN` 后可执行 `twig team my-permissions --project atlas`，或调用 `team_permissions({"project":"atlas"})`。成员只可查自己，`effective` 是角色与限制共同计算出的可用操作，仍须遵守任务范围、租约、审批和数据源列授权。

| 操作 | 收回后的影响 |
| --- | --- |
| `tasks` | 不可更新同名任务的档案，也不可写任务、申请或接收交接、提交任务经验。已有有效占用和待接手分配会释放，旧申请失效。恢复权限后须重新领取。也会禁用批量建计划。 |
| `plans` | 可预览，不能批量创建。仍可按任务权限手动建任务。 |
| `records` | 不可写入团队档案、发布共享记录或提交规范提案。审核发布时复核作者权限。 |
| `memory` | 不可写入记忆（含个人）或提交经验草稿。若启用自动记忆，任务持有人可用 `skipReason` 说明跳过。 |
| `messages` | 不能发送定向消息，仍能收信和确认已读。 |
| `sources` | 不能列举和预览业务数据。查询期间权限或授权版本发生变化时，丢弃该次结果，即使成员已重新获得相同角色。 |

编辑者默认有六项，读者仅有 `sources` 一项可收紧。两种角色仍可读取获授权项目的共享内容。彻底移除项目访问请撤销项目授权。权限变更记录在管理审计，不进入成员变更流。撤权引起的任务释放是公开任务事件。[审计与统计](TEAM-REPORTS.md) · [停服备份和恢复](TEAM-BACKUP.md#zh)

<a id="english"></a>
## Project permissions

Stop all writers, back up the database and matching archives, and replace every server and host tool before enabling restrictions. Servers before v2.9.0 ignore these restrictions. v3.1.0 keeps SQLite schema 7 and external schema 2. Opening earlier SQLite databases may run existing migrations. Without restrictions, current role defaults apply.

In `/admin`, open the project grant’s 操作权限 dialog, clear actions and save. Refresh on a stale role or revision. The host example above uses an unrestricted editor. Before each write, substitute the returned `revision`, `grantVersion` and `role` for the sample values. Even a new grant of the same role changes `grantVersion`. `--deny` replaces the entire list. `--reset` restores the current role defaults. Restrictions survive role changes and regranting.

Editors start with six actions. Readers can only lose `sources`. Both retain access to shared project content until their grant is removed. Members with `TWIG_TEAM_URL` and their own `TWIG_TEAM_TOKEN` can run `twig team my-permissions --project atlas` or call `team_permissions({"project":"atlas"})` for themselves. The `effective` list still requires valid leases, scopes, reviews and column grants.

- `tasks` prevents edits to archives with matching tasks, task writes, transfers and task experience capture. It also disables plan application, releases active assignments and invalidates pending requests. Claim again after access returns.
- `plans` blocks batch creation while preserving previews and any separate manual task rights.
- `records` blocks archive writes, shared publishing and spec proposals. Approval checks the author's current access.
- `memory` blocks memory writes, including personal entries and experience drafts. Task holders can supply `skipReason` when capture is required.
- `messages` blocks sending. Receiving and acknowledging remain available.
- `sources` blocks listing and previewing business sources. A change in permissions or grants during a preview discards the result, even when the same role is granted again.

Permission changes appear in admin audit only. Task releases remain visible to project members. [Reports](TEAM-REPORTS.md#english) · [Backup and recovery](TEAM-BACKUP.md#en)
