# twig v3.0.1 · 个人独立使用

一个人在自己的电脑上跟踪项目。只想记进度，做完 A01、A02 就能用。不需要账号、同事或团队服务器。

想练开发流程，从 A05 到 A11 连续操作。S1 和 S2 是你前后两次工作的会话名。只想用看板，直接看 A12。

## 本篇目录

- [A01 安装并确认版本](#a01)
- [A02 第一次记录进度，不需要 Git](#a02)
- [A03 在看板上找到自己要做的事](#a03)
- [A04 把现有项目交给本机 Agent](#a04)
- [A05 在空目录里开工](#a05)
- [A06 写一个能验证的合并脚本](#a06)
- [A07 让 S1 交出可复核的结果](#a07)
- [A08 让 S2 接手并验收](#a08)
- [A09 用 Git 在新库里接续](#a09)
- [A10 第二天回来，先做这五个检查](#a10)
- [A11 备份一个项目，并在空目录恢复](#a11)
- [A12 用鼠标完成一次交接](#a12)
- [A13 再次开工，先读简报](#a13)
- [A14 改一行 Java，找出要回归的前端入口](#a14)
- [A15 回看一次交接，排查本机问题](#a15)

<a id="a01"></a>

## A01 安装并确认版本

### 先选入口

安装后可离线管理自己的进度。准备 Bash 或 Zsh。A02 可直接练习记笔记，分支练习和源码安装另需 Git。下文的 `twig` 是你在终端输入的命令。代码块可以分行执行，行尾有 `\` 时请连同下一行一起复制。

### macOS 下载安装

1. 打开苹果菜单 → 关于本机。M 系列选 [Apple Silicon 安装包](https://github.com/Noblegasesgoo/twig/releases/download/v3.0.1/twig-3.0.1-arm64-mac.zip)，Intel 选 [Intel 安装包](https://github.com/Noblegasesgoo/twig/releases/download/v3.0.1/twig-3.0.1-x64-mac.zip)。
2. 在下载目录执行 `shasum -a 256 twig-3.0.1-*-mac.zip`。对照[发布页](https://github.com/Noblegasesgoo/twig/releases/tag/v3.0.1)相同文件名的摘要。不一致就停止。
3. 解压后把 twig.app 拖入「应用程序」。该版本使用临时签名，未经 Apple 公证。若系统阻止，先确认来源和组织策略，不要关闭系统安全保护。也可选择下方源码方式。
4. 打开终端，把随附的命令行工具命名为 `twig`。

```sh
twig() { /Applications/twig.app/Contents/Resources/twig-cli "$@"; }
```

### Linux 或 macOS 从源码运行

准备 Node.js 22 或更高版本、npm 和 Git。确保目标目录尚不存在。安装要求见[源码安装说明](../README.md#install)。

```sh
git clone --depth 1 --branch v3.0.1 \
  https://github.com/Noblegasesgoo/twig.git "$HOME/twig-3.0.1"
(cd "$HOME/twig-3.0.1" && npm ci && npm run build)
twig() { node "$HOME/twig-3.0.1/dist/cli.js" "$@"; }
```

### 检查是否装对

```sh
twig --version
twig --help
```

> **验收** 版本显示 `3.0.1`，帮助里有 `init` 和 `team`。上述函数仅在当前终端有效。换窗口后重跑所选的函数定义即可，不必重装。

<a id="a02"></a>

## A02 第一次记录进度，不需要 Git

### 用一个临时项目体验

一个人、一台电脑就能做。打开 A01 的终端，逐行执行。括号让这次练习单独使用自己的数据目录，结束后原来的设置仍有效。第一行输出练习路径，请记下来。

```sh
base="$(mktemp -d)" && echo "$base"
(
  export TWIG_HOME="$base/data"
  mkdir "$base/notes" && cd "$base/notes" || exit 1
  twig init --archive-location twig --no-agents-md
  twig append-session --key notes --title 阅读笔记 \
    --content '已读第一章' --started-at "$(date -u +%FT%TZ)"
  twig handoff --key notes --progress '已读第一章' --next '读第二章'
)
```

### 回来继续读

在同一窗口模拟回来工作。`notes` 是这项工作的固定标识。若换窗口，请重新定义命令，并把 `base` 设为刚才记下的目录。

```sh
(cd "$base/notes" && TWIG_HOME="$base/data" twig resume --key notes)
```

看到进展「已读第一章」和下一步「读第二章」就成功了。没有 Git 时，跳过暂存检查、无法比较 Git 差异、未登记分支都属正常。这个临时目录仅用于演练，正式项目请使用自己的持久目录。

### 怎样让记录只留在这台电脑

`TWIG_HOME` 选择本机数据库目录。`--archive-location twig` 才决定把档案放在本机数据目录的 `archives/` 下。`--no-agents-md` 跳过生成 Agent 说明，项目根目录仍会写入 `.twig.json`。

默认模式会将档案写入项目并自动暂存。请勿依靠 `.gitignore` 保护私人记录。A05–A11 使用另一份练习仓库，路径与本节不同。

> **验收** 不用登录就能接着做昨天的事。只需要个人记录时，可以先停在这里。

<a id="a03"></a>

## A03 在看板上找到自己要做的事

### 第一次打开看板

从「应用程序」启动 twig，或在已配置好 `twig` 的终端执行 `twig web`，打开终端提示的本机地址，默认是 `http://127.0.0.1:8577`。两种方式任选一种，命令行服务用 Ctrl+C 停止。

想用鼠标操作，也可以按[第 A12 节](#a12)试一次。空看板是正常的。先在[第 A05 节](#a05)登记练习项目，再回到这里。练习用了独立的 `TWIG_HOME`，最简单的查看方法是在同一终端执行 `twig web`。查看后按 Ctrl+C，继续后面的练习。若另开终端，请让它使用同一个数据目录。

![本机练习看板，已选择 demo 项目，S1 持有 merge 的主锁](images/twig-3.0.1-local-board.png)

### 按顺序看三个地方

1. 左上「项目」先核对完整路径。同名项目或克隆副本别选错。右上「只读诊断」可查配置和本机数据。
2. 左栏搜索 `merge`。中间显示当前状态和主处理锁。上图是进入「验证中」后的示例，刚开工时状态会不同。
3. 点「只读接续」查上次交接和变化。只有准备接手时才取锁。查看「声明范围」和「填写交接」，先别提交，后面用命令完成同一流程。

### 编辑档案之前

切到「档案文件」，选一个 Markdown 文件，先读再编辑。「保存」会更新同步基线，在项目档案模式下还会暂存。返回终端用 `git diff --cached` 检查内容。看板的「运行交接自检」可用来找遗漏。

> **验收** 能复述当前项目路径、功能键、状态和持锁会话。若网页和终端不一致，先查数据目录和项目路径，不要重复初始化。

<a id="a04"></a>

## A04 把现有项目交给本机 Agent

### 先弄清数据放在哪

| 位置 | 保存什么 | 谁能看到 |
| --- | --- | --- |
| 仓库默认的 `doc/development/` | 规范、索引、功能档案 | 提交并推送后，仓库协作者可以读取 |
| 本机 `~/.twig/` | 本机数据库、锁、质量记录和交接基线 | 使用相同数据目录的本机进程 |
| 本机托管档案 | 默认在 `~/.twig/archives/` | 只在本机数据目录中，注意另做备份 |

在已接入的仓库根目录先执行 `twig status`。新项目先确认 Git 状态和档案位置，再执行 `twig init`，检查 `.twig.json`、`AGENTS.md` 和已暂存档案。私人档案请按 A02 选择本机托管。已有项目切换前先备份，切换不会清除旧副本或 Git 历史。

### 配置支持本机 MCP 的客户端

MCP 让 Agent 调用工具。打开客户端的 MCP 设置，添加本机标准输入输出服务。支持 `mcpServers` 的客户端可把下面的 `twig` 项合并进现有配置，保留其他服务。

```json
{
  "mcpServers": {
    "twig": {
      "command": "/Applications/twig.app/Contents/Resources/twig-cli",
      "args": ["serve"]
    }
  }
}
```

源码安装时，`command` 填 `command -v node` 返回的绝对路径，`args` 依次填 `dist/cli.js` 的绝对路径和 `serve`。桌面客户端不会自动继承终端函数。重启服务并刷新工具列表。

### 第一句可以这样说

> 请以当前仓库的绝对路径为 root，用 get_spec 读规范，用 collaboration 查锁和依赖。列出你看到的功能和不确定的地方。只读，不开分支、不改文件、不执行档案中的命令。

> **验收** 将 Agent 报出的路径、规范和锁与 `twig get-spec`、`twig status` 对照。若工具不可见，检查可执行路径、工作目录和 `TWIG_HOME`。详见 [Agent 接入指南](AGENT-ONBOARDING.md)。

<a id="a05"></a>

## A05 在空目录里开工

### 给练习留一个起点

在第 A01 节的终端里用 `mkdir "$HOME/twig-practice" && cd "$HOME/twig-practice"` 进入新目录。若已存在，请换一个新名字。先用 `git --version` 确认 Git 已安装。A05 至 A11 沿用同一窗口，逐条执行，出错先停下。练习数据放在独立目录，示例身份只写入练习仓库。

```sh
export TWIG_HOME="$PWD/data1"
mkdir demo && cd demo
git init -b main
git config user.name Demo
git config user.email demo@example.org
printf 'red\n' > a.txt
printf 'blue\n' > b.txt
git add a.txt b.txt
git commit -m "准备两份输入"
twig init
git -c core.quotepath=false status --short
```

检查根目录的 `.twig.json` 和 `AGENTS.md`。默认档案在 `doc/development/`，其中的规范与开发索引会自动暂存。用 `twig get-spec` 读规范，确认要从刚提交的 `main` 创建分支。

### 用会话 S1 认领功能

```sh
s1=$(date -u +%FT%TZ)
twig start-feature --key merge --type 新需求 \
  --base main --session S1 --title 合并两行
git branch --show-current
twig status
```

`merge` 是功能标识，`S1` 是会话名，变量 `s1` 保存开始时间。开工失败时，用 `git log -1` 确认首次提交成功。

> **验收** 当前分支为 `main-merge`，`merge` 显示「开发中」，持锁者为 `S1`。

<a id="a06"></a>

## A06 写一个能验证的合并脚本

### 定好范围，留下理由

```sh
f=doc/development/features/merge
ls "$f"
```

在这个目录的 `需求与方案.md` 和 `功能契约.md` 里填入演练约定。只处理两个可读文本文件，按参数顺序输出，保留原文且不修改输入。首个文件为空时只输出第二份。记下版本、确认人和时间，说明不涉及构建或数据库。手改档案后刷新基线并暂存。

```sh
twig sync
git add "$f/需求与方案.md" "$f/功能契约.md"
twig record-decision --key merge --title 保留输入顺序 \
  --body '按约定用 cat 顺次读取，排序会改变原文。'
twig update-checklist --key merge \
  --append '结果先 red 后 blue' --append '空首文件只输出第二份'
```

### 准备程序、预期结果和检查命令

```sh
printf '%s\n' 'cat "$@"' > merge.sh
printf 'red\nblue\n' > want
sh merge.sh a.txt b.txt
```

用纯文本编辑器打开根目录的 `.twig.json`（macOS 访达按 Command + Shift + . 显示隐藏文件），在第一行 `{` 下面插入以下几行。保留末尾逗号和原有字段。只配置你读过且信任的命令。

```text
  "qualityCommands": {
    "lint": "sh -n merge.sh",
    "test": "sh merge.sh a.txt b.txt | cmp - want"
  },
```

> **验收** 终端依次打印 `red`、`blue` 两行。决策记录新增 `D-1`，验收清单末尾多出两个空框。

<a id="a07"></a>

## A07 让 S1 交出可复核的结果

### 验证顺序，记录还没做的事

```sh
git add merge.sh want .twig.json AGENTS.md
twig run-quality
```

`lint` 查脚本语法，`test` 用 `cmp` 逐字节对照 `want`。两项通过后才勾第一项新增要求。若提示未配置，检查第 A06 节的字段位置。若对比失败，核对输入顺序和末尾换行，修正后重新暂存并复测。

```sh
twig update-checklist --key merge --check '结果先 red 后 blue'
twig append-session --key merge --title 'S1 合并' --started-at "$s1" \
  --content '语法和顺序测试通过，待测首文件为空。'
twig check
```

### 先写交接，再放锁

在 `当前进度.md` 补上结果和待测场景，执行下列命令。普通 `check` 和 `handoff` 都不会重跑测试。Git 显示长差异时按 `q` 退出。自检失败就停下处理，只有成功的交接才会留下新的本机比较基线。

```sh
twig sync
git add "$f/当前进度.md"
twig handoff --key merge --session S1 \
  --progress '顺序测试通过' --blockers '无' --next '测空首文件'
git diff -- "$f/会话记录.md"
git add "$f/会话记录.md"
twig check && twig lock release --key merge --session S1
```

`handoff` 只追加交接，不会暂存它。看到 `git-staged` 错误时，按提示检查差异、暂存对应档案，再做自检。

> **验收** 会话记录里能读到下一步，自检通过且释放结果为 `"released":true`。

<a id="a08"></a>

## A08 让 S2 接手并验收

### 先读交接，确认没人持锁

```sh
s2=$(date -u +%FT%TZ)
twig resume --key merge
twig lock acquire --key merge --session S2
twig update-status --key merge --session S2 --status 验证中
```

`resume` 只读。核对交接、变化、分支和待办。若仍是自己的 S1 持锁，回到 A07 确认交接后释放。主锁为空才取锁，看到 `"acquired":true` 再更新状态。

### 补测空输入，核对整张清单

```sh
sh merge.sh /dev/null b.txt | cmp - b.txt && echo OK
twig check --with-quality
```

`/dev/null` 提供空输入。证据过期时，核对改动再用 `--with-quality` 重测。看到 `OK` 且两项检查通过才记录。

```sh
twig update-checklist --key merge --check '空首文件只输出第二份'
twig append-session --key merge --title 'S2 复测' --started-at "$s2" \
  --content '空首文件输出与 b.txt 一致，语法和顺序复测通过。'
cat "$f/验收清单.md"
```

按清单从 1 起计数，核实后用 `twig update-checklist --key merge --check 1` 勾对应项。把结果和不适用理由写入当前进度。适用项未做完就保留「验证中」。

### 确认完成后释放锁

```sh
twig sync
git add "$f/当前进度.md"
twig check && twig update-status --key merge --session S2 \
  --status 已完成
twig check && twig lock release --key merge --session S2
twig status
```

> **验收** `merge` 显示「已完成」、持锁者为「无」。状态变更不会替你合并分支。

<a id="a09"></a>

## A09 用 Git 在新库里接续

### 在原项目核对要带走的档案

v3.0.1 把状态写入本地库、开发索引和当前进度。确认两份档案已暂存，没有遗漏或无关改动，再提交到练习仓库。

```sh
git -c core.quotepath=false status --short
git diff --cached -- doc/development/开发索引.md "$f/当前进度.md"
twig check && git commit -m "完成文本合并与验证"
```

### 用另一个目录模拟换机

```sh
cd ..
git clone -b main-merge demo demo-copy
cd demo-copy
export TWIG_HOME="$PWD/../data2"
twig init
git branch --show-current
twig status
twig resume --key merge
```

新库从开发索引恢复标题和状态。缺行或状态无效时退回「待澄清」。Git 不传主会话、登记分支、锁或交接基线。读会话记录和当前进度，先与原机确认，再用自己的会话取锁。

### 旧库出现状态不一致时

`status-consistency` 警告不阻断交接。`init` 保留已有记录，`sync` 只刷新文件基线。核实进度，按实际状态运行 `twig update-status --key merge --status 已完成`。即使库里状态正确也可回写。复核、暂存后重跑 `twig check`。[Git 交接说明](../README.md#git-handoff)

> **验收** 新库恢复「合并两行」和「已完成」，Git 分支为 `main-merge`，登记分支与持锁者均为「无」。保留这个终端，继续下一节。

<a id="a10"></a>

## A10 第二天回来，先做这五个检查

### 确认自己接的是哪份工作

在第 A09 节的 `demo-copy` 里练习。真实项目要替换功能键和会话名。这里只查询，以下命令不会替你领取工作。

```sh
git status --short --branch
twig doctor
twig collaboration
twig next --key merge --session S2 --path merge.sh
twig decisions --key merge
```

| 看哪里 | 下一步 |
| --- | --- |
| 分支、目录 | 对照任务和约定的源分支。来源不对先停下 |
| 诊断 | 查看配置、档案缺失和钩子提示。在修改前备份 |
| 锁、依赖 | 有人在做就先协调。前置任务尚未完成就等它完成 |
| 路径 | 和别人重叠时先拆分或交接。没声明路径也可能撞车 |
| 决策 | 用 `twig decisions --key merge --id D-1` 追到原文 |

### 需要自己动手时

在第 A05 节开工时可加 `--depends-on` 指定前置功能。已完成的练习不用重开。下面只适用于 S1 正在持锁的阶段，声明会替换旧范围，需要保留的路径要一起列出。

```sh
twig declare-scope --key merge --session S1 --path merge.sh --path want
```

### 升级规范前先预演

```sh
twig upgrade-spec --dry-run
```

若提示已最新就结束。若有新模板，先核对差异和冲突，再用 `twig upgrade-spec --plan 指纹` 将「指纹」换成预演值。输入改变就重新预演。发现冲突时保留两边需要的内容、删除冲突标记、复查后同步和暂存。`--force` 会覆盖本地修改。

> **验收** 能指出现在是否适合开工、为什么要保留输入顺序，以及哪些改动仍需人工确认。规范版本号和软件版本号各自独立。

<a id="a11"></a>

## A11 备份一个项目，并在空目录恢复

### 先选对迁移方式

只需共享仓库档案，按第 A09 节走 Git。想保留本机功能历史、决策和交接记录，做单项目备份。备份和恢复必须使用同一个软件版本，旧包先用创建它的版本恢复，再升级。

### 给原练习项目打包

接着第 A09 节，从 `demo-copy` 返回原项目。先停止其他会话的写入。下面用独立临时路径保管明文文件，保留终端，下一步还要用 `safe`。

```sh
cd ../demo
export TWIG_HOME="$PWD/../data1"
twig status
umask 077
safe="$(mktemp -d)"
printf '%s\n' "$safe"
twig backup --output "$safe/merge.json"
```

上面是临时练习路径，长期备份请另存到受控、持久、有备份的存储。每包上限 64 MiB、2 万文件。校验和只能帮助发现损坏。只接收可信来源，勿上传到公共仓库。

### 在新的数据目录演练

```sh
mkdir "$safe/restored"
export TWIG_HOME="$safe/data3"
twig restore --input "$safe/merge.json" --root "$safe/restored" --dry-run
```

核对来源、目标和冲突。只有预演成功、目标无误才执行下方命令。遇到已有项目或文件冲突就换空目录，保留原件。

```sh
twig restore --input "$safe/merge.json" --root "$safe/restored"
cd "$safe/restored"
twig status
twig decisions --key merge
twig resume --key merge
```

> **验收** 找到原功能、决策和上次交接。跨目录恢复后，Git 基线无法直接比较、质量证据过期均属预期。备份不带 Git 源码、活动锁、环境、质量命令和输出。另行取回代码、核对配置、重跑验证后再继续。练习结束关闭此终端，避免把临时数据目录带入真实项目。

<a id="a12"></a>

## A12 用鼠标完成一次交接

### 在独立练习项目开工

在空目录使用 A01 的命令函数，准备独立的本机 Git 项目，再打开提示的地址。

```sh
export TWIG_HOME="$PWD/guide-data"
mkdir guide && cd guide
git init -b main
echo "# Guide" > README.md
git add README.md
git -c user.name=Demo -c user.email=demo@example.org commit -m init
twig init && twig web
```

选中 `guide`，点「开工登记」。「你的会话 ID」填 `S1`，功能 key 填 `intro`，任务类型选「新需求」，标题填「补写项目简介」，源分支填 `main`，依赖留空。点「确认开工登记」。看到 `main-intro` 后点「声明范围」，填 `S1` 和项目相对路径 `README.md`，确认。

### 写好交接，暂存记录

点「填写交接」。会话填 S1，进展写「已核对 README.md，只有标题」，阻塞填「无」，下一步填「在标题下补一句项目用途」。点「自检并交接」。

![S1 在填写交接窗口说明进展、阻塞和下一步](images/twig-3.0.1-gui.png)

看到「已交接 S-1，仍持锁」后，点「档案文件」，打开 `features/intro/会话记录.md`，核对末尾内容并点「保存」。看到「已保存并暂存」再回「功能看板」，选 `intro`，点「运行交接自检」。

### 换 S2 接手

自检通过后，点「释放锁」，填 `S1` 并确认。点「只读接续」，核对上次交接、期间变化和当前待办。关闭弹窗，点「获取主锁」，填 `S2` 并确认。

> **验收** 主处理锁显示 `S2`。登记会话仍是 `S1`，取锁不会改它。原来的计划范围已清空。

<a id="a13"></a>

## A13 再次开工，先读简报

### 打开上次登记的仓库

进入原来的项目目录，使用相同的本机数据目录。`merge` 换成自己的功能键。若在 A11 结束后重开终端，要先恢复 A01 的 `twig` 函数。要查演练原件，请进入 `"$HOME/twig-practice/demo"` 并设置 `export TWIG_HOME="$PWD/../data1"`。练习结束后关闭终端。

```sh
twig status
twig brief --key merge --query 输入顺序 --budget 4096
twig resume --key merge
```

`status` 用来核对项目和状态，`brief` 按问题挑选资料，`resume` 帮你找到上次交接之后的变化。没有交接基线时，先读档案中的当前进度和会话记录。

### 有哪些内容还没读到

`4096` 是紧凑 JSON 的 UTF-8 字节预算。先看结果里的三个字段，再决定要不要继续查原文。

| 字段 | 怎么处理 |
| --- | --- |
| `incompleteRules` 为真 | 用 `twig get-spec` 补读规范，核对功能契约再动手 |
| `truncated` 为真 | 资料可能有节选。增大预算或按来源打开原文 |
| `omitted` 为零 | 仍可能有未读内容。需要确认时查原始档案 |

### 换一个 Agent 继续

如果已按 A04 配置本机 MCP，可以直接给新会话下面这段话。没有 Agent 时自己按同样顺序检查。

> 请在当前仓库查 merge 的状态、决策和上次交接。列出还有哪些场景没验证，引用对应档案。只读，不要获取锁。找不到依据时明确告诉我。

> **验收** 能定位 D-1，说明为什么要保持输入顺序，找出空文件测试的结果。更多用法见[简报指南](BRIEF.md)。

<a id="a14"></a>

## A14 改一行 Java，找出要回归的前端入口

### 建四个只供分析的文件

沿用第 A01 节的命令函数，在空目录练习。这里的 `team scan` 和 `team graph` 在本机运行，不需要登录、Git 或 `twig init`。增量索引保存在本机数据目录。

```sh
mkdir web api
printf '%s\n' "import { quote } from './client.js'" \
  'export function checkout() { return quote() }' > web/checkout.ts
printf '%s\n' 'export function quote() {' \
  "  return fetch('/orders/quote')" '}' > web/client.ts
printf '%s\n' 'class Cart {' '  Pricing service;' \
  '  @GetMapping("/orders/quote")' \
  '  public int estimate() { return service.total(); }' \
  '}' > api/Cart.java
printf '%s\n' 'interface Pricing { int total(); }' \
  'class Volume implements Pricing {' \
  '  public int total() { return 120; }' '}' > api/Volume.java
```

### 从实现向上游找调用方

```sh
twig team scan web=web api=api --kind stack,api --incremental
twig team graph web=web api=api --query Volume.total \
  --direction upstream --depth 4 --incremental
```

第一个 `web` 是别名，第二个是本机目录。先看接口候选，再读四跳路径。改计价方法会影响 Cart.estimate，经过 GET /orders/quote 到前端 quote，再到 checkout。回归至少覆盖接口金额和结算页显示。

### 换方向复查

```sh
twig team graph web=web api=api --query checkout \
  --direction downstream --depth 4 --indexed
```

`--indexed` 核对内容后复用索引，缺失时在内存解析，不回写。要更新用 `--incremental`。图谱会推断静态关系，运行时注入和动态路由仍需查源码、跑测试。扫描可能读取 Git 忽略文件，只指定有权访问的目录。

> **验收** 找到 4 个文件和完整的四跳关系。若报告截断或跳过，先缩小目录重查。见[扫描与续扫](SCAN.md)及[图谱筛选和离线导出](GRAPH.md)。

<a id="a15"></a>

## A15 回看一次交接，排查本机问题

### 动图练习

![会话 S1 交接时段合并功能，S2 复测午夜边界](images/twig-3.0.0-local-zh.gif)

观察 S1 留下了什么，S2 怎样定位漏测的午夜场景。对照第 A07–A08 节，找出需要重新执行质量检查的时刻。 动图沿用 v3.0.0 的时段合并演示，PDF 显示静帧。v3.0.1 用 Git 换机见 A09。

### 本机和桌面端

| 现象 | 先查什么 | 怎样恢复 |
| --- | --- | --- |
| 找不到 `twig` | 是否新开了终端 | 重做第 A01 节函数定义，查版本 |
| 看板空白或缺项目 | 路径、端口、数据目录 | 在项目里运行 `twig status`，同一终端用 `twig web` |
| 交接说档案漂移 | `git diff` 和 `git diff --cached` | 确认合理才 `twig sync`，再单独暂存相关文件 |
| 测试曾通过却已过期 | 代码、暂存区、未跟踪文件、质量命令 | 核对实际内容和命令后跑 `twig check --with-quality` |
| 新电脑缺少上次交接 | 只带走了 Git 档案 | 先读会话记录。要迁移本机历史就看第 A11 节 |
| 恢复提示冲突 | 包版本和目标目录 | 停止写入，改用同版本、全新目录和新数据路径 |

> **验收** 在自己的项目中找回前一次记录和未完成项。需要完整历史时，按 A11 在空目录先验证备份。
