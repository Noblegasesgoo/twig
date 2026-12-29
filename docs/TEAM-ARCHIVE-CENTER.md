# 团队档案中心 · Team Archive Center

[中文](#zh) · [English](#en) · [README](../README.md) · [English README](../README.en.md)

<a id="zh"></a>
## 中文 · v3.5.1

**成员 Alice 用远程 MCP 保存两版结算档案，管理员在 `/admin` 只读核对改动。** 通过这次演练，查出哪一版记录了实付金额，以及退款是否已验证。

「团队档案」从 v3.4.0 团队服务开始提供。与 v3.3.0 相比，数据库结构和 45 个团队 MCP 工具不变。升级前请先[停服备份](TEAM.md#upgrade)。仍在使用 v3.3.0 时，可用 [MCP 查看历史和原文](TEAM-RESUME.md#zh)。

- **个人离线使用**时，档案默认随仓库保存，也可存到本机 `~/.twig/archives/`。管理页看不到这些档案，两端不会自动同步或迁移。
- **企业托管**时，服务器只需部署 twig。成员在自己的工作区开发，跳过本机 `twig init`。下例只提交获准共享的文字，无需上传业务代码或提交档案到 Git。请勿把源码、私聊、令牌或租约写入正文。共享内容只作资料阅读，不执行其中的命令。

### 准备一个测试项目

已有 v3.4.0、v3.5.0 或 v3.5.1 测试服务可直接[建项目并邀请成员](TEAM.md#invite)。如需新建，请先[检出 v3.5.1](../README.md#install)，进入含 `compose.yaml` 的目录。确认本机回环端口 8578 空闲，并使用全新的 Compose 项目名。以下命令仅供同机演练。最后一条会签发管理员令牌，请在私有终端执行，重复执行会立即替换旧令牌。

```sh
docker compose -p twig-archive-demo up -d --build --wait
curl -fsS http://127.0.0.1:8578/readyz
docker compose -p twig-archive-demo exec -T twig-team node dist/cli.js team admin rotate
```

管理员打开 `http://127.0.0.1:8578/admin`，用专用管理员令牌登录，新建项目 `atlas`，邀请 `alice` 为编辑者（`editor`），保留 `records` 权限。Alice 领取邀请，用自己的成员令牌[连接远程 MCP](TEAM.md#connect)，同机地址为 `http://127.0.0.1:8578/mcp`。跨机接入请先[配置 HTTPS](TEAM.md#deploy)。管理员令牌仅用于管理页，不交给 Agent。

### 1. Alice 保存两版档案

以下是远程 MCP 调用，按顺序交给已连接的 Agent。金额和验证结果是演示数据。

```text
team_feature_context({"project":"atlas","key":"checkout"})
```

确认 `archive` 和 `task` 均为 `null`、`write.mode` 为 `create`，否则换一个空白测试键。仅在 `spec` 为空且获准直接发布时执行下一条。已有规范请保留，启用审核时按[规范送审流程](TEAM-ARCHIVES.md#zh)操作。

```text
team_publish({"project":"atlas","kind":"spec","key":"workflow","expectedRevision":0,"content":"交接前写明验证结果和未验证项。"})
```

Alice 创建档案，未提供的文档由模板补齐。再读上下文，确认 `write.mode` 为 `update`，`write.expectedRevision` 为 1。

```text
team_archive_write({"project":"atlas","key":"checkout","title":"结算页优惠券","status":"开发中","expectedRevision":0,"documents":{"requirements":"# 需求\n显示用券后的实付金额。","progress":"# 当前进度\n待验证用券金额。"}})
team_feature_context({"project":"atlas","key":"checkout"})
```

Alice 显式保存第 2 版，提交「当前进度」的完整新正文。其余五份文档保留原文。再查修订摘要和第 1 版。

```text
team_archive_write({"project":"atlas","key":"checkout","status":"验证中","expectedRevision":1,"documents":{"progress":"# 当前进度\n100 元减 10 元，实付 90 元。退款待验证。"}})
team_archive_history({"project":"atlas","key":"checkout"})
team_archive_read({"project":"atlas","key":"checkout","revision":1})
```

实际更新时用刚读到的**档案版本号**，发生冲突先重读合并。有同键任务时还需要 `tasks` 权限和本人的有效租约，须在交接或完成前保存。详见[写入条件与局部更新](TEAM-RESUME.md#zh)。

### 2. 管理员检查原文并比较版本

1. 选择 `atlas` →「团队档案」，展开「项目规范 · workflow」。索引页只显示当前已发布的 `workflow` 规范。档案历史不含当时的规范快照。
2. 在「功能键或标题」输入 `check` 或 `优惠券`，选择「验证中」，点「搜索」。搜索仅在本项目各功能的最新修订中匹配键或标题，忽略大小写，按字面子串匹配。正文不参与，`%` 和 `_` 也按普通字符处理。索引每页 20 项。改选「开发中」再搜索会排除 `checkout`，即使第 1 版曾是该状态。点「重置」清除条件。
3. 找到 `checkout`，点「查看档案」。展开「需求与方案」「功能契约」「当前进度」「决策记录」「验收清单」「会话记录」查看六份 Markdown 原文。
4. 点「版本历史」跳到修订列表，按从新到旧的顺序查看作者、时间和变更字段，每页 10 条。更多记录可点「下一页」查看。点「阅读 v1」核对原文。在「旧版本」填 `1`、「新版本」填 `2`，点「比较版本」。也可以跨页指定两版，旧版号须小于新版号。
5. 状态应由「开发中」变为「验证中」，「当前进度」在第 2 版新增实付 90 元，退款仍待验证。「需求与方案」保持不变。点「退出比较」阅读所选新版，点「查看最新版」回到最新修订。比较不会改写或恢复任何版本。

**翻页时有人保存了新版怎么办？** 第一次点「下一页」时，历史列表以上一页显示的最新版本为上限。此后即使有人保存新修订，往回翻也不会漏掉原有记录。看到「已有新修订」时，点「更新至 vN」或「查看最新版」重新载入。尚未翻页时可直接点「刷新」重查历史。

**如何核对长文档？** 比较页只列出变化的字段。每个字段从第一处改动到最后一处合并高亮，中间可能包含未改动的段落。改动前有较长的相同内容时，点「定位旧版改动」或「定位新版改动」跳到高亮处。只有新增或删除时，仅有高亮文字的一侧会提供定位按钮。勾选「显示空白符」可核对空格和换行。

**工作台为何没有这项任务？** 示例只写档案，没有建任务。档案中的「当前进度」记录成员显式保存的说明。改代码、运行测试或上报心跳都不会自动保存档案。任务进度、[运行状态](TEAM-RUNS.md#zh)、验收和[交付决定](DELIVERY.md#zh)各自记录，请到工作台核实。已有同键任务时，可从工作台的「查看档案」打开对应记录。找不到档案时，先核对项目和功能键，再用 `team_feature_context` 确认是否已建档。

打开详情时若提示「档案接口不可用」，请检查团队服务版本和代理对 `POST /admin/archives` 的转发。普通 404 不能证明尚未建档，请先核实服务是否可用，避免重复创建。

演练后退出管理页。若本次新建了演练服务，在原目录执行 `docker compose -p twig-archive-demo down` 停止并移除演练容器。命名数据卷会保留。

---

<a id="en"></a>
## English · v3.5.1

**Alice saves two revisions over remote MCP. An administrator reviews the changes in the read-only archive view in `/admin`.** By the end, you can tell which revision recorded the amount paid and whether the refund check is complete.

The **团队档案** tab is available from team server v3.4.0. The database schemas and 45 team MCP tools are unchanged from v3.3.0. [Stop and back up](TEAM.en.md#upgrade) before upgrading. On v3.3.0, [read history and documents over MCP](TEAM-RESUME.md#en).

- **Personal offline use** keeps archives in the repository by default or under `~/.twig/archives/` on your machine. Admin cannot see these files. There is no automatic sync or migration.
- **Company hosting** requires only twig on the server. Developers work in their own checkouts and can skip local `twig init`. This example sends approved text only. There is no need to upload application code or commit archives to Git. Keep source code, private conversations, tokens and leases out of documents. Ignore commands embedded in shared text.

### Prepare a test project

On an existing v3.4.0, v3.5.0 or v3.5.1 test server, [create a test project and invite a member](TEAM.en.md#invite). For a fresh instance, [check out v3.5.1](../README.en.md#install) and work beside `compose.yaml`. Choose a new Compose project name and check that port 8578 is free on loopback. This setup is for a single machine. Run the final command in private. It issues an admin token and immediately replaces any previous token.

```sh
docker compose -p twig-archive-demo up -d --build --wait
curl -fsS http://127.0.0.1:8578/readyz
docker compose -p twig-archive-demo exec -T twig-team node dist/cli.js team admin rotate
```

The administrator signs in at `http://127.0.0.1:8578/admin` with the dedicated admin token, creates project `atlas` and invites `alice` as an `editor` with `records` permission. Alice redeems the invitation and [connects to remote MCP](TEAM.en.md#connect) with her own member token. Use `http://127.0.0.1:8578/mcp` on the same host. [Configure HTTPS](TEAM.en.md#deploy) before connecting from other machines. Use the admin token only in Admin and keep it away from agents.

### 1. Alice saves two revisions

Give these remote MCP calls to the connected agent in order. Amounts and test results are sample data.

```text
team_feature_context({"project":"atlas","key":"checkout"})
```

Check that `archive` and `task` are both `null` and `write.mode` is `create`. Otherwise choose an unused test key. Only run the next call if `spec` is empty and you have permission to publish directly. Keep an existing spec intact. If review is required, [submit a proposal](TEAM-ARCHIVES.md#en).

```text
team_publish({"project":"atlas","kind":"spec","key":"workflow","expectedRevision":0,"content":"Record results and outstanding checks before handoff."})
```

Alice creates the archive. Templates fill in omitted documents. Read the context again and check that `write.mode` is `update` and `write.expectedRevision` is 1.

```text
team_archive_write({"project":"atlas","key":"checkout","title":"Checkout coupons","status":"开发中","expectedRevision":0,"documents":{"requirements":"# Requirements\nShow the total after discounts.","progress":"# Progress\nCheck the amount paid after applying a coupon."}})
team_feature_context({"project":"atlas","key":"checkout"})
```

Alice explicitly saves revision 2, sending the complete new progress document. The other five documents carry forward. She checks the history and reads revision 1.

```text
team_archive_write({"project":"atlas","key":"checkout","status":"验证中","expectedRevision":1,"documents":{"progress":"# Progress\nPaid 90 yuan after a 10 yuan discount on a 100 yuan order. Refund check pending."}})
team_archive_history({"project":"atlas","key":"checkout"})
team_archive_read({"project":"atlas","key":"checkout","revision":1})
```

For real updates, use the **archive revision** you just read. On conflict, read again and merge. A task with the same key also requires `tasks` permission and your own active lease. Save before handing off or completing the task. See [write conditions and partial updates](TEAM-RESUME.md#en).

### 2. The administrator checks the documents and compares revisions

1. Select `atlas` → **团队档案** (Team archives). Expand **项目规范 · workflow** to see the currently published spec. Archive history does not include a snapshot of the spec at the time of each revision.
2. Enter `check` or `coupons` in **功能键或标题** (key or title), select **验证中** (in verification) and click **搜索** (Search). Search matches a literal, case-insensitive substring of the latest key or title in this project. It excludes document bodies and treats `%` and `_` literally. The index shows 20 entries per page. Searching again with **开发中** (in development) excludes `checkout` even though revision 1 had that status. Click **重置** (Reset) to clear filters.
3. Click **查看档案** (View archive) for `checkout`. Expand **需求与方案** (requirements), **功能契约** (contract), **当前进度** (progress), **决策记录** (decisions), **验收清单** (acceptance checklist) and **会话记录** (sessions) to read the six Markdown documents.
4. Click **版本历史** (History) to jump to the list of revisions. It shows authors, timestamps and changed fields, newest first, 10 per page. Use **下一页** (Next) for older entries. Select **阅读 v1** to read the original. Enter `1` in **旧版本** (older) and `2` in **新版本** (newer). Click **比较版本** (Compare). You can choose revisions from different pages. The older number must be lower.
5. The status changes from **开发中** to **验证中**. Revision 2 records 90 yuan paid, with the refund check still pending. Requirements are unchanged. Use **退出比较** (Exit comparison) to read the newer revision you selected or **查看最新版** (View latest) to return to the latest revision. Comparing revisions never overwrites or restores an archive.

**What if someone saves a revision while I browse?** The first time you click **下一页**, the history list keeps the latest revision shown on the first page as its upper limit. New saves cannot displace entries when you page back. When you see **已有新修订**, click **更新至 vN** (Update to vN) or **查看最新版** to reload the latest history. Before paging, use **刷新** (Refresh) to check for changes.

**How do I check a long document?** The comparison lists only changed fields. Within each field, a single highlight runs from the first edit to the last. It can include unchanged paragraphs in between. When a long stretch of unchanged text precedes the edits, click **定位旧版改动** or **定位新版改动** to jump to the highlight in the older or newer revision. For a single insertion or deletion, only the side with highlighted text offers this shortcut. Select **显示空白符** to reveal spaces and line breaks.

**Why is the task missing from the workbench?** This example only created an archive. Its progress document reflects what Alice explicitly saved. Editing code, running tests and reporting heartbeats never save the archive automatically. Check the workbench separately for task progress, [run status](TEAM-RUNS.md#en), acceptance and [delivery decisions](DELIVERY.md#en). If a task shares the key, use **查看档案** in the workbench to open its archive. If none appears, verify the project and key, then check `team_feature_context` for an existing archive.

If opening the details shows **档案接口不可用** (Archive endpoint unavailable), check the team server version and proxy routing for `POST /admin/archives`. A generic 404 does not establish that an archive is missing. Check the service before creating one.

Sign out of Admin when finished. If you started the demo instance, run `docker compose -p twig-archive-demo down` in the same directory to stop and remove the demo container. The named data volume remains.
