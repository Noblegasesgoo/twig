# 本机代码图谱 · Local code graph

[中文](#zh) · [English](#en) · [跨仓示例 / Cross-repository example](#demo) · [stdio MCP](#stdio)

<a id="zh"></a>
## 中文 · v2.4.0

修改计价方法前，如何确定哪些前端入口需要回归测试？用 [CLI 示例](#demo)从 Java 方法反查调用者，再用源码和测试验证每一步。也可以从[本机 stdio MCP](#stdio) 调用 `code_graph`。请使用 [v2.4.0 CLI](../README.md#install) 或 [macOS 应用](../README.md#macos)。升级后重启本机 MCP 进程并刷新工具列表。无需团队令牌或 `twig init`。远程团队 `/mcp` 不提供该工具，无法借此读取本机文件。

### 如何读图

- 传入 1–16 个不同的 `别名=目录`。别名须唯一，匹配 `[a-z0-9][a-z0-9_-]{0,31}` 并通过敏感词检查。选择明确获准读取、可信且扫描期间保持静止的项目目录。根目录不能是符号链接或文件系统根。
- `--query` 忽略大小写，按名称（含接口）或带别名的相对路径做子串匹配。用 `--focus` 精确指定返回的 `nodes[].id`，两者不能同用。省略两者看概览。修改文件后行号可能变化，请重新查 ID。
- 边始终从使用方指向依赖方。`--direction upstream` 逆向找可能受影响的调用者，`downstream` 顺向找依赖，默认 `both` 分别查两个方向。`--depth` 限制跳数（1–8，默认 4），`--limit` 限制返回节点总数（1–200，默认 60）。
- `--json` 中的 `matched` 为命中数，`roots` 为选中的起点。`paths[].ids` 从起点开始，每个方向到每个非起点至多一条最短路径。`edges` 还可能包含其他调用点和环，最多为节点上限的四倍。用 `nodes[].source` 定位文件，`nodes[].line` 看声明，`edges[].line` 看起始端文件中的证据行。

| 关系 `kind` | 方向与证据 `evidence` |
| --- | --- |
| `imports` | 文件 → 相对路径导入或转出的文件（`relative`）。仅有导入不能证明函数被调用。 |
| `calls` | 调用者 → 方法或函数。同文件绑定为 `local`，相对导入为 `relative`，Java 按类型名为 `type`，推断到唯一实现为 `implementation`。 |
| `requests` | 请求方 → HTTP 接口。按方法和规范化路径匹配为 `route`。若需去掉一至两层前缀且还剩至少两段路径，唯一匹配标为 `gateway`，须查网关配置。 |
| `handles` | 接口 → 处理方法（`route`）。按 Spring 方法映射注解关联对应的 Java 声明。跳过 Java 接口体内的映射，避免把 Feign 客户端识别成服务端。仅在接口声明路由的控制器可能漏报。对于常见 Express 路由，最后一个参数应为指向同文件具名处理函数的标识符。 |
| `depends` | 文件 → 文件。沿用跨文件 Java 调用或 HTTP 请求的证据。 |

JS、TS 和 Vue 的 HTTP 关联须在脚本语法树中找到对应调用。跳过模板等非脚本文本和同一行无法区分的多个候选调用。变量或导出函数被重新赋值时，指向原函数的调用关系可能被省略。

同名重载、多个实现、重复路由或多个候选模块可能导致断链。动态分派、反射、路径别名和运行时重写也可能漏判或误判。查看 `stats.unresolved`（尝试关联但未解析的次数）和 `stats.skipped`（解析跳过的文件数）。即使两者为零，也要复查运行时绑定和测试。

### 范围、隐私与性能

仅分析 Java、JS/JSX、TS/TSX 和 Vue（函数调用取自内联脚本）。沿用[本地扫描](SCAN.md)的排除规则，不读取 Git 忽略配置，可能包含未提交、未跟踪和被 Git 忽略的文件。跳过隐藏路径、敏感名称、配置及备份、常见依赖和产物目录（如 `node_modules`、`lib`、`dist`）、符号链接、多硬链接、超过 512 KiB 或非有效 UTF-8 等文件。

建图不执行项目脚本、不写入输入项目、不上传、不持久化索引。报告省略源码正文和绝对目录，但相对路径、符号和路由仍可能泄密。仅连接可信客户端，先核对它会向哪些模型或日志转发参数和结果。分享前逐项审核，在本机渲染图表。

每次查询都重新在内存中建图。缩小返回范围不会减少扫描量。每仓最多 20 万个目录项、32 层目录。默认每仓读取 128 MiB，全图最多 8 万节点、15 万条提取记录和 15 万条边。`--full`（MCP `full: true`）将这些上限提高到每仓 512 MiB、全图 26 万节点、60 万条记录和 60 万条边，耗时和内存可能增加。单文件仍有解析上限。图谱不支持 `team scan` 的分批、增量或续扫。

若 `truncated` 为真，先看 `repositories[].limits`、各仓的 `skipped` 和 `stats.indexTruncated`。扫描或索引受限时，缩小输入目录或酌情使用 `--full`。拆分目录可能丢失跨目录关系。仅查询受限时，用 `--focus` 缩小起点，或增加深度与节点上限。

<a id="en"></a>
## English · v2.4.0

Which front-end flows need regression tests when a pricing method changes? [Run the CLI example](#demo) to trace callers back from Java, then check each step against source and tests. Agents can use [local stdio MCP](#stdio). Use the [v2.4.0 CLI](../README.en.md#install) or the [macOS app](../README.en.md#macos). Restart your local MCP process and refresh the tool list after upgrading. No team token or `twig init` is required. The remote team `/mcp` endpoint does not expose `code_graph` or gain access to local files.

### Read the graph

- Supply 1–16 distinct `alias=directory` pairs. Use unique aliases matching `[a-z0-9][a-z0-9_-]{0,31}` that pass the sensitive-name filter. Choose trusted, explicitly authorized project directories that stay unchanged during the scan. Symlinks and filesystem roots are invalid project roots.
- `--query` matches a case-insensitive substring in a name, endpoint or alias-prefixed path. Use `--focus` with an exact `nodes[].id` from the result. These options are mutually exclusive. Omit both for an overview. Look up IDs again after edits that may shift line numbers.
- Edges point from callers or importing files to their dependencies. `--direction upstream` follows edges backwards to find potentially affected callers. `downstream` follows dependencies. The default `both` traces each direction separately. `--depth` sets the hop limit (1–8, default 4). `--limit` caps all returned nodes (1–200, default 60).
- In `--json`, `matched` counts hits and `roots` lists the selected starting points. Each `paths[].ids` starts at a root. Each direction shows at most one shortest path per non-root node. `edges` may include cycles and additional call sites, up to four times the node limit. Check declarations at `nodes[].source` and `nodes[].line`. Look up `edges[].line` in the file of the `from` node.

| Edge `kind` | Direction and `evidence` |
| --- | --- |
| `imports` | File → file via a relative import or re-export (`relative`). An import alone does not establish a call. |
| `calls` | Caller → function or method. A local binding gives `local`, a relative import gives `relative`, a Java type name gives `type` and a unique inferred implementation gives `implementation`. |
| `requests` | Requester → HTTP endpoint. An HTTP method and normalized path match gives `route`. A unique match after dropping one or two leading segments with at least two remaining gives `gateway`. Verify the gateway configuration. |
| `handles` | Endpoint → handler (`route`). Uses Spring method mapping annotations and recognizes common Express routes whose last argument names a handler in the same file. Java interface mappings are excluded to avoid treating Feign clients as servers. Controllers relying solely on inherited interface mappings may be missed. |
| `depends` | File → file using the same evidence as a Java call or HTTP request across files. |

For JS, TS and Vue, HTTP links require a matching call in the script syntax tree. The graph skips non-script text such as Vue templates and ambiguous calls on the same line. Reassigning a variable or exported function can suppress links to its original target.

Overloads, multiple implementations, duplicate routes or several candidate modules can break a chain. Dynamic dispatch, reflection, path aliases and runtime rewrites can also cause missed or incorrect links. Check `stats.unresolved` for failed link attempts and `stats.skipped` for files skipped during parsing. Even with both at zero, verify runtime bindings and tests.

### Scope, privacy and performance

The graph covers Java, JS/JSX, TS/TSX and Vue (inline scripts for calls). It follows the [local scanner’s exclusions](SCAN.md) and ignores Git exclusion rules. Uncommitted, untracked and Git-ignored files may be included. It skips hidden paths, sensitive names, configuration and backup patterns, common dependency and output directories such as `node_modules`, `lib` and `dist`, symlinks, multiply linked files, files over 512 KiB and invalid UTF-8.

Graph analysis runs no project scripts, writes nothing to the input projects, uploads nothing and stores no persistent index. Reports omit source bodies and absolute roots. Relative paths, symbols and routes can still be sensitive. Use trusted clients and check which models or logs receive arguments and results. Review each item before sharing and render diagrams locally.

Every query rebuilds the graph in memory. Lowering the result limit does not narrow the scan. Each repository allows 200,000 directory entries and 32 directory levels. Defaults are 128 MiB read per repository, 80,000 nodes, 150,000 extracted facts and 150,000 edges across the graph. `--full` (MCP `full: true`) raises these to 512 MiB per repository, 260,000 nodes, 600,000 facts and 600,000 edges. Allow more time and memory. Per-file parser limits still apply. Graphs do not support the batch, incremental or resume modes of `team scan`.

If `truncated` is true, check `repositories[].limits`, each repository’s `skipped` count and `stats.indexTruncated`. For scan or index limits, narrow the input directories or consider `--full`. Splitting directories can lose links. For query limits alone, use `--focus` or increase the hop or node limit.

<a id="demo"></a>
## 跨仓示例 · Cross-repository example

按[安装指南](../README.md#install)检出 v2.4.0，用 Node.js 22 在源码根目录执行 `npm ci && npm run build`。使用 macOS 应用时，可将前三步命令里的 `node dist/cli.js` 换成 `/Applications/twig.app/Contents/Resources/twig-cli`，无需源码构建。以下命令在同一 Bash 终端运行，只需临时目录中的四个源码片段，无需启动服务或配置团队令牌。

[Check out v2.4.0](../README.en.md#install) and run `npm ci && npm run build` from the repository root with Node.js 22. For steps 1–3, macOS app users can skip the build and replace `node dist/cli.js` with `/Applications/twig.app/Contents/Resources/twig-cli`. Use the same Bash shell throughout. The four snippets below live in a temporary directory. No running application or team token is required.

```bash
demo=$(mktemp -d) &&
mkdir "$demo/web" "$demo/api" &&
printf '%s\n' "import { quote } from './http.js'" \
  'export function checkout() { return quote() }' > "$demo/web/cart.ts" &&
printf '%s\n' 'export function quote() {' \
  "  return fetch('/sales/quote')" '}' > "$demo/web/http.ts" &&
cat > "$demo/api/Prices.java" <<'JAVA' &&
class Prices {
  Pricing service;
  @GetMapping("/sales/quote")
  public int get() { return service.amount(); }
}
JAVA
cat > "$demo/api/Standard.java" <<'JAVA' &&
interface Pricing { int amount(); }
class Standard implements Pricing {
  public int amount() { return 42; }
}
JAVA
printf '%s\n' "$demo"
```

### 1. 反查计价方法的调用者 · Trace callers of the pricing method

```bash
node dist/cli.js team graph "web=$demo/web" "api=$demo/api" \
  --query Standard.amount --direction upstream --depth 4 --limit 20 --json
```

最长的返回路径如下（简写）。从右向左读就是请求方向。

The longest returned path is shown in short form. Read right to left for request flow.

```text
Standard.amount ← Prices.get ← GET /sales/quote ← quote ← checkout
```

### 2. 按行核对，再从前端正查 · Check the source and trace forward

```bash
for file in "$demo/api/Prices.java" "$demo/web/http.ts" "$demo/web/cart.ts"; do
  printf '%s\n' "$file"
  nl -ba "$file"
done
node dist/cli.js team graph "web=$demo/web" "api=$demo/api" \
  --focus 'web/cart.ts:2#checkout' --direction downstream
```

核对 `Prices.java` 第 4 行的调用及第 3 行的路由，再对照 `http.ts` 第 2 行的 HTTP 方法和路径、`cart.ts` 第 2 行的调用。真实项目还需确认实际注入了哪个 `Pricing` 实现，并测试结账页显示的金额。

Check the call on line 4 and route on line 3 of `Prices.java`, the HTTP method and path on line 2 of `http.ts`, and the call on line 2 of `cart.ts`. In a real project, verify which `Pricing` implementation is injected and test the amount shown at checkout.

### 3. 查看文件依赖 · Inspect file dependencies

```bash
node dist/cli.js team graph "web=$demo/web" "api=$demo/api" \
  --focus api/Standard.java --direction upstream --full --mermaid
```

`--mermaid` 输出流程图纯文本，与 `--json` 互斥。这里应看到 `cart.ts → http.ts → Prices.java → Standard.java`。请从 JSON 复制精确 ID，图中标签可能经过替换。

`--mermaid` prints plain Mermaid text and cannot be combined with `--json`. Expect `cart.ts → http.ts → Prices.java → Standard.java`. Copy exact IDs from JSON because diagram labels may be sanitized.

<a id="stdio"></a>
## 本机 stdio MCP · Local stdio MCP

让客户端在 twig 源码根目录启动 `node dist/cli.js serve`。也可使用 `/Applications/twig.app/Contents/Resources/twig-cli serve`。下例需已构建的源码和随项目安装的 SDK，在同一终端复现第 1 步。工具只接收查询参数，结果在 `structuredContent` 和 JSON 文本中返回。

Launch `node dist/cli.js serve` from the twig checkout as the client’s stdio command. The macOS app also supports `/Applications/twig.app/Contents/Resources/twig-cli serve`. The SDK example below requires the built source checkout. Run it in the same shell to repeat step 1. Pass query arguments only. The tool returns both `structuredContent` and JSON text.

```bash
node --input-type=module - "$demo" <<'JS'
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = process.argv[2];
const client = new Client({ name: "graph-demo", version: "1" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  env: { TWIG_HOME: process.env.TWIG_HOME },
  args: ["dist/cli.js", "serve"]
}));
try {
  const result = await client.callTool({
    name: "code_graph",
    arguments: {
      repos: ["web=" + dir + "/web", "api=" + dir + "/api"],
      query: "Standard.amount", direction: "upstream", depth: 4, limit: 20, full: false
    }
  });
  if (result.isError) throw new Error(result.content[0].text);
  console.log(JSON.stringify(result.structuredContent, null, 2));
} finally {
  await client.close();
}
JS
```
