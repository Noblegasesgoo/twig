# 交付确认与撤销 · Delivery confirmation and revocation

[中文](#zh) · [English](#en)

<a id="zh"></a>
## 从需求到交付

**交付确认只记录管理员的决定。** 它不会改写任务、合并分支、调用 CI 或部署代码。撤销确认也不会回滚代码、重开任务或收回已交付的副本。

1. 用任务标题说明预期结果。单项工作可直接建任务。多仓库需求用 `team_plan` 预览拆解和依赖，再用 `team_apply_plan` 确认创建。查看计划时使用根任务的 `key`。
2. 成员按[任务协作流程](WORK.md)领取任务、更新进度并完成。项目要求验收时，管理员先在工作台核对当前任务版本、进度和规范，再通过验收。开启自动记忆的项目仍按既有流程提交经验或说明跳过原因。
3. 管理员登录 `/admin`，在项目工作台打开任务详情。计划按依赖顺序列出子任务和根任务，另列计划外直接依赖。单个任务显示自身和直接前置依赖。任务进度来自执行事件，**共享进度**取项目内同一 `key` 的最新 `progress` 记录。任务版本、时间和操作者对应最近一次执行事件。`scope` 只显示有效领取时实际声明的范围，完成后取完成前的最后一次声明。未声明时为空，计划建议不会充当实际范围。
4. 全部任务及所列依赖完成后，核对范围、进度、验收结论和证据，填写 1–1024 个字符的备注，再确认交付。根任务和子任务各自保留决定。普通成员不能代管理员确认。撤销后可以重新核对并确认，每次操作都会追加记录。

成员使用已配置的团队地址和个人令牌，按项目只读查询。以下两个调用等价。

```bash
twig team delivery --project atlas --key checkout
```

```text
team_delivery({"project":"atlas","key":"checkout"})
```

| 返回字段 | 核对方式 |
| --- | --- |
| `status` | `in_progress` 尚未全部完成，`ready` 待确认，`confirmed` 已确认，`revoked` 已撤销。 |
| `tasks[].review` | `none` 尚无审核，`approved` 已通过，`rejected` 已退回，`stale` 审核与当前版本、进度或规则不再一致。完成事件会引用完成前的受审版本。 |
| `rulesChanged` | 创建计划后项目策略或规范已变化。旧版已完成任务不自动重开，请管理员复核后决定是否确认。 |
| `history` | 最近 20 次决定，按版本倒序。若 `hasMoreHistory` 为真，完整历史仍在团队库和追加档案中。已确认时，若最新记录的 `snapshot` 与当前值不同，表示确认后资料有变化。 |

### 并发与可见范围

管理页以管理员 Bearer 令牌向 `POST /admin/delivery` 发送 `{"project":"atlas","key":"checkout"}`。写入时在这两个字段上增加 `action`（`confirm` 或 `revoke`）、`expectedRevision`（刚读取的交付 `revision`）、`snapshot`（原样传入）和 `note`。服务端在写事务内核对交付版本、任务与依赖、共享进度、验收版本、项目策略及规范。收到 409 后刷新详情并重新核对，勿自动重试。

快照还绑定对应的不可变档案标识，同一备份原样恢复时保持不变。恢复后如果产生不同材料，即使版本号再次相同，也须重新读取。快照不包含管理员备注或交付决定本身。按[恢复指南](TEAM-BACKUP.md#zh)隔离新旧实例，切换前轮换管理员和有效成员令牌，关闭旧页面并重新读取交付历史，禁止重放恢复前的操作。

成员须有该项目授权。只读返回不含管理备注、审核证据正文、会话、租约、私信或个人记忆。共享标题和进度对项目成员可见，勿粘贴凭据或私密内容。管理员备注也不得含密钥。每个决定在 `records/` 保留备注及版本依据，在 `audit/` 仅登记 `delivery.confirm` 或 `delivery.revoke` 和操作元数据。交付决定不进入公共变更流。管理员可用 [项目审计](TEAM-REPORTS.md) 核对版本与事件。

<a id="en"></a>
## From request to delivery

**Confirmation records an administrator’s decision.** It does not change tasks, merge branches, run CI or deploy code. Revoking a confirmation leaves code, completed tasks and distributed copies intact.

1. Describe the expected outcome in the task title. Create a single task directly or preview a plan with `team_plan` and apply it with `team_apply_plan`. Use the root task key to inspect the whole plan.
2. Follow the [team workflow](WORK.md#en) to claim tasks, report progress and complete the work. If review is required, an administrator must first review the active revision, progress and applicable rules. Existing experience capture requirements still apply.
3. In the project workbench at `/admin`, open the task details. A plan lists steps in dependency order, the root task and direct external dependencies. A single task shows its own prerequisites. Task progress comes from execution events. Shared progress comes from the latest public `progress` record with the same project and key. The task author and time identify the latest execution event. `scope` shows the actual active claim or the last claim before completion. It stays empty when no scope was declared. Planned paths do not count as evidence of a claim.
4. When every listed task and prerequisite is complete, review the scope, progress, review status and evidence. Enter a note of 1–1024 characters and confirm. Decisions apply to the selected key only. Only administrators can confirm or revoke. A new confirmation after revocation appends another record.

Members can use either example above with their team endpoint and personal token. Both require project access and are read-only.

| Field | Interpretation |
| --- | --- |
| `status` | `in_progress`, `ready` for confirmation, `confirmed` or `revoked`. |
| `tasks[].review` | `none`, `approved`, `rejected` or `stale`. Completion checks the preceding active revision. Changed progress, revisions or rules can supersede a review. |
| `rulesChanged` | Policy or specifications changed since plan creation. Completed work stays closed. Recheck historical evidence before deciding. |
| `history` | Latest 20 decisions, newest first. When `hasMoreHistory` is true, older decisions remain in the database and archives. A confirmed item's latest historical `snapshot` differing from its current value signals changed material. |

### Concurrency and visibility

The console sends `{"project":"atlas","key":"checkout"}` to `POST /admin/delivery` with the administrator Bearer token. To write, add `action` (`confirm` or `revoke`), `expectedRevision` from the latest delivery `revision`, the unchanged `snapshot`, and `note`. The server rechecks the decision revision, tasks, dependencies, shared progress, reviews, policy and specifications in the write transaction. On HTTP 409, refresh and review again before resubmitting.

The snapshot binds immutable archive identities and remains stable across an exact restore. New evidence after a restore changes the snapshot even when revision numbers match. The snapshot excludes admin notes and the decision itself. Follow the [recovery guide](TEAM-BACKUP.md#en) to isolate hosts and rotate admin and active member tokens before cutover. Close old pages, read the decision history again and discard queued operations from before recovery.

Members never receive administrative notes, review evidence text, sessions, leases, messages or personal memories through this view. Titles and shared progress are visible to project members. Keep secrets out of all fields, including notes. Each decision appends a note and version references under `records/`. The `audit/` entry contains only `delivery.confirm` or `delivery.revoke` and operation metadata. Decisions stay out of the public change feed. Administrators can check versions in the [project audit](TEAM-REPORTS.md#english).
