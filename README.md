# twig 🌿

[English README](README.en.md) · 中文文档（当前）

<div align="center">
  <img src="assets/logo.svg" alt="twig logo" width="120">
</div>

**twig（树枝）🌱 是一个树枝状的本地开发工作流框架**：项目是一根树枝，Agent 们在上面发芽、长出茂密的枝叶。它把一套「档案驱动、确认门禁、证据验收」的开发工作流，以 **CLI + MCP Server + Web 看板 + 桌面应用**形态接入任意本地开发 Agent（Kimi Code、Claude Code 等）。**所有数据存在开发者本地**（`~/.twig/twig.db`），档案文件留在各项目仓库内作为交接权威载体。

**它解决什么**：多 Agent / 多 Session 接力开发时，进度、决策、验证证据不再依赖聊天上下文或某个 Agent 的私有记忆——仓库文件是唯一共享记忆；新需求按确认的源分支自动拉临时分支，有依赖自动排队，提交永远由开发者本人执行。

> 📣 **从 devguard 更名而来**：本框架原名 devguard。旧命令、旧环境变量、旧配置文件在过渡期内全部兼容（会打弃用提示），迁移说明见下文「从 devguard 迁移」。

## 5 分钟上手

```bash
# 1. 部署（每台机器一次）
git clone https://github.com/Noblegasesgoo/twig ~/projects/twig && cd twig
npm install && npm run build

# 2. 接入任意项目（对项目的 Agent 说一句即可，也可手动执行 init）
#    在 Agent 会话中发送：
```

> **接入 twig：请按 twig 仓库 docs/AGENT-ONBOARDING.md 的操作规程执行（定位本机 twig → init → 自检 → 暂存，commit 由我执行）。**

```bash
# 手动等价命令（在目标仓库根目录）：
node ~/projects/twig/dist/cli.js init --root .
node ~/projects/twig/dist/cli.js check --root .
```

接入后：每个 Agent 会话自动遵守工作流；`twig web` 打开看板；桌面端见下节。完整工作约定（开工拉分支/依赖排队/交接自检）见 [docs/AGENT-ONBOARDING.md](docs/AGENT-ONBOARDING.md)——**该文件整段可作为系统提示词发给任意 Agent，它是跨机器通用的**。

> **两条部署路线都通**：clone+build（开发者，CLI 在 `~/projects/twig`）；或只下载下方 Release 桌面端（非开发者/不想装 Node，CLI 内置于 `.app`，agent 定位序列自动命中）。两条路线下「对 agent 说接入」的体验完全一致。

## 界面

**功能看板**（`twig web`，默认 <http://127.0.0.1:8577>）：全部项目一屏总览——功能状态、临时分支与主处理锁、依赖阻塞、未勾验收项、交接自检趋势图（绿=通过/红=失败）、一键运行自检/反向同步/规范升级、按项目过滤、亮/暗双主题切换（localStorage 持久化，`?theme=light|dark` 可深链指定）、30 秒自动刷新。写接口有 CSRF 边界：POST/PUT 统一校验 Origin/Referer 必须指向本服务（缺失视为 curl 放行，恶意来源 403），功能 key 走白名单校验（中英文/数字/连字符/下划线），阻断跨站伪造写与路径穿越写。

![功能看板（暗色）](docs/images/dashboard-board.png)

![功能看板（亮色）](docs/images/dashboard-light.png)

**档案文件**（看板页签，支持 `#files` 深链）：项目下拉切换，文件夹树形浏览（可折叠）所有项目的过程文件（规范/开发索引/六件套），点击即载入等宽编辑器，保存即原子写入 + 自动暂存 + 刷新同步基线（不产生漂移告警）。

![档案文件](docs/images/dashboard-files.png)

## 桌面应用

twig 同时是一个桌面应用（Electron 壳，复用同一套 web 看板）🖥️。

**直接下载（macOS，GitHub Release）**：

| 架构 | 下载 |
| --- | --- |
| Apple Silicon（M 系列） | [twig-0.9.2-arm64-mac.zip](https://github.com/Noblegasesgoo/twig/releases/latest/download/twig-0.9.2-arm64-mac.zip) |
| Intel | [twig-0.9.2-x64-mac.zip](https://github.com/Noblegasesgoo/twig/releases/latest/download/twig-0.9.2-x64-mac.zip) |

下载解压后把 `twig.app` 拖进「应用程序」。首次打开如被 Gatekeeper 拦截（未签名应用）：右键 app → 打开 → 打开，或执行 `xattr -dr com.apple.quarantine /Applications/twig.app`。

**源码运行**：

```bash
npm run desktop        # 直接以桌面窗口打开（自动启动/复用本地服务）
npm run dist:mac       # 打包出未签名的 twig.app（release/）
```

特点：主进程只做生命周期管理（启动 twig 服务、开窗口、退出时回收子进程），业务全在服务内；用 `ELECTRON_RUN_AS_NODE` 让 electron 二进制充当 node 跑 CLI，**不依赖系统安装 Node**；单实例锁（重复打开聚焦已有窗口）；8577 已有服务在跑时自动复用。electron/electron-builder 均为可选依赖，安装失败不影响 CLI/MCP 核心功能。

## twig 工作流

一个功能从开工到交接的标准闭环（Agent 侧每个环节都有等价 CLI 命令与 MCP 工具）🌳：

**1. 接入（每个仓库一次，幂等）**——`init` 登记项目 → 写 `.twig.json`（随仓库走）→ 生成 `doc/development/`（规范 + 开发索引）→ 补 `AGENTS.md` 入口 → `check` 自检 0 错误即接入完成。

**2. 开工前必读**——`get-spec` 读当前生效规范全文，`status` 看全部功能状态/分支/锁（这就是全局广播队列，所有 Agent 启动必读）。

**3. 开工登记**——`start-feature`：

- **新需求**：先与开发者**确认源分支**，再执行
  `start-feature --key <key> --type 新需求 --session <S-xxx> --base <源分支>`。
  twig 从源分支拉临时分支 **`<源分支>-<key>`**（如 `main-奖励配置`；源分支存在性与分支名 ref 合法性都有校验；不用 `/` 分隔是因 git 禁止 `X` 与 `X/...` 共存）并获得主处理锁，状态置「开发中」。不传 `--base` 时默认以当前分支为源（输出会提示应先确认）。完成后由开发者本人合回源分支。
- **其他任务类型**（延续/变更/缺陷/重构/验证续作）：同样用 `start-feature`，复用当前分支，仅登记与加锁。
- **依赖排队**：`--depends-on a,b` 声明依赖，任一依赖未「已完成」则登记为「排队中」（退出码 2）、**不拉分支不改代码**；等开发者合并依赖、执行 `update-status --status 已完成` 后重跑 start-feature 即解除排队。

**4. 开发中**——`record-decision` 追加决策记录（选项/理由/影响，穿透写仓库文件 + 登记本地库）；`update-status` 流转状态（待澄清/待确认/开发中/验证中/阻塞/已完成）。

**5. 交接前**——`append-session` 追加会话记录（目标/操作/验证/交接）；`check` 交接自检通过（exit 0）才可交接；显式 `git add` 本任务相关路径。**commit / push / 合并永远由开发者本人执行**。

自检覆盖（`check` / `check_handoff`，error 硬检查 + warn 启发式）：规范文件存在、开发索引存在、每个功能六件套完整、索引↔目录双向一致、档案 .md 显式暂存；警告项：验收清单「已勾选但含否定措辞」启发式、档案在 twig 之外被修改的漂移检测（人工改过档案后跑 `sync` 重建基线）、任务级别 M/L 的功能存在未勾验收项、持有超阈值（默认 24h，`.twig.json` 的 `staleLockHours` 可覆盖）的僵尸锁提示；证据项：配置了 `qualityCommands` 但从未执行给 warn，最近一次质量执行失败给 **error**（exit code 是客观证据）。

## CLI 参考

全局安装（`npm i -g`）后命令为 `twig`；源码部署为 `node <twig>/dist/cli.js`；桌面端内置包装脚本 `twig-cli`——三者完全等价。不带参数启动即进入 stdio MCP Server（等价 `serve`）。

| 命令 | 说明 |
| --- | --- |
| `init --root <path>` | 接入仓库：登记项目、写 `.twig.json`、播种规范、生成开发索引、补 AGENTS.md 入口（幂等）。**换机后重复 init 即恢复全局队列**：db 无记录的功能 key 从 `features/` 目录与开发索引回写（db 已有记录一律不动）。可选 `--name` `--archive-root`（默认 `doc/development`）`--spec-file` `--no-agents-md` |
| `check --root <path>` | 交接自检，exit 1 = 有 error（CI 门禁同此命令）；`--with-quality` 顺带执行质量命令（默认不执行，避免拖慢） |
| `run-quality --root <path>` | 逐条执行 `.twig.json` 的 `qualityCommands`（shell 命令，仓库根执行，单条默认超时 10 分钟，`qualityTimeoutSeconds` 可配），记录 exit code 与输出摘要入库；未配置返回「未配置」不报错；有失败 exit 1 |
| `update-checklist --key <k>` | 结构化回写验收清单：`--check`/`--uncheck` 按条目序号（1 起）或文本匹配（模糊匹配多个候选时报错列出候选），`--append` 追加新项；穿透写文件并刷新同步基线 |
| `status` | 全部已登记项目与功能状态一览 |
| `get-spec --root <path>` | 输出当前生效规范全文（含版本号） |
| `start-feature --key <k> --type <t> --session <S-xxx>` | 开工登记：新需求从 `--base` 源分支拉 `<源分支>-<key>` 临时分支 + 主处理锁；`--depends-on` 逗号分隔；排队退出码 2 |
| `update-status --key <k> --status <s>` | 更新功能状态与主处理 Session；可选 `--title` |
| `append-session --key <k> --title <t> --content <md> --started-at <ISO>` | 追加会话记录（穿透写仓库文件 + 登记本地库）；可选 `--ended-at` |
| `record-decision --key <k> --title <t> --body <md>` | 追加决策记录 |
| `lock acquire\|release --key <k> --session <S-xxx>` | 主处理锁；持有者失联时 `release --force`（须事后在会话记录说明理由） |
| `sync --root <path>` | 反向同步：重建档案哈希基线（check 的漂移检测以此为依据） |
| `diff-spec --root <path> [--from v1] [--to v2]` | 规范版本行级 diff（不传版本则最早 vs 最新） |
| `upgrade-spec --root <path> [--all] [--to v] [--force]` | 规范升级助手：内置模板新版本递增写入 spec_versions + 物化覆盖仓库规范文件 + 自动追加含 diff 摘要的决策记录（features/规范升级/决策记录.md 单文件，不建六件套）；模板未变时零写入返回「已是最新」；`--to` 必须大于当前版本（拒绝降级/覆盖历史版本）；磁盘规范文件有本地修改时拒绝升级，`--force` 强制覆盖并在决策记录正文留痕；项目目录不存在则跳过不复活目录树；`--all` 批量升级全部已登记项目（逐项目独立成败，目录不存在单独标注，汇总报告） |
| `web [--port 8577] [--host 127.0.0.1]` | Web 看板（自检/同步/升级规范/开工登记/状态流转） |
| `serve` | stdio MCP Server（默认命令） |

## MCP 客户端注册

Kimi Code（`~/.kimi-code/config.toml` 或项目配置）：

```toml
[[mcp_servers]]
name = "twig"
command = "node"
args = ["/path/to/twig/dist/index.js"]
```

Claude Code：`.mcp.json`

```json
{
  "mcpServers": {
    "twig": {
      "command": "node",
      "args": ["/path/to/twig/dist/index.js"]
    }
  }
}
```

## Agent 可用工具（15 个）

| 工具 | 说明 | 规范对应 |
| --- | --- | --- |
| `get_spec` | 获取当前项目生效规范全文（含版本） | 启动检查必读 |
| `start_feature` | **开工登记（新需求分支规则）**：新需求从源分支（`base`，开工前必须先与开发者确认，默认当前分支）拉临时分支 `<源分支>-<key>` + 主处理锁；`depends_on` 声明依赖，依赖未「已完成」自动排队不拉分支 | §14 |
| `list_features` / `get_feature_state` | 功能清单 / 单功能完整状态（含**分支、任务类型、依赖与排队状态**、锁持有者）——这就是全局广播，所有 Agent 启动必读 | 启动检查、广播 |
| `append_session` | 追加会话记录（穿透写仓库文件 + 登记本地库） | 交接 |
| `record_decision` | 追加决策记录（选项/理由/影响） | 决策记录 |
| `check_handoff` | 交接自检：规范存在、六件套完整、索引↔目录一致、档案显式暂存、漂移检测、质量执行证据、M/L 未勾验收项 | §12 自检 |
| `update_feature_status` | 更新功能状态与主处理 Session（开发者合并后由 Agent 置「已完成」） | 状态机 |
| `update_checklist` | 勾选/取消勾选/追加验收项，穿透写 `验收清单.md` 并刷新同步基线（文本模糊匹配歧义时报错列候选） | 验收闭环 |
| `run_quality` | 执行 `.twig.json` 的 `qualityCommands`，结果（命令/exit code/输出摘要）入库并进入自检报告与看板趋势 | §1.1 验证证据 |
| `sync_files` | 反向同步：人工直接改过档案文件后重建哈希基线 | 防双事实源漂移 |
| `acquire_lock` / `release_lock` | 功能主处理锁：同一功能同一时刻仅一个 Session，`force` 兜底 | 多 Session 并发 |
| `diff_spec` | 规范任意两版本的行级 diff | 规范升级评估 |
| `upgrade_spec` | 规范升级助手（模板先行批量落地）：内置模板新版本递增入库 + 物化覆盖仓库规范 + 自动追加含段落/条目级 diff 摘要的决策记录（features/规范升级/决策记录.md 单文件，不建六件套、不进功能队列/看板）；模板未变时幂等返回「已是最新」；`to_version` 必须大于当前版本（拒绝降级/覆盖历史版本）；磁盘规范文件有本地修改时拒绝升级，`force=true` 强制覆盖并在决策记录正文留痕；项目目录不存在则跳过不复活目录树；`all=true` 批量升级全部已登记项目（目录不存在单独标注） | 规范升级 |

> **提交权归开发者**：twig 与 Agent 全程只执行 `git add`（暂存），**绝不执行 `git commit` / `push` / 合并**——提交描述由开发者本人编写，这是设计约束而非临时约定。

## 设计原则

1. **无缝接入**：接入一个项目 = 在该仓库执行一次 `twig init`（写 `.twig.json` + 补 `AGENTS.md` 入口），Agent 侧零配置改造。
2. **仓库文件是权威**：六件套档案（功能契约/当前进度/需求与方案/决策记录/会话记录/验收清单）随 Git 走，可评审、可离线；twig 库做版本化、索引与校验，写入一律穿透到文件（追加写，不改历史）。
3. **新需求分支规则 + 全局广播 + 依赖排队**：新需求经 `start_feature` 从开发者确认的源分支拉临时分支 `<源分支>-<key>` 并加主处理锁；所有 Agent 启动时读集中队列（list_features）即完成广播；`depends_on` 让有先后顺序的任务自动排队。
4. **提交权归开发者**：twig 与 Agent 只维护暂存区，永不 commit/push/合并。
5. **可维护、快迭代**：严格分层 `mcp/web(协议) → services(业务) → storage(SQL) → domain(纯类型)`，SQL 全部集中在 `src/storage/repositories.ts`，模板集中在 `templates/`；新增能力 = 加一个 service 方法 + 注册一个 CLI 命令 / MCP 工具 / HTTP 路由。
6. **降级可用**：服务不可用时 Agent 直接读仓库档案文件，恢复后补登记——twig 是增强，不是硬依赖。

## 数据存放在哪

| 数据 | 位置 |
| --- | --- |
| twig 本地库（项目登记、功能/会话/决策索引、规范版本、同步基线、锁、自检历史） | `~/.twig/twig.db`（SQLite 单文件，WAL；可用环境变量 `TWIG_HOME` 改目录） |
| 项目配置（路径映射） | 各仓库 `.twig.json`（随仓库走） |
| 规范与档案权威载体 | 各仓库 `doc/development/`（默认 archive_root）下 Markdown 文件 |

备份 = 拷贝 `~/.twig/` 一个目录；换机 = 整体拷贝 + 各仓库 `.twig.json` 已在仓库里 + 在各仓库重跑一次 `twig init`（自动从 `features/` 目录与开发索引重建 db 功能记录，db 已有记录不动）。

## 从 devguard 迁移 🔁

本项目原名为 **devguard**，更名 twig 后旧用法在过渡期内全部兼容：

| 旧 | 新 | 兼容行为 |
| --- | --- | --- |
| 命令 `devguard` | `twig` | 全局包更名后请用 `twig`；旧全局安装的 `devguard` 命令仍指向同一 CLI |
| 环境变量 `DEVGUARD_HOME` | `TWIG_HOME` | 旧变量仍生效，stderr 打弃用提示 |
| 配置文件 `.devguard.json` | `.twig.json` | 旧文件仍被读取（打弃用提示）；`twig init` 会自动将其重命名为 `.twig.json` |
| 本地库 `~/.devguard/devguard.db` | `~/.twig/twig.db` | 首次启动自动整体拷贝迁移（仅默认数据目录、未显式指定 `TWIG_HOME`/`DEVGUARD_HOME` 时；旧文件保留，确认后可自行删除 `~/.devguard`） |
| 桌面端 `devguard.app` / `devguard-cli` | `twig.app` / `twig-cli` | 下载新 Release 替换即可 |

## 目录结构

```text
assets/
└── logo.svg                 # twig 品牌图标（树枝 + 新芽；build/icon.icns 由它生成）
src/
├── index.ts / cli.ts        # MCP stdio 入口 / CLI（commander，14 个子命令，默认 serve）
├── version.ts               # package.json 版本读取（CLI --version 与 MCP server 声明共用，输出恒与包版本一致）
├── domain/types.ts          # 纯类型 + 任务类型/六件套清单常量
├── storage/
│   ├── db.ts                # better-sqlite3 打开 + 迁移（user_version 递增，v1→v4；twigHome/旧库迁移仅默认目录）
│   └── repositories.ts      # 全部 SQL（projects/features/sessions/decisions/spec_versions/handoff_runs/file_sync/session_locks）
├── services/
│   ├── projectResolver.ts   # cwd/参数 → 项目（最长根路径前缀匹配；.twig.json 解析与旧名兼容）
│   ├── specService.ts       # 规范模板播种/版本化/占位符渲染/LCS 行级 diff/upgrade_spec 升级助手
│   ├── archiveService.ts    # 六件套初始化、追加写穿透、开发索引维护、git add 尽力而为
│   ├── branchService.ts     # 新需求临时分支 <源分支>-<key>、源分支/ref 校验、依赖排队
│   ├── featureService.ts    # 功能状态聚合 + 写入穿透编排 + Session 锁
│   ├── syncService.ts       # 反向同步基线（sha1）与漂移检测
│   └── handoffService.ts    # 交接自检（error 硬检查 / warn 启发式 / drift 漂移）
├── mcp/server.ts            # MCP 协议层（低层 Server API，15 个工具注册）
└── web/server.ts            # 看板 HTTP 协议层（overview/自检/同步/升级规范/开工/流转 API + 档案文件读写，路径穿越防护；写路由 Origin/Referer 同源校验防 CSRF，history limit 夹取 1-200）
templates/
├── spec/通用开发工作流规范.md   # 通用化规范模板（{{archive_root}} 占位符）
├── archive/*.md             # 六件套模板（{{feature_key}}/{{feature_name}} 占位符）
└── web/                     # 看板前端（零构建原生 ES Modules，无外部依赖）
    ├── index.html           # 纯标记 + SVG 图标库
    ├── css/main.css         # 双主题设计令牌（:root 亮色 / [data-theme="dark"]）
    └── js/
        ├── main.js          # 入口：路由/页签/事件绑定/30 秒自动刷新
        ├── api.js           # 全部 fetch 封装
        ├── ui.js            # 共享工具（esc/cssId/icon/状态排序）
        ├── board.js         # 功能看板视图（表格/自检/趋势图）
        ├── files.js         # 档案文件视图（项目切换/文件夹树/编辑器）
        └── theme.js         # 亮/暗主题切换与持久化
desktop/main.cjs             # Electron 壳（生命周期管理，ELECTRON_RUN_AS_NODE 跑 CLI）
scripts/twig-cli             # 桌面端内置 CLI 包装脚本（无需系统 Node）
tests/                       # vitest：repositories + handoff/穿透 + sync/lock/diff + branch + web API + CLI 兼容回退 + upgrade-spec 升级助手
```

## 迭代指南

- **加一个检查项**：改 `handoffService.ts`（error 还是 warn 先想清楚），`tests/handoff.test.ts` 补一个场景。
- **加一个 MCP 工具**：service 加方法 → `mcp/server.ts` 的 tools 列表和 switch 各加一处；CLI 等价命令在 `cli.ts` 加一个 command；看板需要的话 `web/server.ts` 加一个路由、`templates/web/js/api.js` 加封装。
- **改规范内容**：只改 `templates/spec/通用开发工作流规范.md`；存量项目用 `upgrade-spec --all` / `upgrade_spec(all=true)` 批量升级（自动版本递增 + 物化 + diff 摘要决策记录）；版本对比用 `diff_spec` / `diff-spec`。
- **模板占位符**：`{{archive_root}}`、`{{feature_key}}`、`{{feature_name}}`，在 `specService.render` 统一渲染。

## 路线图与功能建议

已完成：

- [x] 反向同步（`sync_files` / `twig sync`）与漂移哈希校验（check_handoff 漂移告警）
- [x] 多 Session 并发锁（acquire/release/force，状态可见）
- [x] 规范版本 diff（`diff_spec` / `twig diff-spec`）
- [x] Web 看板与桌面应用（状态总览/自检趋势图/档案文件编辑；Electron 壳 + Release 分发）
- [x] 新需求分支规则（`start_feature --base`：源分支确认 + `<源分支>-<key>` 临时分支 + 依赖排队）
- [x] 品牌更名 devguard → twig（命令/环境变量/配置文件/桌面端全链路更名 + 旧名兼容回退）
- [x] 规范升级助手（`upgrade_spec` / `twig upgrade-spec`：模板新版本递增入库 + 物化仓库 + 自动附 diff 摘要的决策记录，支持 `--all` 多项目批量、幂等「已是最新」）
- [x] 换机状态重建（`init` 扫描 `features/` 与开发索引回写 db 元数据，「init 即恢复全局队列」，db 为准幂等）
- [x] 质量命令闭环（`run_quality` / `twig run-quality` / `check --with-quality`：执行 `qualityCommands`，结果入库进自检报告与看板趋势）
- [x] 验收清单结构化回写（`update_checklist` / `twig update-checklist`：勾选/追加穿透写清单文件，check_handoff 对 M/L 级未勾项给 warn）
- [x] 看板操作入口（`POST /api/start-feature` / `POST /api/update-status` 复用 service 层 + 开工表单/行内流转下拉，开发者零命令线驱动开工与状态流转）
- [x] 锁心跳与僵尸锁提示（主处理锁持有超阈值默认 24h 给 warn：check/MCP `check_handoff`、`status`、看板 ⚠ 标注；`.twig.json` 的 `staleLockHours` 可覆盖；纯查询层不改表结构）

功能建议（按价值/成本排序，供逐条取舍）：

1. **CI 合并门禁**：workflow 里跑 `npx twig check --root .`，exit 1 阻断合并。把「Agent 自觉自检」变成「合并前硬约束」，成本仅一个 workflow 文件。
2. **git hook 自动反向同步**：post-commit 钩子调 `twig sync`，消除「人工改过档案忘记 sync → 误报漂移」的常见噪声。

## 开发

```bash
npm install
npm test          # vitest（含 tmp git 仓库集成测试）
npm run typecheck
npm run dev -- status        # tsx 直跑 CLI
npm run mcp                  # stdio MCP，供客户端连调
```

## License

MIT
