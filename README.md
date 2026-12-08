# devguard

本地开发约束框架服务：把一套「档案驱动、确认门禁、证据验收」的开发工作流，以 **MCP Server** 形态无缝接入任意本地开发 Agent（Kimi Code、Claude Code 等）。**所有数据存在开发者本地**（`~/.devguard/devguard.db`，可用 `DEVGUARD_HOME` 迁移），档案文件仍留在各项目仓库内作为交接权威载体。

## 设计原则

1. **无缝接入**：接入一个项目 = 在该仓库执行一次 `devguard init`（写 `.devguard.json` + 补 `AGENTS.md` 入口），Agent 侧零配置改造。
2. **仓库文件是权威**：六件套档案（功能契约/当前进度/需求与方案/决策记录/会话记录/验收清单）继续随 Git 走，可评审、可离线；devguard 库做版本化、索引与校验，写入一律穿透到文件（追加写，不改历史）。
3. **可维护、快迭代**：严格分层 `mcp(协议) → services(业务) → storage(SQL) → domain(纯类型)`，SQL 全部集中在 `src/storage/repositories.ts`，模板集中在 `templates/`；新增能力 = 加一个 service 方法 + 注册一个 MCP 工具。
4. **降级可用**：服务不可用时 Agent 直接读仓库档案文件，恢复后补登记——devguard 是增强，不是硬依赖。

## 快速开始

```bash
npm install
npm run build        # 产出 dist/（或开发期直接用 npx tsx src/cli.ts）

# 1. 在你的项目仓库里初始化（无缝接入的唯一动作）
node /path/to/devguard/dist/cli.js init --root ~/projects/your-repo
# 也可加 --name your-repo --archive-root doc/development --no-agents-md

# 2. 查看状态 / 交接自检
node /path/to/devguard/dist/cli.js status
node /path/to/devguard/dist/cli.js check --root ~/projects/your-repo   # exit 1 = 有 error
```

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

### Agent 可用工具（7 个）

| 工具 | 说明 | 规范对应 |
| --- | --- | --- |
| `get_spec` | 获取当前项目生效规范全文（含版本） | 启动检查必读 |
| `list_features` / `get_feature_state` | 功能清单 / 单功能完整状态（六件套存在性、未勾验收项、最近会话） | 启动检查、接续 |
| `append_session` | 追加会话记录（穿透写仓库文件 + 登记本地库） | 交接 |
| `record_decision` | 追加决策记录（选项/理由/影响） | 决策记录 |
| `check_handoff` | 交接自检：规范存在、六件套完整、索引↔目录一致、档案显式暂存 | §12 自检 |
| `update_feature_status` | 更新功能状态与主处理 Session | 状态机 |

## 数据存放在哪

| 数据 | 位置 |
| --- | --- |
| devguard 本地库（项目登记、会话/决策索引、规范版本、自检历史） | `~/.devguard/devguard.db`（SQLite 单文件，WAL） |
| 项目配置（路径映射、质量命令） | 各仓库 `.devguard.json`（随仓库走） |
| 规范与档案权威载体 | 各仓库 `{{archiveRoot}}/` 下 Markdown 文件 |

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
│   ├── featureService.ts    # 功能状态聚合 + 写入穿透编排
│   └── handoffService.ts    # 交接自检（error 硬检查 / warn 启发式）
├── mcp/server.ts            # MCP 协议层（低层 Server API，7 个工具注册）
templates/
├── spec/通用开发工作流规范.md   # 通用化规范模板（{{archive_root}} 占位符）
└── archive/*.md             # 六件套模板
tests/                       # vitest：repositories + handoff/穿透（tmp git 仓库实测）
```

## 迭代指南

- **加一个检查项**：改 `handoffService.ts`（error 还是 warn 先想清楚），`tests/handoff.test.ts` 补一个场景。
- **加一个 MCP 工具**：service 加方法 → `mcp/server.ts` 的 tools 列表和 switch 各加一处，无其他改动点。
- **改规范内容**：只改 `templates/spec/通用开发工作流规范.md`；存量项目的规范版本在库中保留历史，可用 `spec_versions` 表做版本对比（后续工具）。
- **模板占位符**：`{{archive_root}}`、`{{feature_key}}`、`{{feature_name}}`，在 `specService.render` 统一渲染。

## 路线图（未实现，架构已预留）

- git hook 反向同步（人工改档案文件 → 回写 devguard 库）与漂移哈希校验
- 多 Session 并发锁（服务层天然单写者）
- Web 看板 / `spec` 版本 diff 工具
- CI 接入（`devguard check` 作为合并门禁）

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
