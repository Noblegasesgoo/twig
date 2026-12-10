import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 从本模块所在目录向上查找 twig 的 package.json 并读取版本号。
 *  CLI（dist/cli.js）与 MCP server（dist/mcp/server.js）目录层级不同，向上查找对两者都成立，
 *  保证 --version 与 MCP server 声明的版本和包版本恒一致（不再硬编码）。 */
export function packageVersion(): string {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === "twig" && pkg.version) return pkg.version;
      } catch {
        // 本层无 package.json（或不是 twig 包），继续向上
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // 连入口路径都拿不到时回落默认版本
  }
  return "0.0.0";
}
