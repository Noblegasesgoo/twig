# devguard

本地开发约束框架服务：把一套「档案驱动、确认门禁、证据验收」的开发工作流，以 **MCP Server + CLI + 桌面应用**形态无缝接入任意本地开发 Agent（Kimi Code、Claude Code 等）。**所有数据存在开发者本地**（`~/.devguard/devguard.db`），档案文件留在各项目仓库内作为交接权威载体。

**它解决什么**：多 Agent / 多 Session 接力开发时，进度、决策、验证证据不再依赖聊天上下文或某个 Agent 的私有记忆——仓库文件是唯一共享记忆；新需求按确认的源分支自动拉临时分支，有依赖自动排队，提交描述永远由开发者本人写。

## 5 分钟上手

```bash
# 1. 部署（每台机器一次）
git clone <本仓库> ~/projects/devguard && cd devguard
npm install && npm run build

# 2. 接入任意项目（对项目的 Agent 说一句即可，也可手动执行 init）
#    在 Agent 会话中发送：
```

> **接入 devguard：请按 devguard 仓库 docs/AGENT-ONBOARDING.md 的操作规程执行（定位本机 devguard → init → 自检 → 暂存，commit 由我执行）。**

```bash
# 手动等价命令（在目标仓库根目录）：
node ~/projects/devguard/dist/cli.js init --root .
node ~/projects/devguard/dist/cli.js check --root .
```

接入后：每个 Agent 会话自动遵守工作流；`devguard web` 打开看板；桌面端见下节。完整工作约定（开工拉分支/依赖排队/交接自检）见 [docs/AGENT-ONBOARDING.md](docs/AGENT-ONBOARDING.md)——**该文件整段可作为系统提示词发给任意 Agent，它是跨机器通用的**。

> **两条部署路线都通**：clone+build（开发者，CLI 在 `~/projects/devguard`）；或只下载下方 Release 桌面端（非开发者/不想装 Node，CLI 内置于 `.app`，agent 定位序列自动命中）。两条路线下「对 agent 说接入」的体验完全一致。

## 界面

**功能看板**（`devguard web`，默认 <http://127.0.0.1:8577>）：全部项目一屏总览——功能状态徽章（阻塞/排队/开发中/验证中/已完成）、临时分支与主处理锁、依赖阻塞、未勾验收项、交接自检趋势图（绿=通过/红=失败）、一键运行自检与反向同步、按项目过滤、亮/暗双主题切换（localStorage 持久化，`?theme=light|dark` 可深链指定）、30 秒自动刷新。

![功能看板（暗色）](docs/images/dashboard-board.png)

![功能看板（亮色）](docs/images/dashboard-light.png)

**档案文件**（看板页签，支持 `#files` 深链）：项目下拉切换，文件夹树形浏览（可折叠）所有项目的过程文件（规范/开发索引/六件套），点击即载入等宽编辑器，保存即原子写入 + 自动暂存 + 刷新同步基线（不产生漂移告警）。

![档案文件](docs/images/dashboard-files.png)

## 桌面应用

devguard 同时是一个桌面应用（Electron 壳，复用同一套 web 看板）。

**直接下载（macOS，GitHub Release）**：

| 架构 | 下载 |
| --- | --- |
| Apple Silicon（M 系列） | [devguard-0.9.2-arm64-mac.zip](https://github.com/Noblegasesgoo/devguard/releases/latest/download/devguard-0.9.2-arm64-mac.zip) |
| Intel | [devguard-0.9.2-x64-mac.zip](https://github.com/Noblegasesgoo/devguard/releases/latest/download/devguard-0.9.2-x64-mac.zip) |

下载解压后把 `devguard.app` 拖进「应用程序」。首次打开如被 Gatekeeper 拦截（未签名应用）：右键 app → 打开 → 打开，或执行 `xattr -dr com.apple.quarantine /Applications/devguard.app`。

**源码运行**：

```bash
npm run desktop        # 直接以桌面窗口打开（自动启动/复用本地服务）
npm run dist:mac       # 打包出未签名的 devguard.app（release/）
```

特点：主进程只做生命周期管理（启动 devguard 服务、开窗口、退出时回收子进程），业务全在服务内；用 `ELECTRON_RUN_AS_NODE` 让 electron 二进制充当 node 跑 CLI，**不依赖系统安装 Node**；单实例锁（重复打开聚焦已有窗口）；8577 已有服务在跑时自动复用。electron/electron-builder 均为可选依赖，安装失败不影响 CLI/MCP 核心功能。

## 设计原则

1. **无缝接入**：接入一个项目 = 在该仓库执行一次 `devguard init`（写 `.devguard.json` + 补 `AGENTS.md` 入口），Agent 侧零配置改造。
2. **仓库文件是权威**：六件套档案（功能契约/当前进度/需求与方案/决策记录/会话记录/验收清单）继续随 Git 走，可评审、可离线；devguard 库做版本化、索引与校验，写入一律穿透到文件（追加写，不改历史）。
3. **新需求分支规则 + 全局广播 + 依赖排队**：新需求经 `start_feature` 从开发者确认的源分支（`base`，开工前必须先确认）拉临时分支 `<源分支>-<key>`（层级命名；不用 `/` 分隔是因 git 禁止 `X` 与 `X/...` 共存）并加主处理锁；所有 Agent 启动时读集中队列（list_features）即完成广播；`depends_on` 让有先后顺序的任务自动排队，等开发者合并依赖后再拉新分支开工。
4. **提交权归开发者**：devguard 与 Agent 只维护暂存区（`git add`），永不 commit/push/合并——提交描述由开发者本人写。
5. **可维护、快迭代**：严格分层 `mcp(协议) → services(业务) → storage(SQL) → domain(纯类型)`，SQL 全部集中在 `src/storage/repositories.ts`，模板集中在 `templates/`；新增能力 = 加一个 service 方法 + 注册一个 MCP 工具。
6. **降级可用**：服务不可用时 Agent 直接读仓库档案文件，恢复后补登记——devguard 是增强，不是硬依赖。

## 快速开始

**部署一次（每台机器）**：

```bash
git clone https://github.com/Noblegasesgoo/devguard.git && cd devguard
npm install && npm run build
```

**接入任意项目（对 Agent 说一句即可）**：在目标项目的 Agent 会话中说「**接入 devguard**」，Agent 按 [docs/AGENT-ONBOARDING.md](docs/AGENT-ONBOARDING.md) 的规程自主完成（自动定位本机 devguard → `init` → 自检 → 暂存，commit 留给开发者），全程不依赖 MCP 客户端配置——所有能力都有等价 CLI 命令。该文件整段也可作为系统提示词/AGENTS.md 内容使用。

**手动接入**（或开发期用 tsx 直跑）：

```bash
node /path/to/devguard/dist/cli.js init --root ~/projects/your-repo
# 也可加 --name your-repo --archive-root doc/development --no-agents-md
# init 幂等：登记项目 → 写 .devguard.json（随仓库走）→ 生成 doc/development/ → 补 AGENTS.md 入口
# 之后 export DEVGUARD_BIN=/path/to/devguard/dist/cli.js 可让 Agent 按环境变量直接定位

# 查看状态 / 交接自检 / 反向同步 / 规范 diff
node /path/to/devguard/dist/cli.js status
node /path/to/devguard/dist/cli.js check --root ~/projects/your-repo   # exit 1 = 有 error（CI 门禁同此命令）
node /path/to/devguard/dist/cli.js sync --root ~/projects/your-repo    # 人工改过档案后重建基线
node /path/to/devguard/dist/cli.js diff-spec --root ~/projects/your-repo [--from 1.0.0 --to 1.1.0]

# Web 可视化看板（默认 http://127.0.0.1:8577，亮暗双主题，30 秒自动刷新）
node /path/to/devguard/dist/cli.js web [--port 8577]
```

看板功能一览：

| 功能 | 说明 |
| --- | --- |
| 功能状态表 | 按状态优先级排序（阻塞 > 排队中 > 开发中 > 验证中 > …），排队/阻塞行高亮 |
| 分支与锁 | 每个功能的临时分支名、主处理锁持有者、依赖阻塞（等 xxx） |
| 自检趋势图 | 每次自检的历史柱状图（绿/红、悬停看详情、显示通过率），点「运行交接自检」自动追加 |
| 档案文件 | 全部项目过程文件浏览 + 编辑（保存自动暂存并刷新同步基线，不产生漂移） |
| 项目过滤 | 顶部筛选框按项目名片段即时过滤 |
| 亮/暗主题 | 顶栏一键切换，localStorage 持久化，`?theme=light\|dark` 深链指定 |
| 深链 | `http://…/#files` 直接打开档案文件页签 |

### MCP 客户端注册

Kimi Code（`~/.kimi-code/config.toml` 或项目配置）：

```toml
[[mcp_servers]]
name = "devguard"
command = "node"
args = ["/path/to/devguard/dist/index.js"]
```

Claude Code：`.mcp.json`

```json
{
  "mcpServers": {
    "devguard": {
      "command": "node",
      "args": ["/path/to/devguard/dist/index.js"]
    }
  }
}
```

### Agent 可用工具（12 个）

| 工具 | 说明 | 规范对应 |
| --- | --- | --- |
| `get_spec` | 获取当前项目生效规范全文（含版本） | 启动检查必读 |
| `start_feature` | **开工登记（新需求分支规则）**：新需求从源分支（`base`，开工前必须先与开发者确认，默认当前分支）拉临时分支 `<源分支>-<key>` + 主处理锁；`depends_on` 声明依赖，依赖未「已完成」自动排队不拉分支 | §14 |
| `list_features` / `get_feature_state` | 功能清单 / 单功能完整状态（含**分支、任务类型、依赖与排队状态**、锁持有者）——这就是全局广播，所有 Agent 启动必读 | 启动检查、广播 |
| `append_session` | 追加会话记录（穿透写仓库文件 + 登记本地库） | 交接 |
| `record_decision` | 追加决策记录（选项/理由/影响） | 决策记录 |
| `check_handoff` | 交接自检：规范存在、六件套完整、索引↔目录一致、档案显式暂存、漂移检测 | §12 自检 |
| `update_feature_status` | 更新功能状态与主处理 Session（开发者合并后由 Agent 置「已完成」） | 状态机 |
| `sync_files` | 反向同步：人工直接改过档案文件后重建哈希基线 | 防双事实源漂移 |
| `acquire_lock` / `release_lock` | 功能主处理锁：同一功能同一时刻仅一个 Session，支持 force 兜底 | 多 Session 并发 §11 |
| `diff_spec` | 规范任意两版本的行级 diff | 规范升级评估 |

> **提交权归开发者**：devguard 与 Agent 全程只执行 `git add`（暂存），**绝不执行 `git commit` / `push` / 合并**——提交描述由开发者本人编写，这是设计约束而非临时约定。

## 数据存放在哪

| 数据 | 位置 |
| --- | --- |
| devguard 本地库（项目登记、会话/决策索引、规范版本、自检历史） | `~/.devguard/devguard.db`（SQLite 单文件，WAL） |
| 项目配置（路径映射、质量命令） | 各仓库 `.devguard.json`（随仓库走） |
| 规范与档案权威载体 | 各仓库 `{{archive_root}}/` 下 Markdown 文件 |

备份 = 拷贝 `~/.devguard/` 一个目录；换机 = 整体拷贝 + 各仓库 `.devguard.json` 已在仓库里。

## 目录结构

```text
src/
├── index.ts / cli.ts        # MCP 入口 / CLI（commander）
├── domain/types.ts          # 纯类型 + 六件套清单常量
├── storage/
│   ├── db.ts                # better-sqlite3 打开 + 迁移（user_version 递增）
│   └── repositories.ts      # 全部 SQL（projects/features/sessions/decisions/specs/handoff_runs）
├── services/
│   ├── projectResolver.ts   # cwd/参数 → 项目（最长根路径前缀匹配）
│   ├── specService.ts       # 规范模板播种/版本化/占位符渲染
│   ├── archiveService.ts    # 六件套初始化、追加写穿透、索引行维护、git add 尽力而为
│   ├── featureService.ts    # 功能状态聚合 + 写入穿透编排 + Session 锁
│   ├── syncService.ts       # 反向同步基线（sha1）与漂移检测
│   └── handoffService.ts    # 交接自检（error 硬检查 / warn 启发式 / drift 漂移）
├── mcp/server.ts            # MCP 协议层（低层 Server API，7 个工具注册）
templates/
├── spec/通用开发工作流规范.md   # 通用化规范模板（{{archive_root}} 占位符）
├── archive/*.md             # 六件套模板
└── web/                     # 看板前端（零构建原生 ES Modules，无外部依赖）
    ├── index.html           # 纯标记 + SVG 图标库
    ├── css/main.css         # 双主题设计令牌（:root 亮色 / [data-theme="dark"]）
    └── js/
        ├── main.js          # 入口：路由/页签/事件绑定/自动刷新
        ├── api.js           # 全部 fetch 封装
        ├── ui.js            # 共享工具（esc/cssId/icon/状态渲染）
        ├── board.js         # 功能看板视图（表格/自检/趋势图）
        ├── files.js         # 档案文件视图（项目切换/文件夹树/编辑器）
        └── theme.js         # 亮/暗主题切换与持久化
tests/                       # vitest：repositories + handoff/穿透 + sync/lock/diff + branch + web API
```

## 迭代指南

- **加一个检查项**：改 `handoffService.ts`（error 还是 warn 先想清楚），`tests/handoff.test.ts` 补一个场景。
- **加一个 MCP 工具**：service 加方法 → `mcp/server.ts` 的 tools 列表和 switch 各加一处，无其他改动点。
- **改规范内容**：只改 `templates/spec/通用开发工作流规范.md`；存量项目的规范版本在库中保留历史，可用 `spec_versions` 表做版本对比（后续工具）。
- **模板占位符**：`{{archive_root}}`、`{{feature_key}}`、`{{feature_name}}`，在 `specService.render` 统一渲染。

## 路线图

- [x] 反向同步（`sync_files` / `devguard sync`）与漂移哈希校验（check_handoff 漂移告警）
- [x] 多 Session 并发锁（acquire/release/force，状态可见）
- [x] 规范版本 diff（`diff_spec` / `devguard diff-spec`）
- [x] Web 看板（`devguard web`：项目/功能状态一屏、运行自检、反向同步；127.0.0.1 仅本机、零前端依赖、30 秒自动刷新）
- [ ] CI 接入：workflow 里跑 `npx devguard check --root .`，exit 1 阻断合并，即合并门禁
- [ ] git hook 自动反向同步（post-commit 钩子调 `devguard sync`）

## 开发

```bash
npm install
npm test          # vitest（含 tmp git 仓库集成测试）
npm run typecheck
npm run dev -- status
npm run mcp       # stdio MCP，供客户端连调
```

## License

MIT
