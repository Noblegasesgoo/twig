import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const [file, ...extra] = process.argv.slice(2);
if (!file?.trim() || extra.length) {
  console.error("用法 npm run team:keygen -- /path/outside/repo/master.key");
  process.exitCode = 1;
} else {
  try {
    writeFileSync(resolve(file), randomBytes(32).toString("base64url") + "\n", { mode: 0o600, flag: "wx" });
    console.log("已创建主密钥。请单独备份，并将 TWIG_TEAM_MASTER_KEY_FILE 指向这个文件。");
  } catch {
    console.error("未能创建主密钥。请检查父目录权限或选择一个未使用的文件路径。");
    process.exitCode = 1;
  }
}
