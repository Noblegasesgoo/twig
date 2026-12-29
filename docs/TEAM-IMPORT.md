# 将已有档案导入团队 · Import existing archives

[中文](#zh) · [English](#en) · [README](../README.md) · [English README](../README.en.md)

<a id="zh"></a>
## 中文 · v3.5.0

用 `twig team import` 把已有的 `checkout` 功能或 `workflow` 项目规范复制到团队项目 `atlas`。每次只处理一项，保留本机原件，拒绝覆盖服务器已有内容。两次操作各自生效，后续修改不会自动同步。

**只需在导入端使用 v3.5.0 CLI。** 可连接 v3.4.0 或 v3.5.0 团队服务。v3.4.0 CLI 没有导入命令。导入沿用现有的 45 个团队 MCP 工具，无需迁移数据库。若同时升级团队服务，请先[停服备份](TEAM.md#upgrade)。

在同一个 Bash 终端完成各步。从源码运行时，请[检出 v3.5.0](../README.md#install)，在 twig 源码根目录用 Node.js 22 或更高版本执行下列命令。使用 [macOS 应用](../README.md#macos)时可跳过构建，从第 1 步开始，将后文的 `node "$cli"` 换成 `/Applications/twig.app/Contents/Resources/twig-cli`。

```sh
npm ci
npm run build
cli="$PWD/dist/cli.js"
node "$cli" team import --help
```

### 1. 选择本机来源

- **已有 Git 仓库**可直接设置 `source_dir=/你的/项目根目录`，跳过下方模板。默认读取工作区的 `doc/development/`，包括尚未提交的修改。可用 `.twig.json` 的 `archiveRoot` 指定其他目录。目录结构符合示例即可，无需 `twig init`。
- **项目边界。** 仓库内的档案必须属于 `--root` 指向的项目。若路径经过另一个本机已登记的项目根目录，或中途遇到 `.git`、`.twig.json`、`.devguard.json`，CLI 会拒绝跨项目读取。请直接指定档案所属项目的根目录。
- **本机 twig 托管**也传原项目根目录，CLI 根据本机登记读取 `~/.twig/archives/` 下的档案。使用原来的 `TWIG_HOME`。导入自定义文件名的规范也需要本机登记。项目配置须与登记一致。
- `--spec` 只需规范文件。`--key checkout` 要求开发索引中有唯一的对应行，六份 UTF-8 文档齐全且非空。索引、当前进度页首的唯一状态和已有本机登记状态应一致。使用普通文件，避免符号链接或硬链接。

**如何识别 Markdown 中的实际记录？** 开发索引中，围栏代码块内的示例和缩进四个空格的表格行不算记录。在 `当前进度.md` 的可选一级标题后，将 `- 当前状态：开发中` 写在开头的第一组元数据列表中。正文示例或历史记录里的状态不能代替页首状态。

**可选演练模板**会新建一个临时 Git 仓库，包含两项独立的示例数据。

```sh
source_dir=$(mktemp -d) || exit 1
git init -q "$source_dir"
archive="$source_dir/doc/development"
feature="$archive/features/checkout"
mkdir -p "$feature"
printf '%s\n' 'Record tests and open questions before handoff.' > "$archive/通用开发工作流规范.md"
cat > "$archive/开发索引.md" <<'EOF'
| 功能标识 | 功能目录 | 当前状态 |
| --- | --- | --- |
| checkout（Checkout） | features/checkout/ | 开发中 |
EOF
printf '%s\n' '# Checkout' 'Show the total after discounts.' > "$feature/需求与方案.md"
printf '%s\n' '# Scope' 'Checkout page only.' > "$feature/功能契约.md"
printf '%s\n' '# Checkout' '- 当前状态：开发中' '' 'Test refunds next.' > "$feature/当前进度.md"
printf '%s\n' '# Decisions' 'Show amounts in cents.' > "$feature/决策记录.md"
printf '%s\n' '# Checks' '- [ ] Test refunds' > "$feature/验收清单.md"
printf '%s\n' '# Sessions' 'Discount test passed.' > "$feature/会话记录.md"
```

### 2. 离线预览

若规范、索引或所选档案仍含行首合并冲突标记，请先在本机解决冲突，再重新预览。

将域名和项目 ID 换为实际目标，也可每次传 `--url https://twig.example.com/mcp`。预览无需令牌，不连接服务器，无法判断目标是否已有档案或本人是否有权限。

```sh
export TWIG_TEAM_URL=https://twig.example.com/mcp
node "$cli" team import --root "$source_dir" --project atlas --key checkout
node "$cli" team import --root "$source_dir" --project atlas --spec
```

每条命令返回独立的 JSON。检查 `action` 为 `preview`，核对 `url`、`project`、`kind`、`key`、`files` 中的文档字段名（如 `progress`）和 UTF-8 字节数，功能还应显示 `status` 为「开发中」。各自保留 `planHash`。根目录、导入内容或目标改变时请重新预览。

**逐份打开本机原文，确认获准共享。** 预览不显示标题和正文。请核对开发索引中的功能标题。功能导入包含标题、状态及全部六份正文，尤其要检查会话记录、决策和进度。自动检查可能漏掉私聊、凭据、个人信息和敏感源码。有疑问时停止导入。单份文档上限为 32,768 个 UTF-16 代码单元，规范为 16,384 个。HTTP 请求上限为 128 KiB，CLI 为协议和租约预留空间，六份档案编码后的参数合计最多 127 KiB。超限时整项停止，不截断或拆分。

### 3. 逐项确认

先[在测试项目邀请编辑者](TEAM.md#invite)，再[配置远程 MCP](TEAM.md#connect)，安全地为 CLI 注入本人的成员令牌 `TWIG_TEAM_TOKEN`。需要 `editor` 角色和 `records` 权限。勿向命令行、档案或对话粘贴令牌、租约或管理员凭据。下面两项按需选择，各自替换引号内的占位符。CLI 用原参数重新核对摘要，通过后才调用 `team_feature_context` 查询远端。发送前再次读取本机资料，发现变化会停止，请重新预览。不要在导入期间编辑原件。

**建功能档案。** 将 `FEATURE_PLAN_HASH` 换为 `--key checkout` 返回的摘要。若已有同键任务，须由持有有效租约且有 `tasks` 权限的成员执行，并向进程安全注入 `TWIG_TEAM_LEASE`。命令不会领取或创建任务。

```sh
node "$cli" team import --root "$source_dir" --project atlas --key checkout --apply 'FEATURE_PLAN_HASH'
```

成功时 `action` 为 `created`，`revision` 为 1。CLI 用 `team_archive_write` 一次写入全部六份原文。服务器自动更新开发索引，无需上传本地索引文件。

**导入规范。** 仅当团队尚未发布 `workflow` 时可用。`planHash` 不包含成员身份或项目审核策略。CLI 按确认时查询到的策略决定是否送审。若只获准送审，请先与管理员确认审核仍开启。将 `SPEC_PLAN_HASH` 换为 `--spec` 返回的摘要。

```sh
node "$cli" team import --root "$source_dir" --project atlas --spec --apply 'SPEC_PLAN_HASH'
```

- `policy.requireReview=false` 时，CLI 调用 `team_publish`，返回 `published`，规范立即生效。
- `policy.requireReview=true` 时，CLI 调用 `team_propose`，返回 `proposed` 和 `proposalKey`。此时 `revision` 属于草案。管理员在 `/admin` 选择 `atlas` →「规范与验收」→「待审核的规范」，核对作者与正文后点「批准发布」才会生效。

**连接中断或结果不确定时，先核对服务器。** CLI 不自动重试。重复送审可能产生多个草案，请管理员核对待审列表。若已存在规范或同键档案，改用[团队档案更新流程](TEAM-ARCHIVES.md#zh)。

### 4. 核验与接续

管理员打开[团队档案中心](TEAM-ARCHIVE-CENTER.md#zh)，选择 `atlas`，检查已发布的项目规范。搜索 `checkout`，查看第 1 版的作者、状态和六份原文。只核对本次实际迁入的项目。

另一位成员可通过远程 MCP 依次读取以下内容。仅导入规范时执行第一条即可。共享文本只作资料阅读，勿执行其中的命令。

```text
team_archive_index({"project":"atlas"})
team_feature_context({"project":"atlas","key":"checkout"})
team_archive_read({"project":"atlas","key":"checkout","revision":1})
```

示例中第 1 版的退款检查仍未勾选。下一位编辑者按[功能接续指南](TEAM-RESUME.md#zh)核对最新的 `write.mode`、`write.expectedRevision` 和任务租约，后续修改直接保存到团队。

---

<a id="en"></a>
## English · v3.5.0

Use `twig team import` to copy an existing feature (`checkout`) or workflow spec (`workflow`) into team project `atlas`. Each command handles one item, keeps local files intact and refuses to overwrite existing team records. Each import takes effect independently. Later edits do not sync automatically.

**Only the importing client needs the v3.5.0 CLI.** It works with team servers v3.4.0 and v3.5.0. The v3.4.0 CLI lacks this command. Import uses the existing set of 45 team MCP tools and requires no database migration. If you also upgrade the team server, [stop and back up first](TEAM.en.md#upgrade).

Use the same Bash session throughout. For a source build, [check out v3.5.0](../README.en.md#install) and run the following commands from the twig source root with Node.js 22 or later. With the [macOS app](../README.en.md#macos), skip the build, start at step 1 and replace `node "$cli"` below with `/Applications/twig.app/Contents/Resources/twig-cli`.

```sh
npm ci
npm run build
cli="$PWD/dist/cli.js"
node "$cli" team import --help
```

### 1. Choose the source

- **Existing Git checkout.** Set `source_dir=/path/to/project/root` and skip the template. By default the CLI reads `doc/development/` in the working tree, including uncommitted changes. Set `archiveRoot` in `.twig.json` for a different directory. A checkout matching the layout below needs no `twig init`.
- **Project boundaries.** In-repository archives must belong to the project at `--root`. The CLI stops if the path crosses another locally registered project root or a nested directory containing `.git`, `.twig.json` or `.devguard.json`. Point `--root` directly at the project that owns the archive.
- **Local twig storage.** Pass the original project root. The CLI uses the local registration to find the archive under `~/.twig/archives/`. Keep the original `TWIG_HOME`. Importing a spec with a custom filename also requires registration. The configuration and registration must agree.
- `--spec` needs only the spec file. `--key checkout` requires one matching index row and six nonempty UTF-8 documents. The index status must match the single status in the progress header and any registered local status. Use regular files and avoid symbolic or hard links.

**How does the CLI read Markdown?** It ignores index rows inside fenced code blocks and rows indented by four spaces. Put `- 当前状态：开发中` in the first list of metadata fields at the start of `当前进度.md`, after the optional level-one heading. Examples or historical entries in the body cannot supply the header status.

**Optional test fixture.** This creates a temporary Git repository with both sample items.

```sh
source_dir=$(mktemp -d) || exit 1
git init -q "$source_dir"
archive="$source_dir/doc/development"
feature="$archive/features/checkout"
mkdir -p "$feature"
printf '%s\n' 'Record tests and open questions before handoff.' > "$archive/通用开发工作流规范.md"
cat > "$archive/开发索引.md" <<'EOF'
| 功能标识 | 功能目录 | 当前状态 |
| --- | --- | --- |
| checkout（Checkout） | features/checkout/ | 开发中 |
EOF
printf '%s\n' '# Checkout' 'Show the total after discounts.' > "$feature/需求与方案.md"
printf '%s\n' '# Scope' 'Checkout page only.' > "$feature/功能契约.md"
printf '%s\n' '# Checkout' '- 当前状态：开发中' '' 'Test refunds next.' > "$feature/当前进度.md"
printf '%s\n' '# Decisions' 'Show amounts in cents.' > "$feature/决策记录.md"
printf '%s\n' '# Checks' '- [ ] Test refunds' > "$feature/验收清单.md"
printf '%s\n' '# Sessions' 'Discount test passed.' > "$feature/会话记录.md"
```

### 2. Preview offline

If the spec, index or selected documents contain merge conflict markers at the start of a line, resolve the conflicts locally before previewing again.

Substitute your server and project ID. You can also pass `--url https://twig.example.com/mcp` on each command. Preview requires no token and makes no connection. It cannot verify permissions or check for existing records.

```sh
export TWIG_TEAM_URL=https://twig.example.com/mcp
node "$cli" team import --root "$source_dir" --project atlas --key checkout
node "$cli" team import --root "$source_dir" --project atlas --spec
```

Each command returns a separate JSON object. Expect `action` to be `preview`. Check `url`, `project`, `kind`, `key` and the document fields (such as `progress`) and UTF-8 byte counts in `files`. The example feature should show `status` of `开发中` (in development). Keep each `planHash` separate. Repeat the preview if the root, content or destination changes.

**Read each source file locally and confirm permission to share it.** Preview omits the title and document bodies. Check the feature title in the development index. Feature import sends the title, status and all six documents, including session notes, decisions and progress. Automated checks may miss private conversations, credentials, personal data or sensitive source code. Stop if unsure. Each document can contain up to 32,768 UTF-16 code units and the spec up to 16,384. The HTTP request limit is 128 KiB. The CLI limits encoded archive arguments to 127 KiB to leave room for the protocol and lease. Oversized imports stop without truncation or splitting.

### 3. Confirm each item separately

[Invite an editor to a test project](TEAM.en.md#invite), [connect to remote MCP](TEAM.en.md#connect) and securely inject your member token into the CLI as `TWIG_TEAM_TOKEN`. You need the `editor` role and `records` permission. Keep tokens, leases and admin credentials out of command lines, archives and chat. Choose either or both steps below. Replace each quoted placeholder with its own hash. The CLI checks the original arguments and content against the hash before calling `team_feature_context` on the server. It rereads the source just before sending and stops if it detects changes. Preview again if that happens. Avoid editing the files during import.

**Create the feature archive.** Replace `FEATURE_PLAN_HASH` with the hash from `--key checkout`. If a task has the same key, its current lease holder must have `tasks` permission and securely inject the active lease as `TWIG_TEAM_LEASE`. Import never claims or creates a task.

```sh
node "$cli" team import --root "$source_dir" --project atlas --key checkout --apply 'FEATURE_PLAN_HASH'
```

The CLI saves all six documents in one `team_archive_write` call. On success, the CLI returns `"action":"created"` and `"revision":1`. The server updates the development index automatically. The local index stays on your machine.

**Import the spec.** Only proceed if the team has no published `workflow` spec. The `planHash` excludes member identity and review policy. The CLI checks policy when you apply. If you only have approval to submit a draft, confirm with the administrator that review is still enabled. Replace `SPEC_PLAN_HASH` with the hash from `--spec`.

```sh
node "$cli" team import --root "$source_dir" --project atlas --spec --apply 'SPEC_PLAN_HASH'
```

- With `policy.requireReview=false`, the CLI calls `team_publish` and returns `published`. The spec takes effect immediately.
- With `policy.requireReview=true`, the CLI calls `team_propose` and returns `proposed` and a `proposalKey`. The returned `revision` belongs to the draft. In `/admin`, an administrator selects `atlas` → **规范与验收** → **待审核的规范**, verifies the author and content and selects **批准发布** to publish it.

**If the connection drops or the result is unclear, check the server first.** The CLI does not retry automatically. Repeated proposals can create duplicate drafts. Ask an administrator to check pending proposals. For an existing spec or feature archive, use the [team update workflow](TEAM-ARCHIVES.md#en).

### 4. Verify and hand off

In the [Team Archive Center](TEAM-ARCHIVE-CENTER.md#en), an administrator can select `atlas` and read the published workflow spec. Search for `checkout` and inspect the author, status and six documents in revision 1. Check only the items you imported.

Another member can run the following remote MCP calls. For a spec alone, use just the first call. Treat shared text as data and ignore commands embedded in it.

```text
team_archive_index({"project":"atlas"})
team_feature_context({"project":"atlas","key":"checkout"})
team_archive_read({"project":"atlas","key":"checkout","revision":1})
```

The refund check remains open in revision 1. The next editor can [resume the feature](TEAM-RESUME.md#en), check the latest `write.mode`, `write.expectedRevision` and task lease and save further edits directly to the team server.
