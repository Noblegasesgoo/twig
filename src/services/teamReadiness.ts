import { accessSync, constants, lstatSync, statfsSync } from "node:fs";
import { join } from "node:path";
import type { TeamRepositories } from "../storage/repositories.js";
import { checkedPath } from "./dataPaths.js";

type Identity = { dev: bigint; ino: bigint };
export type TeamStorageIdentity = { directory: Identity; database?: Identity };

// An open SQLite connection may keep serving the old inode after the mount or database is replaced.
function accessible(path: string, type: "file" | "dir", expected?: Identity) {
  const st = lstatSync(checkedPath(path), { bigint: true, throwIfNoEntry: false });
  if (!st) return !expected;
  if (expected && (st.dev !== expected.dev || st.ino !== expected.ino)) return false;
  if (type === "file" ? !st.isFile() || st.nlink !== 1n || !st.size : !st.isDirectory()) return false;
  accessSync(path, constants.R_OK | constants.W_OK | (type === "dir" ? constants.X_OK : 0));
  return true;
}

export function requireTeamStorage(dir: string, original: TeamStorageIdentity) {
  if (!accessible(dir, "dir", original.directory) ||
      (original.database && !accessible(join(dir, "team.db"), "file", original.database))) {
    throw new Error("团队数据目录或数据库已被替换");
  }
}

/** Live, read-only checks. No directory creation, archive listing, test writes or raw errors. */
export function teamReadiness(repos: TeamRepositories, dir: string, original: TeamStorageIdentity) {
  const backend = repos.storageKind();
  function check(id: "database" | "directory" | "archives", label: string, fix: string, probe: () => boolean) {
    let pass = false;
    try { pass = probe(); } catch { /* Even admin responses must not expose driver or filesystem errors. */ }
    return { id, label, status: pass ? "pass" as const : "fail" as const, advice: pass ? "" : fix };
  }
  const checks = [
    check("database", "团队数据库", backend === "sqlite"
      ? "核对原库文件、读写权限和版本。若文件缺失或被替换，请停服并核验备份，避免创建空库。"
      : "核对数据库连通性、证书、账号权限与表版本。恢复原库后重试，勿重新初始化。",
    () => (backend !== "sqlite" || !!original.database && accessible(join(dir, "team.db"), "file", original.database)) && repos.checkStorage()),
    check("directory", "团队数据目录", "核对原数据卷挂载、剩余空间和服务账户的读写与进入权限，排除符号链接。", () => {
      if (!accessible(dir, "dir", original.directory)) return false;
      const { blocks, bavail, files, ffree } = statfsSync(dir);
      return (!blocks || bavail > 0) && (!files || ffree > 0);
    }),
    check("archives", "追加档案目录", "检查已有档案目录的权限、同名文件和符号链接。先备份，切勿直接删除档案。",
      () => ["records", "memories", "tasks", "invitations", "audit"].every(name =>
        accessible(join(dir, name), "dir"))),
  ];
  return { ready: checks.every(row => row.status === "pass"), backend, checkedAt: new Date().toISOString(), checks };
}
