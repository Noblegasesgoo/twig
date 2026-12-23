# 跨机器协调文件与目录

同一团队项目的成员连接同一团队服务，约定统一的仓库别名。例如 `app` 在甲的机器上指向工作区里的前端仓库，在乙的机器上也代表这个仓库。团队服务只接收 `app/src/cart` 这样的逻辑路径。请勿提交本机绝对路径、凭证或不宜共享的文件名。

## 四人如何并行

| 成员 | 任务 key | 计划范围 | 处理方式 |
| --- | --- | --- | --- |
| 甲 | cart-ui | `app/src/cart` | 先领取购物车目录 |
| 乙 | cart-api | `api/src/cart` | 仓库不同，可同时领取 |
| 丙 | cart-test | `app/tests/cart` | 创建时指定依赖 cart-ui 和 cart-api，等两项完成后再领取 |
| 丁 | cart-badge | `app/src/cart/Badge.tsx` | 与甲的目录冲突，等待甲释放或与甲协商拆分范围 |

### 1. 创建和预检

用 `team_task_write` 创建任务。下例假定两个前置任务都已创建。依赖只能在创建时指定，限同项目已有任务。

```json
{"project":"shop","key":"cart-test","action":"create","expectedRevision":0,"title":"购物车联调","dependsOn":["cart-ui","cart-api"]}
```

领取前调用只读工具 `team_task_check`，传入已创建的任务和计划修改的路径。

```json
{"project":"shop","key":"cart-test","scope":["app/tests/cart"]}
```

- `canClaim` 综合判断本人权限、任务状态、交接对象、项目范围策略与当前冲突。读者能检查，只有编辑者可以领取。
- `blockedBy` 列出未完成的直接依赖。前置任务释放、到期都不会解除依赖。完成最后一项后，`team_task_events` 的完成事件会把后继任务键列入 `unblocked`。
- `conflicts` 排除预检任务自身，每个冲突任务展示一条已占用路径 `path` 和 `key`、`owner`、`expiresAt`。超过 20 项时 `hasMoreConflicts` 为真。可用 `team_task_list` 按键查看详细范围。锁定时会检查全部活动范围。
- 若无冲突也没有未完成依赖，仍不能领取，请核对 `state`、成员角色、交接对象，以及 `team_start` 中的项目策略。

### 2. 领取后再改文件

预检只反映读取时刻。若 `canClaim` 为真，用相同的 `scope` 和预检返回的 `revision` 调用 `team_task_write`。假设返回版本为 1。

```json
{"project":"shop","key":"cart-test","action":"claim","expectedRevision":1,"session":"laptop-c","scope":["app/tests/cart"],"ttlSeconds":900}
```

也可在获得明确授权后，用 [team_auto_claim](WORK.md#zh) 按优先顺序领取首个可用任务。服务端在同一写事务内复查权限、策略、版本、依赖和占用，并写入租约与任务事件。若两人同时预检成功后竞争重叠路径，只有先取得范围的一方能成功。收到 `conflict` 应重做预检。收到 `scope_required` 应核对项目的 `requireScope` 和 `repositories`。领取返回的 `lease` 仅保存在持有方，不得写入共享字段。

领取后，建议用 `team_edit_check` 核对每条拟改路径。下例由客户端私密替换租约占位符。检查只读，不会续租或拦截本机写入。

```json
{"project":"shop","key":"cart-test","session":"laptop-c","scope":["app/tests/cart/checkout.ts"],"lease":"<lease>"}
```

确认 `canEdit=true` 后再改文件。若为假，检查会话、租约、项目策略、`uncovered` 和 `conflicts`。未声明范围的任务无法通过检查。若其他任务没有声明范围，`hasUnscopedLeases` 会提醒另行协调。路径或租约变化时重新检查。

### 3. 续租、交接和释放

- 只有 `claim` 可声明范围。`renew` 和 `progress` 沿用原范围。变更范围需先停止修改，`release` 后以最新版本重新领取，期间不保证仍可取得原范围。
- `release`、`complete`、`handoff` 都会释放范围。交接只指定下一位领取人，接手人须重新预检和声明路径。
- 以服务端到期时间为准。到期、撤权或降为读者后，旧范围立即失效，原持有人应停止修改。活动范围可从任务列表和启动快照查看。历史事件和归档仍保留当时的声明。
- 启用强制范围前，先释放或交接无范围的旧租约，也可以等它们过期。若要求完成审核，请按当前任务、策略和已发布规范申请审核。

## 路径约定与边界

- 显式传入时为 1 至 32 条路径，每条最多 512 个 UTF-16 代码单元。仓库别名使用 1 至 64 个小写英文字母、数字、下划线或连字符。项目配置仓库清单后只接受其中的别名。
- 统一用正斜杠分隔，目录末尾不加斜杠。拒绝空段、点段、段首尾空白、段尾句点、反斜杠、控制及格式字符、百分号和 `:*?"<>|`。不支持通配符。Unicode 存储采用 NFC，比较时忽略大小写，重复声明无效。自 v2.3.0 起，`ẞ` 与 `ß`、`ς` 与 `σ` 也按相同字符比较。升级后请复查已有范围是否重叠。
- 任意一项相同或互为上、下级都算冲突，即使是同一成员的两个任务。`app/src` 覆盖 `app/src/cart`，与 `app/src2` 可并行。另一项目的同名路径不受影响。
- 服务不访问工作区，不能识别符号链接、不同别名指向同一仓库或未如实申报的改动。默认允许旧客户端省略范围，此类领取只锁任务本身。需要统一协作时请配置仓库清单并开启 `requireScope`，所有写入节点都应使用支持范围的版本。
- 范围保存在已有的任务事件 JSON 中。SQLite、MySQL 与 PostgreSQL 沿用原任务表和写事务，无需为范围另做迁移。
