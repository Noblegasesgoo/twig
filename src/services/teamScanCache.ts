import { closeSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { twigHomePath } from "../storage/db.js";
import { scanCacheStore } from "../storage/repositories.js";
import { checkedPath, pathKey } from "./dataPaths.js";

function privateEntry(st: Stats) {
  return !process.getuid || (st.uid === process.getuid() && !(st.mode & 0o077));
}

function cachePath(roots: string[], identity: string, resume: boolean) {
  if (!/^[0-9a-f]{64}$/.test(identity)) throw new Error();
  const dir = checkedPath(join(twigHomePath(), "team-scan"));
  // 创建缺失的上级前，按路径及文件身份排除仓库内目录（含大小写别名、挂载别名）。
  const inputs = roots.map(root => ({ root, st: lstatSync(root, { bigint: true }) }));
  for (let here = dir; ; here = dirname(here)) {
    const st = lstatSync(here, { bigint: true, throwIfNoEntry: false });
    if (inputs.some(({ root, st: input }) => pathKey(here) === pathKey(root) ||
        (st && st.dev === input.dev && st.ino === input.ino))) throw new Error();
    if (here === dirname(here)) break;
  }

  if (!resume) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = lstatSync(dir, { throwIfNoEntry: false });
  if (!directory && resume) return;
  if (!directory?.isDirectory() || !privateEntry(directory)) throw new Error();

  const file = join(dir, identity + ".sqlite");
  const stat = (suffix: string) => lstatSync(file + suffix, { throwIfNoEntry: false });
  const db = stat("");
  const journal = stat("-journal");
  // SQLite 会自动恢复崩溃遗留的回滚日志。禁止通过任何辅助文件写入其他位置。
  if (stat("-wal") || stat("-shm") || (journal && !db)) throw new Error();
  for (const entry of [db, journal]) {
    if (entry && (!entry.isFile() || entry.nlink !== 1 || !privateEntry(entry))) throw new Error();
  }
  if (!db) {
    if (resume) return;
    closeSync(openSync(file, "wx", 0o600));
  }
  return { file, create: !db };
}

export function openScanCache(roots: string[], identity: string, resume: boolean) {
  let path;
  try { path = cachePath(roots, identity, resume); }
  catch { throw new Error("本地扫描缓存位置不安全或不可访问，请检查目录和权限"); }
  if (!path) throw new Error("没有相同参数的未完成扫描可供续扫");
  return scanCacheStore(path.file, identity, resume, path.create);
}
