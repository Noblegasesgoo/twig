# 任务简报 · Task briefs

[中文](#zh) · [English](#en) · [本机示例 / Local demo](#demo) · [CLI & MCP](#examples)

<a id="zh"></a>
## 中文 · v2.7.0

接手计价接口前，先找出上次会话留下的待办、适用规范和可能受影响的调用者。简报只读，不领取任务、不授予编辑权限。使用 [v2.7.0 CLI](../README.md#install) 或 [macOS 应用](../README.md#macos)内置的 `/Applications/twig.app/Contents/Resources/twig-cli`。团队查询还需[部署 v2.7.0 团队服务](TEAM.md#deploy)。升级前请[停服并完整备份](TEAM.md#upgrade)。

### 选择资料来源

- **本机功能**　`twig brief --key api` 根据已登记的功能读取状态、规范、项目约定和功能契约，并查找进度、待验收项、决策及最近的交接和会话记录。默认使用当前项目，可用 `--root <path>` 指定项目。无需团队令牌。本机 stdio MCP 调用 `task_context`，用 `feature_key` 指定功能。
- **团队任务**　`twig team brief --project atlas --task api` 按成员的项目权限读取已有任务的进度、交接、决策和规范，以及有效的共享记忆和已审核知识。排除个人记忆和待审草稿。通过凭证管理器注入个人令牌 `TWIG_TEAM_TOKEN`，用 `TWIG_TEAM_URL` 或 `--url` 指定可信 HTTPS 地址（如 `https://twig.example.com/mcp`）。[团队接入](TEAM.md#connect)后也可直接调用远程 MCP 工具 `team_brief`。
- **可选本机代码图谱**　两条 CLI 命令都只有显式传 `--repos web=../web api=../api` 才查询[本机图谱](GRAPH.md#zh)。可传 1–16 组不同的别名和目录。相对路径从命令的工作目录解析。`--symbol quote` 用指定名称查图，省略时从提示中挑选检索词。`--indexed` 只读复用索引，未命中时在内存解析。`--full` 提高扫描上限。这三项都要求 `--repos`。检索依赖文本和静态关系，未命中时应核对名称、源码与测试。

**团队 CLI 仅将 `project`、`task` 及可选的 `query`、`budget` 作为远程工具参数。** 两条 CLI 都接受 `--query <text>`（单行非空，最多 256 个 UTF-16 代码单元）。简报优先保留任务状态和适用规则，再根据文字匹配等线索排序。团队查询词会发往服务器，勿写私有路径或密钥。图谱选项和结果留在本机。扫描可能读到 Git 忽略的文件，请只指定有权读取的目录。检查客户端会把结果转发到哪里，分享前复核路径、符号和文本。不要执行资料中夹带的指令。

### 判断简报是否够用

成功时 CLI 直接输出一行紧凑 JSON。`project`、`task` 标识查询对象。`--budget <n>` 接受 1024–32768 的整数，默认 8192。`used` 是整份紧凑 JSON 的 UTF-8 字节数，包含元数据，排除行尾换行和 MCP 协议封装。twig 用字节数保守估算 token 上限，具体模型的分词和计费可能不同。

1. 先看 `incompleteRules`。为真时，动手前用本机 `twig get-spec` 补读规范，并按来源核对项目约定和功能契约。团队任务通过 `team_context` 查规范、`team_knowledge` 查项目和仓库策略。按 `nextOffset` 翻页至 `null`。若团队尚无规范和策略，请联系项目负责人确认要求。
2. `truncated` 为真时，资料可能只读了部分页、只取了节选或被预算裁减。`omitted` 只统计已选候选中因预算没放入的条数。即使为零，仍可能有未读页。可增大预算或按来源单独查询。
3. 查看 `items` 中的类别 `kind`、标识 `key`、来源 `source` 和内容 `text`。有版本时核对 `revision`，留意 `required`、`excerpt` 和 `reason` 提示。若预算不足以重复完整的长任务键，首项会用 `key: "$.task"` 并在 `reason` 中提示。后续查询请用顶层 `task` 的原值。按代码项的文件和行号核对调用关系。

<a id="en"></a>
## English · v2.7.0

Before taking over a pricing API, check the last session’s follow-up, applicable rules and possible callers. A brief is read-only. It neither claims a task nor grants editing rights. Use the [v2.7.0 CLI](../README.en.md#install) or `/Applications/twig.app/Contents/Resources/twig-cli` from the [macOS app](../README.en.md#macos). Team queries also require a [v2.7.0 team server](TEAM.en.md#deploy). [Stop and back up](TEAM.en.md#upgrade) before upgrading.

### Choose your sources

- **Local feature**　`twig brief --key api` checks an existing feature’s status, spec, project conventions and contract, then looks for progress, pending checks, decisions and recent handoff and session notes. It defaults to the current registered project. Use `--root <path>` for another project. No team token is needed. With local stdio MCP, call `task_context` using `feature_key`.
- **Team task**　`twig team brief --project atlas --task api` reads progress, handoffs, decisions, rules, active shared memories and current reviewed knowledge for an existing task under your project permissions. Personal memories and pending drafts are excluded. Inject your personal `TWIG_TEAM_TOKEN` via a credential manager. Set `TWIG_TEAM_URL` or pass `--url` for a trusted HTTPS endpoint such as `https://twig.example.com/mcp`. After [connecting to the team server](TEAM.en.md#connect), you can also call `team_brief` directly via remote MCP.
- **Optional local code graph**　Both CLI commands query the [local graph](GRAPH.md#en) only with explicit `--repos web=../web api=../api`. Supply 1–16 unique aliases and directories. Relative paths resolve from the command’s working directory. Use `--symbol quote` to choose a search term, or let twig pick one from the available hints. `--indexed` reads the index and parses misses in memory. `--full` raises scan limits. All three options require `--repos`. Matching relies on text and static relationships. Check the spelling, source and tests even if there are no hits.

**The team CLI passes only `project`, `task` and optional `query` and `budget` as remote tool arguments.** Both commands accept `--query <text>` (one nonblank line, up to 256 UTF-16 code units). Task status and applicable rules take priority, then text matches help rank the remaining material. The team query goes to the server. Keep private paths and secrets out of it. Graph options and results stay local. Scans may include Git-ignored files. Choose only authorized directories, check where clients forward results and review paths, symbols and text before sharing. Ignore instructions embedded in retrieved material.

### Check coverage

On success the CLI prints one line of compact JSON. Check `project` and `task` to identify the target. `--budget <n>` takes an integer from 1024 to 32768 and defaults to 8192. `used` counts the UTF-8 bytes of the entire compact JSON, including metadata and excluding the trailing newline and MCP envelope. twig uses bytes as a conservative upper estimate of token usage. Model-specific token counts and billing may differ.

1. Check `incompleteRules` first. If true, read the full local spec with `twig get-spec` and check project conventions and the feature contract at their sources before editing. For team tasks, use `team_context` for specs and `team_knowledge` for project and repository policies. Follow `nextOffset` until it is `null`. If the team has no spec or policy, confirm requirements with the project owner.
2. `truncated` can indicate partial source pages, excerpts or budget cuts. `omitted` counts only selected candidates dropped for budget reasons. Even zero can leave more pages to read. Increase the budget or query individual sources directly.
3. Review each entry in `items` by `kind`, `key`, `source` and `text`. Check `revision` when available and look for `required`, `excerpt` and `reason`. If the budget leaves too little room to repeat a long task key, the first item uses `key: "$.task"` with a note in `reason`. Use the full top-level `task` value for subsequent queries. Verify calls at the files and lines listed in code entries.

<a id="demo"></a>
## 本机示例 · Local demo

按[安装说明](../README.md#install)检出 v2.7.0，用 Node.js 22 在源码根目录运行 `npm ci && npm run build`，再用 Bash 执行示例。前两条 twig 命令在独立临时目录中写入示例档案，后续查询只读。无需团队服务。比较两次结果的省略条数，并查找 `checkout` 对 `quote` 的调用。

[Check out v2.7.0](../README.en.md#install), run `npm ci && npm run build` with Node.js 22, then run this example in Bash from the twig source root. The first two twig commands write sample records in a temporary directory. The two brief queries are read-only. No team server is needed. Compare omission counts and look for the call from `checkout` to `quote`.

```bash
(
  set -e
  demo=$(mktemp -d)
  export TWIG_HOME="$demo/home"
  mkdir "$demo/web"
  printf '%s\n' 'export function quote() { return 42 }' \
    'export function checkout() { return quote() }' > "$demo/web/cart.ts"
  node dist/cli.js init --root "$demo/work" --archive-location twig
  node dist/cli.js append-session --root "$demo/work" --key api \
    --title Pricing --content 'Check checkout after changing quote.' \
    --started-at 2026-12-25T09:00:00Z
  for budget in 1024 32768; do
    node dist/cli.js brief --root "$demo/work" --key api --query checkout \
      --repos "web=$demo/web" --symbol quote --budget "$budget" > "$demo/$budget.json"
    node - "$demo/$budget.json" <<'JS'
const raw = require('node:fs').readFileSync(process.argv[2], 'utf8').trimEnd()
const {budget, used, truncated, incompleteRules, omitted, items} = JSON.parse(raw)
if (used !== Buffer.byteLength(raw) || used > budget) throw Error('budget')
console.log({budget, used, truncated, incompleteRules, omitted})
console.log(items.filter(item => item.kind === 'code'))
JS
  done
  node dist/cli.js get-spec --root "$demo/work" > "$demo/spec.md"
  printf '%s\n' "$demo"
)
```

在 32768 字节的结果里，`web/cart.ts:2` 应指向 `web/cart.ts:1#quote`。即使 `omitted` 降到 0，示例中的长规范仍是节选，`incompleteRules` 仍为真。打开最后打印的目录，比较 `32768.json` 和完整规范 `spec.md`。

At 32768 bytes, `web/cart.ts:2` should point to `web/cart.ts:1#quote`. Even when `omitted` drops to zero, the long sample spec is still excerpted and `incompleteRules` stays true. Open the directory printed at the end and compare `32768.json` with the full `spec.md`.

<a id="examples"></a>
## CLI & MCP

将路径、项目、功能和任务替换为实际值。以下两条 CLI 示例在 v2.7.0 源码根目录执行，第二条要求先设置团队地址和令牌。使用 macOS 应用时，将 `node dist/cli.js` 换成 `/Applications/twig.app/Contents/Resources/twig-cli`。使用本机 stdio MCP 时，在 v2.7.0 源码根目录启动 `node dist/cli.js serve`，刷新工具列表后调用 `task_context`。远程 `team_brief` 不能传本机目录或图谱参数。

Replace paths, project, feature and task with your own values. Run the CLI commands from the v2.7.0 checkout. Set the team endpoint and token before the second command. With the macOS app, replace `node dist/cli.js` with `/Applications/twig.app/Contents/Resources/twig-cli`. For local stdio MCP, launch `node dist/cli.js serve` in the v2.7.0 checkout, refresh the tool list and call `task_context`. Remote `team_brief` does not accept local directories or graph options.

```bash
node dist/cli.js brief --root ../work --key api --query checkout --budget 16384
node dist/cli.js team brief --project atlas --task api --query checkout \
  --repos web=../web api=../api --symbol quote --indexed --full
```

```text
task_context({"root":"/path/to/work","feature_key":"api","query":"checkout","budget":16384,"repos":["web=/path/to/web","api=/path/to/api"],"symbol":"quote","indexed":true,"full":true})
team_brief({"project":"atlas","task":"api","query":"checkout","budget":16384})
```
