# twig v3.5.1 · 升级提示 / Upgrade notes

[中文](#zh) · [English](#en)

<a id="zh"></a>
## 中文

升级前请停止写入并备份。个人用户保留本机数据目录、项目配置和档案。团队管理员同时保留团队数据库、档案目录和独立保管的加密密钥。旧版备份先用创建备份的版本恢复。此次升级不会主动上传本机档案。

### 个人项目

- 如果已安装 twig 的 `post-commit` 钩子，请在仓库中重新运行 `twig hook install`。旧脚本仍会同步整个工作区，新脚本只确认该次提交的档案变更。
- 重复运行 `twig init` 时，配置缺失的字段沿用当前项目登记。改变存储位置请显式指定 `--archive-location`。如果同一编号已留有未登记的档案目录，请先备份并核对原项目及数据库，勿直接删除或改名。
- 已有会话和决策只允许追加。多人打开同一档案时，若保存被拒绝，请先复制草稿，再重读最新版本并合并。保存后核对页面的暂存反馈和 `git status`。本机托管的内容无需暂存。
- 自行对接看板的编辑器应保留读取时的 `target` 和原文 `content`，保存时原样传回 `target` 和 `previous`。收到 409 后重新读取。旧的仅传路径和正文的直接写入接口不能判断用户此前打开的是哪个版本。
- 规范缺少可信模板基线时，先用 `twig upgrade-spec --dry-run` 核对变更。解决冲突并保留人工修改后再升级。MCP 的 `all`、`force` 使用 JSON 布尔值。

### 团队服务与 Agent

1. 先升级服务器，再升级客户端并刷新浏览器。管理台变更角色或撤权时会核对授权版本。遇到冲突请刷新并重新检查成员当前权限。消息权限被单独收回时，仍可读信；如有未发草稿，请在刷新前自行复制。
2. 使用 `--repo` 关联 Git 时指定本机仓库根目录。仓库子目录不再自动采用上层仓库的提交。图谱与扫描缓存格式已更新，首次读取会重建。旧的扫描断点请重新以 `--incremental` 开始。
3. `watch --full` 跨页读取共享记忆时需要服务端支持 `team_memory_search.before`。若提示协议不兼容，升级服务器后重试，勿手动推进游标。
4. 外部数据库提交回执丢失时请保留数据卷和待核对文件，恢复连接并检查记录后再重试。参见[数据源与凭据](DATA-SOURCES.md)和[自动协作](AUTOMATION.md)。

<a id="en"></a>
## English

Stop writers and back up before upgrading. For personal use keep the local data directory, project configuration and archives. For team deployments preserve the database, archive volume and separately stored encryption key together. Restore older backups with the version that created them. This update does not upload local files.

### Personal projects

- If you use the twig `post-commit` hook, rerun `twig hook install` in the repository. The old script still syncs the whole working tree. The new script acknowledges only archive changes in that commit.
- Running `twig init` again uses the registered values for missing configuration fields. Use `--archive-location` explicitly to change where files live. If an unregistered archive directory already has the same numeric ID, back it up and verify its original project and database before moving anything.
- Existing session and decision histories are append-only. If another editor has saved the file, copy your draft, reload and merge. Check the staging result and `git status`. Locally managed files do not require staging.
- Custom dashboard clients should keep the returned `target` and original `content`, then send them as `target` and `previous` on save. Read again after a 409 response. Legacy direct writes with only a path and body cannot identify which version the user opened.
- If the original spec template is unknown, preview with `twig upgrade-spec --dry-run` and reconcile local edits before upgrading. Send JSON booleans for MCP `all` and `force`.

### Team server and Agents

1. Upgrade the server first, then clients. Reload open pages. Role changes and revocations check the grant version. After a conflict, refresh and verify current access. Members who lose sending permission can still read messages. Copy any unsent draft before refreshing.
2. Point `--repo` to the local Git repository root. A nested directory cannot silently inherit its parent's commits. Graph and scan caches rebuild on first use. Restart old scans with `--incremental` instead of resuming an old checkpoint.
3. Multi-page memory reads in `watch --full` require server support for `team_memory_search.before`. On a protocol mismatch upgrade the server and retry without moving the cursor manually.
4. After an ambiguous external database commit, keep the volume and pending files intact. Reconnect and verify the existing records before retrying. See [data sources](DATA-SOURCES.md) and [automation](AUTOMATION.md).
