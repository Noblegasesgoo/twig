# Agent 自动协作 · Agent collaboration

[中文](#zh) · [English](#en) · [临时项目示例 / Disposable project](#demo) · [MCP](#mcp)

<a id="zh"></a>
## 中文 · v3.5.1

先[核对操作权限](TEAM-PERMISSIONS.md)。批量创建需要 `tasks` 和 `plans`，领取和交接需要 `tasks`。

先[部署 v3.5.1 团队服务](TEAM.md#deploy)，升级前请[停服并完整备份](TEAM.md#upgrade)。命令行用户可用 [v3.5.1 CLI](../README.md#install) 或 [macOS 应用](../README.md#macos)内置的 `/Applications/twig.app/Contents/Resources/twig-cli`。团队 MCP 客户端请连接获授权的 `/mcp`，刷新工具列表，用 `team_start` 核对身份、项目和策略。这些命令按次执行，不会在后台轮询任务、启动 Agent、修改代码或替接收人领取。

| 目的 | 远程 MCP | CLI（接在 `twig team` 后） |
| --- | --- | --- |
| 只读预览拆解 | `team_plan` | `plan` |
| 确认并创建任务 | `team_apply_plan` | `plan --apply <planHash>` |
| 查询依赖、可并行工作和冲突 | `team_schedule` | `schedule` |
| 按优先级领取一项 | `team_schedule` 后调用 `team_auto_claim` | `schedule --claim --session A --lease-file <新文件>` |
| 按指定成员顺序接受一份申请 | `team_auto_handoff` | `auto-handoff --opt-in` |

1. **规划。** 给出根任务的项目、键、标题和[逻辑路径](SCOPES.md)。`--scope app/src api/src` 按仓库别名分组，工作项键为 `<根任务键>-<别名>`。也可让现有 Agent 改用 `--steps-stdin` 传入 JSON 数组，最多 19 项。每项包含 `key`、`title`、`scope`，可用 `dependsOn` 指向同批工作项或已有任务。根任务负责验收，直接依赖本批末端工作项，因此等全部工作项完成才可领取。
2. **确认。** `steps` 按依赖顺序排列，根任务在最后。检查任务键、范围和依赖。获准写入的编辑者重发原始输入并附上对应的 `planHash`，服务在一次事务内创建任务并共享计划。若输入、项目策略、规范或外部依赖版本变化，重新预览并确认。计划一经创建便不可修改。不要把凭据、个人记录或本机绝对路径写进共享内容。
3. **调度。** 用根任务键查 `tasks`、候选列表 `candidates` 和可并行的任务键 `parallel`。优先推荐交给本人的任务，再按剩余依赖链从长到短排序，同等条件下沿用计划顺序。可传会话 `session`，该会话已持有本计划任务时不再推荐。依赖未完成就先处理上游，范围重叠就协调分工。明确允许领取后，服务按候选顺序重新核对版本、依赖、策略和占用情况。租约只保存在仓库外的私有新文件。核对实际领到的任务，对每条拟改路径执行 [`team_edit_check`](WORK.md#zh)，只在 `canEdit=true` 时编辑。
4. **交接。** 当前持有人停止编辑和自动写入，确认任务版本、会话和租约。若启用了[自动记忆](GOVERNANCE.md#zh)，先为该版本提交经验或跳过原因。提供 1–20 个不同的成员 ID。服务按名单顺序选择第一位仍有编辑权限且已对当前版本提交有效申请的成员。仅当任务已有可共享进度时才能省略 `--progress-stdin` 并沿用该进度。成功后旧租约和范围立即释放，接收方须重新领取并检查路径。完成审核仍按项目策略执行。

**如何读调度结果。** `wait_dependency` 时查看 `blockedBy`。`wait_scope` 时，`conflicts` 只列出该工作项遇到的首个占用者，协调后请重查。`parallel` 按候选顺序排除范围重叠的工作项，仅供分工参考，不预留租约。定向交接项只允许接收人领取，同一成员并行处理多项时应使用不同会话。

预览中的 `dependencies` 列出外部依赖版本和完成状态。`scope` 是计划范围，`activeScope` 是当前实际占用，`verify_lease` 提示先验证租约。

**自动领取暂停条件。** `rulesChanged` 表示建计划后策略或规范有更新，`hasUnscopedLeases` 表示有活跃租约未声明范围。任一为真，`schedule --claim` 会停止。CLI 会把调度结果中的 `key` 和 `planHash` 放入 `team_auto_claim` 的 `plan` 对象，服务在领取事务内再次检查两项暂停条件。自行接入 MCP 并按调度领取时也请传这两个字段。遇到冲突请暂停，重新阅读规范或与持有人确认。核对任务版本和范围后，可通过 [auto-claim](WORK.md#zh) 明确指定已确认的候选。

**权限和限制**

- 项目读者和编辑者都可预览、查调度。读者的候选列表为空。写入需要编辑权限。
- 每批 1–19 个工作项，另加一个验收任务。所有键须互不重复且未被占用。禁止循环依赖。自动生成的 `<根任务键>-<别名>` 和 `<别名> · <标题>` 分别限 128 和 256 个 UTF-16 代码单元。
- 每批最多 32 个不同的外部依赖，验收范围合并去重后最多 32 条路径。`--steps-stdin` 限 30,000 个 UTF-16 代码单元。含验收任务的 `steps` 序列化为紧凑 JSON 后不得超过 24,000 个 UTF-8 字节。

**失败后先核实状态。** 超时或断连时，先用 `team_task_list`、`team_schedule` 或 `team_handoff_requests` 确认是否已生效，再决定是否重试。续租或更新进度会改变版本，旧申请会失效。没有合格申请人时，请核对名单和当前版本。租约丢失或文件不可信时停止编辑，按[租约恢复步骤](WORK.md#zh)处理。

<a id="en"></a>
## English · v3.5.1

[Check your permissions](TEAM-PERMISSIONS.md#english). Batch creation needs both `tasks` and `plans`. Claims and handoffs need `tasks`.

[Deploy the v3.5.1 team server](TEAM.en.md#deploy). [Stop and back up](TEAM.en.md#upgrade) before upgrading. For command-line use, choose the [v3.5.1 CLI](../README.en.md#install) or `/Applications/twig.app/Contents/Resources/twig-cli` from the [macOS app](../README.en.md#macos). For remote MCP, connect to your authorized `/mcp` endpoint, refresh the tool list and check identity, project and policy with `team_start`. These commands run once. They do not poll in the background, launch agents, edit code or claim work for the recipient.

| Goal | Remote MCP | CLI after `twig team` |
| --- | --- | --- |
| Preview a plan without writing | `team_plan` | `plan` |
| Confirm and create tasks | `team_apply_plan` | `plan --apply <planHash>` |
| Check dependencies, parallel work and conflicts | `team_schedule` | `schedule` |
| Claim one item in priority order | `team_schedule` then `team_auto_claim` | `schedule --claim --session A --lease-file <new-file>` |
| Accept one request in recipient order | `team_auto_handoff` | `auto-handoff --opt-in` |

1. **Plan.** Supply the project, root task key, title and [logical paths](SCOPES.md). `--scope app/src api/src` groups work by repository alias and names each item `<root-key>-<alias>`. Your agent can instead pipe a JSON array of up to 19 items into `--steps-stdin`. Each item needs `key`, `title` and `scope`. Optional `dependsOn` entries can reference other items in the batch or existing tasks. The root task covers acceptance. It depends directly on the last items in each chain, so all items must finish first.
2. **Confirm.** Review task keys, scopes and dependencies in `steps`. Prerequisites appear first and the root comes last. With permission to proceed, an editor resubmits the original input with its `planHash`. The server creates the tasks and shares the plan in one transaction. Preview and confirm again after changes to the input, project policy, specs or external dependency revisions. Once created, the plan is immutable. Keep credentials, personal notes and local absolute paths out of shared content.
3. **Schedule.** Query the root key for `tasks`, ranked `candidates` and task keys that can run in `parallel`. Handoffs to you come first, followed by longer remaining dependency chains. Ties follow plan order. If you pass a `session` that already holds an item in this plan, no further work is suggested. Finish prerequisites first and coordinate overlapping scopes. With explicit permission to claim, the server checks revisions, blockers, policy and availability again in candidate order. Store the lease in a new private file outside the repository. Verify the task actually claimed. Run [`team_edit_check`](WORK.md#en) for every path and proceed only when `canEdit=true`.
4. **Hand off.** The holder stops edits and automatic writes, then verifies the task revision, session and lease. If [automatic memory](GOVERNANCE.md#en) is on, first submit a lesson or skip reason for that revision. List 1–20 distinct member IDs in priority order. The server selects the first editor with a valid request for the current revision. Omit `--progress-stdin` only if the task already has progress suitable for sharing. Success immediately releases the old lease and scope. The recipient must claim again and check paths. Completion reviews still apply.

**Reading the schedule.** For `wait_dependency`, inspect `blockedBy`. For `wait_scope`, `conflicts` shows only the first conflicting holder for that item. Coordinate and check again. The `parallel` list skips overlapping scopes in candidate order. It does not reserve leases. Only the designated recipient can claim a handoff. Use separate sessions for concurrent work by one member.

The preview lists external revisions and completion in `dependencies`. Compare the planned `scope` with the current `activeScope`. Check the lease first when you see `verify_lease`.

**When automatic claiming stops.** The CLI stops `schedule --claim` if policy or specs changed since planning (`rulesChanged`) or a lease has no declared scope (`hasUnscopedLeases`). The CLI passes the schedule’s `key` and `planHash` in the `plan` object of `team_auto_claim`. Send both fields when following a schedule via MCP so the server can recheck both conditions in the claim transaction. Pause on conflict. Read the updated rules or coordinate with the holder, then check the task revision and scope and explicitly select reviewed candidates with [auto-claim](WORK.md#en).

**Access and limits**

- Project readers and editors can preview and inspect schedules. Readers get an empty candidate list. Writes require editor access.
- A batch includes 1–19 items plus the acceptance task. Use distinct, unused keys and avoid cycles. Generated keys (`<root-key>-<alias>`) and titles (`<alias> · <title>`) must fit in 128 and 256 UTF-16 code units respectively.
- Each batch may reference up to 32 distinct external dependencies. The combined acceptance scope can contain up to 32 distinct paths. The CLI accepts 30,000 UTF-16 code units for `--steps-stdin`. Compact JSON for `steps`, including the root, must fit in 24,000 UTF-8 bytes.

**Check state before retrying.** After a timeout or disconnect, inspect `team_task_list`, `team_schedule` or `team_handoff_requests` to see what took effect. Renewal or progress updates change the revision and invalidate old requests. If nobody qualifies, check the list and current revision. Stop editing if the lease is lost or the file looks unsafe. Follow the [recovery steps](WORK.md#en).

<a id="demo"></a>
## 临时项目示例 · Disposable project

按[安装说明](../README.md#install)检出 v3.5.1，在源码根目录用 Node.js 22 执行 `npm ci && npm run build`，再用 Bash 运行下列示例。启动一个干净的子 shell，逐段运行，遇错即停。仅在本机临时库模拟两位编辑者，实际团队中每人用自己的终端和令牌，通过 HTTPS 连接服务。关闭命令跟踪，不要打印令牌或租约。

[Check out v3.5.1](../README.en.md#install) and run `npm ci && npm run build` with Node.js 22 in the source root. Use Bash for the example below. Open a clean subshell and run one block at a time. Stop on errors. This simulates two editors in a disposable local database. On a real team use separate terminals, personal tokens and HTTPS. Keep tracing off and never print tokens or leases.

```bash
env -i PATH="$PATH" HOME="$HOME" /bin/bash --noprofile --norc
```

### 1. 创建测试项目 · Create the test project

```bash
set +x
umask 077
demo=$(mktemp -d "$HOME/.twig-atlas.XXXXXXXX") || exit 1
export TWIG_TEAM_HOME="$demo/team" TWIG_HOME="$demo/client"
atlas_team() { node dist/cli.js team "$@"; }
atlas_team project add atlas &&
alice=$(atlas_team member add alice) &&
bob=$(atlas_team member add bob) &&
atlas_team grant atlas alice editor &&
atlas_team grant atlas bob editor || exit 1
node dist/cli.js team serve --host 127.0.0.1 --port 0 2>"$demo/server.log" &
server=$!
```

等 `cat "$demo/server.log"` 显示端口后继续。Wait until `cat "$demo/server.log"` shows the listening port.

```bash
port=$(sed -n 's/^twig team .* port \([0-9]*\) .*/\1/p' "$demo/server.log")
[[ -n "$port" ]] && kill -0 "$server" || exit 1
export TWIG_TEAM_URL="http://127.0.0.1:$port/mcp"
atlas_alice() { TWIG_TEAM_TOKEN="$alice" atlas_team "$@"; }
atlas_bob() { TWIG_TEAM_TOKEN="$bob" atlas_team "$@"; }
```

### 2. 比较两份预览 · Compare two previews

先按仓库拆解，再试含联调依赖的自定义计划。这里只应用第二份。
First preview the split by repository, then add an integration step with dependencies. Apply only the second preview.

```bash
atlas_alice plan --project atlas --key checkout --title '结账' --scope app/src api/src
cat >"$demo/steps.json" <<'JSON'
[
  {"key":"checkout-api","title":"API","scope":["api/src"]},
  {"key":"checkout-ui","title":"UI","scope":["app/src"]},
  {"key":"checkout-test","title":"Integration","scope":["qa/tests"],"dependsOn":["checkout-api","checkout-ui"]}
]
JSON
atlas_plan() {
  atlas_alice plan --project atlas --key checkout --title '结账' --steps-stdin "$@" <"$demo/steps.json"
}
atlas_plan >"$demo/preview.json" && cat "$demo/preview.json"
```

核对第二份预览。仅在批准后运行下一段，读取预览中的 `planHash` 并创建任务。
Review the second preview. Only after approval, run the next block to read its `planHash` and create the tasks.

```bash
approved=$(node -p 'require(process.argv[1]).planHash' "$demo/preview.json") &&
atlas_plan --apply "$approved" &&
atlas_alice schedule --project atlas --key checkout
```

### 3. Alice 领取一项 · Alice claims one item

`checkout-api` 和 `checkout-ui` 可并行，`checkout-test` 和根任务仍被阻塞。确认允许领取一项后执行。以下假设领到 `checkout-api`，版本为 2，结果不同时请替换键、版本和范围。

`checkout-api` and `checkout-ui` can run in parallel. `checkout-test` and the root are blocked. Run this only with approval to claim one task. The remaining steps assume `checkout-api` at revision 2. Adjust the key, revision and paths if your results differ.

```bash
atlas_alice schedule --project atlas --key checkout --claim --session A --lease-file "$demo/a.lease"
```

```bash
TWIG_TEAM_LEASE="$(<"$demo/a.lease")" atlas_alice edit-check --project atlas \
  --key checkout-api --session A --scope api/src/cart.ts
```

### 4. Bob 申请，Alice 交接 · Bob requests, Alice hands off

```bash
atlas_bob handoff request checkout-api --project atlas --revision 2 &&
atlas_alice handoff list --project atlas --key checkout-api
```

确认 Bob 的申请为 `pending`。Alice 停止编辑并同意交接后执行。进度对项目成员可见。
Check that Bob’s request is `pending`. Proceed once Alice stops editing and approves the handoff. Project members can see the progress.

```bash
printf '%s\n' 'API ready for review' |
  TWIG_TEAM_LEASE="$(<"$demo/a.lease")" atlas_alice auto-handoff --project atlas \
    --key checkout-api --revision 2 --session A --recipients bob --opt-in --progress-stdin
atlas_bob handoff list --project atlas --key checkout-api --sent
```

### 5. Bob 重新领取 · Bob claims a fresh lease

确认 `accepted` 和 `handoffRevision=3` 后，Bob 只领取刚收到的工作项。检查应返回 `canEdit=true`。
After verifying `accepted` and `handoffRevision=3`, Bob claims only the item handed to him. Expect `canEdit=true`.

```bash
printf '%s\n' '[{"key":"checkout-api","expectedRevision":3,"scope":["api/src"]}]' |
  atlas_bob auto-claim --project atlas --session B --confirm --lease-file "$demo/b.lease" &&
TWIG_TEAM_LEASE="$(<"$demo/b.lease")" atlas_bob edit-check --project atlas \
  --key checkout-api --session B --scope api/src/cart.ts
```

停止测试服务，核实打印的私有目录后删除该临时目录及其中的租约，退出子 shell。
Stop the test server, verify and remove the printed private directory including both leases, then exit the subshell.

```bash
kill "$server" && wait "$server"
unset alice bob
printf '%s\n' "$demo"
```

<a id="mcp"></a>
## 远程 MCP · Remote MCP

用另一个空白测试项目单独运行，替换项目名。下面只演示按仓库拆解。核对预览并获准后填入实际哈希。按服务返回的键、范围和修订执行后续操作。租约仅通过私密渠道传入。

Run separately in a fresh test project and replace the project ID. This example uses the repository split. Review and approve the preview before substituting its hash. Use the actual task keys, scopes and revisions from the server. Inject leases privately.

```text
team_plan({"project":"atlas","key":"checkout","title":"结账","scope":["app/src","api/src"]})
team_apply_plan({"project":"atlas","key":"checkout","title":"结账","scope":["app/src","api/src"],"planHash":"<planHash>","optIn":true})
team_schedule({"project":"atlas","key":"checkout"})
```

Alice 经授权后将选定的调度候选传给 `team_auto_claim`，保存返回的私密租约。Bob 发起申请，Alice 确认后交接。Bob 随后用自己的会话领取，详见[双人示例](WORK.md#demo)。

With permission, Alice passes the selected candidate to `team_auto_claim` and saves the returned lease privately. Bob requests the task. Alice approves the handoff. Bob then claims in his own session as in the [two-editor example](WORK.md#demo).

```text
team_auto_claim({"project":"atlas","session":"A","optIn":true,"candidates":[{"key":"checkout-app","expectedRevision":1,"scope":["app/src"]}]})
team_handoff_request({"project":"atlas","key":"checkout-app","expectedRevision":2,"action":"request"})
team_auto_handoff({"project":"atlas","key":"checkout-app","expectedRevision":2,"session":"A","recipients":["bob"],"lease":"<lease>","optIn":true,"progress":"UI ready for review"})
```
