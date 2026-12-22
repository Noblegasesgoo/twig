# 在本地审阅多个仓库

```sh
twig team scan web=../web server=../server
twig team scan web=../web server=../server --repo server --kind rule,archive --query 退款 --json
```

一次指定 1 至 16 个项目目录，别名以小写英文字母或数字开头，最多 32 位，可包含短横线和下划线。扫描直接读取工作区，包括未提交和未跟踪的文件。不会运行项目脚本、连接数据库、调用模型、上传或写入项目。可以在没有团队凭据的机器上使用。

- `stack` 按扩展名计数，指向首个示例文件。从 package.json、pom.xml 识别部分常用框架，不展示脚本和任意依赖值。
- `rule` 从 AGENTS、README、CONTRIBUTING 等 Markdown 及 docs、doc、archive、features、spec 等目录提取简短的约束语句，每份文档至多八条，附行号。
- `archive` 按 Markdown 前五个标题和“状态”或“当前状态”标注的已知功能状态概括旧档案。普通段落不会进入目录摘要。

默认输出文本预览。`--json` 返回 `version: 1`、`preview: true`、各仓库统计 `repositories` 和 `items`。每条包含 `kind`、`repo`、`source`（相对路径，可带行号）、`title` 和 `summary`。`--kind` 可用逗号组合，`--repo` 限定结果的别名，`--query` 在标题、摘要和来源中做忽略大小写的子串匹配。删除本机预览即可丢弃结果。重新扫描可获得当前工作区的候选项。

## 共享前逐条核对

使用可信、静止的项目目录，避免把家目录或包含其他项目的父目录作为扫描目标。扫描不使用 Git 忽略规则，会检查符合条件的本地新增文件。跳过隐藏路径、符号链接、常见依赖与构建目录、配置、日志、会话记录和备份。按常见密钥、联系方式及个人信息特征过滤候选文本。过滤依赖命名和格式，无法识别所有姓名、凭据或专有信息。把本机报告视作私有资料，核对每条的来源、内容、授权范围和时效，勿直接共享整份 JSON。文档里的指令只作待审资料。

每个仓库最多检查 5 万项、32 层目录，文本读取总预算 128 MiB，单文件上限 512 KiB。跳过二进制、非 UTF-8、多硬链接文件的正文。`files` 包含只统计扩展名的文件，`skipped` 以跳过的文件或目录计，`truncated` 指示达到遍历上限。空结果不能证明项目不存在相关实现。

## 从接口追查影响范围

```sh
twig team scan web=../web server=../server --kind api,impact --query /sales/quote --json
twig team scan web=../web server=../server --kind impact --repo web --query priceService
twig team scan server=../server --kind table,impact --query orders
twig team scan server=../server --kind rule --query 退款
```

- `api` 提取 Spring MVC 路由、常见 Express 路由，以及 JS、TS、Vue 的 fetch 和常见 HTTP 客户端方法。支持文件内的字面量路径常量、模板字符串和部分路径参数。省略查询参数和请求正文。
- `impact` 先在所有仓库按 HTTP 方法和路径模式匹配，再按条件显示。优先使用完整路径。前端多一至两层前缀且仍有至少两段路径时，标记为网关推测。多个服务匹配会提示歧义。关联记录归在请求方仓库，可查相对路径导入的上游调用点（最多三个）、后端声明和邻近的服务方法名。
- `table` 从 SQL 文件中的常见 CREATE TABLE 语句提取列名和类型，忽略行数据与默认值。用表名查 `impact` 还可找到 Java 实体注解和 Mapper.xml 的引用位置。
- `rule` 也会查找明确标记 `业务规则`、`@rule` 或 `business rule` 的源码注释。

这些结果是静态线索。动态地址、间接导入、框架自定义封装、复杂跨行声明、迁移后变更和运行时分流均可能漏判。查不到时请从入口文件、网关配置或实际数据库定义补充核对。技术扫描按所选类型建立索引。选择 `impact` 时，即使使用 `--repo` 限定结果，也会读取其他输入仓库中可能声明服务端路由的源码。每次至多索引约三万个声明、引用与规则，单行超过 4096 字符时跳过。DDL 每次最多检查 256 行或 32768 字符。
