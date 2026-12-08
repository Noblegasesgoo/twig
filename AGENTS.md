# AGENTS.md

## 本仓库的开发约定

本仓库（devguard 自身）是一个 TypeScript MCP 服务，遵守以下约定（对应 README「设计原则」）：

1. **分层纪律**：`mcp/` 只做协议；业务逻辑在 `services/`；SQL 只允许出现在 `storage/repositories.ts`；跨层只传 `domain/types.ts` 里的纯类型。
2. **写入穿透原则**：任何写操作必须同时落 SQLite 与仓库文件（追加写，不改历史）；新增写能力时在 `tests/` 补"文件 + 库双断言"测试。
3. **模板先行**：规范与六件套的措辞改动先改 `templates/`，不要直接改生成产物。
4. **质量命令**：`npm run typecheck`、`npm test`；提交前两者必须通过。
5. **不引入外部服务依赖**：存储只用 SQLite 单文件；新增 npm 依赖需在 PR 说明理由。

## 开发工作流（devguard 自举）

本仓库的开发约束由本地 devguard 服务托管（若已安装并 `devguard init`）。
开始任何修改前：通过 MCP 调用 `get_spec`、`get_feature_state` 读取规范与功能状态；
交接前：调用 `check_handoff` 自检。服务不可用时降级：直接阅读本文件与 README 的约定执行。
