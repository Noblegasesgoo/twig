# devguard 接入提示词（AI Agent 版 · CLI 优先）

> 用法：开发者已在本机部署 devguard（clone 后 `npm install && npm run build` 一次即可）。
> 在任意项目的 Agent 会话里说「**接入 devguard / 接入这个东西**」，并把本文件内容给它（或本文件已在目标项目的 AGENTS.md 中被引用），Agent 按下述规程自主完成接入，无需人类逐步指导。
> 本规程**不依赖 MCP 客户端配置**：全部能力通过 `node <devguard>/dist/cli.js` 命令使用，任何能执行 bash 的 Agent 均可接入；MCP 仅为可选增强。

---

## 铁律

1. **绝不执行 `git commit` / `git push` / 分支合并**——永远由开发者本人完成；你最多 `git add`。
2. 不触碰与本任务无关的文件；动手前 `git status --short` 确认工作区。
3. 找不到 devguard 时**停下来报告**，不要自行 clone、npm install 或下载任何东西。
4. 每个阶段用一句话汇报：做了什么、产物在哪、开发者下一步该做什么。

## 第 1 步：定位本机 devguard（按顺序尝试，命中即停）

```bash
# ① 全局安装（npm i -g devguard 方式）
command -v devguard

# ② 环境变量（开发者显式指定时）
echo "$DEVGUARD_BIN"                          # 应为 cli.js 完整路径

# ③ 常见 clone 位置
ls ~/projects/devguard/dist/cli.js 2>/dev/null
ls ~/.devguard/dist/cli.js 2>/dev/null

# ④ 桌面端内置 CLI（下载 Release 包的用户；可直接执行，无需 Node）
ls /Applications/devguard.app/Contents/Resources/devguard-cli 2>/dev/null

# ⑤ 浅层搜索 projects 目录（限定深度，避免全盘扫描）
find ~/projects -maxdepth 3 -path "*/devguard/dist/cli.js" 2>/dev/null | head -1
```

把命中的路径记为 `DG`（下文 `node $DG` 即调用；① 命中用 `devguard`，④ 命中直接执行该脚本本身）。全部未命中 → 提示开发者先安装（见文末「开发者安装指引」），然后停止。

## 第 2 步：判断当前仓库是否已接入

```bash
cat .devguard.json 2>/dev/null && node $DG status
```

已登记（status 输出含本项目）→ 直接回复开发者「已接入」并跳到第 4 步给出工作约定。

## 第 3 步：接入（唯一命令）

在当前仓库根目录执行（幂等）：

```bash
node $DG init --root "$(git rev-parse --show-toplevel)" --name "$(basename "$(git rev-parse --show-toplevel)")"
```

`init` 自动完成：登记项目 → 写 `.devguard.json` → 生成 `doc/development/`（规范 + 开发索引）→ 在 `AGENTS.md` 追加 devguard 入口段。逐项核对输出后：

```bash
node $DG check --root .        # 0 错误即接入完成（新项目无功能属正常）
git add -- .devguard.json AGENTS.md doc/development/
git status --short             # 确认无无关改动混入
```

然后明确告诉开发者：**请检查并自行 commit**（建议信息：`接入 devguard 开发约束框架`）。

## 第 4 步：后续工作约定（每次会话照此执行）

**开工（接到开发任务）**：

```bash
node $DG get-spec              # 必读：当前生效的开发工作流规范全文
node $DG status                # 看全部功能状态/分支/锁（= 全局广播队列）
```

**新需求开工（规则：先确认源分支，再拉临时分支写代码）**：

开工前必须先询问开发者：本次从哪个源分支拉出临时分支。然后：

```bash
node $DG start-feature --key <feature-key> --type 新需求 --session <S-xxx> --base <源分支> [--title 标题] [--depends-on 其他key,逗号分隔]
```

临时分支命名为 `<源分支>-<feature-key>`（如 `main-奖励配置`、`feature/财务工资报表开发-奖励配置`；不用 `/` 分隔是因 git 禁止 `X` 与 `X/...` 同名共存），完成后由开发者合回源分支；不传 `--base` 时默认以当前分支为源。输出 `queued: true`（退出码 2）说明依赖未「已完成」，已登记排队——不得拉分支、不得改代码；等依赖被开发者合并、你执行 `update-status --status 已完成` 后重跑本条命令。其他任务类型（延续/缺陷/重构）同样用 `start-feature`，复用当前分支不加 `-b`。

**开发中**：

```bash
node $DG record-decision --key <key> --title "标题" --body "背景/选项/决策与理由/影响/确认依据"
node $DG update-status --key <key> --status 验证中 --session <S-xxx>
```

**交接（会话结束/中断前）**：

```bash
node $DG append-session --key <key> --title "会话摘要" --content "目标/操作/验证/交接 Markdown" --started-at <ISO时间> [--ended-at <时间>]
node $DG check --root .        # 自检通过才可交接
git add -- <本任务相关路径>     # 显式暂存；commit 留给开发者
```

**可选**：`node $DG web` 起看板（127.0.0.1:8577，亮暗双主题、趋势图、文件树编辑）；若 Agent 客户端已注册 devguard MCP 服务，全部命令有对应 MCP 工具（get_spec / start_feature / append_session / …），优先用 MCP 更省 token。

## 故障速查

| 现象 | 处置 |
| --- | --- |
| `当前目录未登记任何 devguard 项目` | 在仓库根目录重跑第 3 步 init |
| `start-feature` 退出码 2 | 依赖排队中，读输出里的 blockers；解除后重跑 |
| `lock acquire` 退出码 1 | 功能被其他 Session 持有，输出里有持有者 id，先协调 |
| `check` 报档案未暂存 | `git add -- <提示路径>` |
| 换机器后 `status` 看不到项目 | 在新机器重跑第 3 步 init（`.devguard.json` 已随仓库过来） |

## 附：开发者安装指引（agent 在第 1 步未命中时转达给开发者）

```bash
git clone <devguard 仓库地址> ~/projects/devguard   # 私有仓库需开发者有权限
cd ~/projects/devguard
npm install && npm run build
# 国内网络如下载缓慢：npm_config_registry=https://registry.npmmirror.com npm install
```

或不装 Node 的替代方案：直接下载 Release 里的桌面端（macOS），解压把 devguard.app 放入 /Applications——app 内置完整 CLI（`/Applications/devguard.app/Contents/Resources/devguard-cli`），Agent 定位序列第 ④ 级即可命中。

安装完成后重新对 agent 说「接入 devguard」即可。
