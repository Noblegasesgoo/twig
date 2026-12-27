import { hash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withTeamBackup } from "../storage/repositories.js";
import { checkedPath, pathKey } from "./dataPaths.js";
import { unpack } from "./teamVault.js";

const folders = ["records", "memories", "tasks", "invitations", "audit"];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const manifest = "manifest.json";
const maxDb = 512 * 1024 * 1024;
const maxManifest = 64 * 1024 * 1024;
const maxRecord = 4 * 1024 * 1024;
const warning = "备份包含明文记录和凭据摘要，请加密保管。集成主密钥需单独保存。恢复后先核对权限并轮换凭据。";

class BackupError extends Error {}

function requireValid(ok: unknown, message = "团队备份校验失败，请核对库、档案、清单与摘要"): asserts ok {
  if (!ok) throw new BackupError(message);
}

function directory(path: string) {
  requireValid(path.trim() && !path.split(/[\\/]/).includes(".."), "请使用不含上级跳转的有效目录");
  return checkedPath(path);
}

function stat(path: string) {
  return lstatSync(checkedPath(path), { bigint: true, throwIfNoEntry: false });
}

function directoryGuard(path: string) {
  const dir = stat(path);
  requireValid(dir && dir.isDirectory());
  return () => {
    const now = stat(path);
    return now?.dev === dir.dev && now.ino === dir.ino;
  };
}

function read<T>(file: string, limit: number, use: (fd: number) => T): T {
  const before = stat(file);
  requireValid(before && before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= limit,
    "团队文件缺失、过大或不是独立普通文件");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stable = (current: typeof before | undefined) => current?.dev === before.dev && current.ino === before.ino &&
      current.ctimeNs === before.ctimeNs && current.size === before.size;
    requireValid(stable(fstatSync(fd, { bigint: true })));
    const result = use(fd);
    requireValid(stable(stat(file)), "团队文件正在变化，请停服后重试");
    return result;
  } finally { closeSync(fd); }
}

function checkLayout(root: string, backup: boolean) {
  const names = readdirSync(root);
  requireValid(names.includes("team.db") && names.includes(manifest) === backup &&
    !names.some(name => name.startsWith("team.db-")), "请使用完整且正常停服的 SQLite 团队库或相应备份，勿删除日志");
  if (backup) requireValid(names.every(name => [manifest, "team.db", ...folders].includes(name)));
  let count = 0;
  for (const folder of folders) {
    const path = join(root, folder);
    const dir = stat(path);
    if (!dir) continue;
    requireValid(dir.isDirectory());
    const files = readdirSync(path);
    requireValid(files.every(file => file.endsWith(".json") && uuid.test(file.slice(0, -5))));
    count += files.length;
  }
  return count;
}

function snapshot(root: string, creating: boolean, stage?: string, pin?: string) {
  const expected = creating ? undefined : read(join(root, manifest), maxManifest, fd => readFileSync(fd));
  if (pin !== undefined) requireValid(expected && hash("sha256", expected) === pin, "清单 SHA-256 不匹配");
  const db = join(root, "team.db");
  const write = (path: string, bytes: Buffer) => {
    if (stage) writeFileSync(checkedPath(join(stage, path)), bytes, { mode: 0o600, flag: "wx", flush: true });
  };
  return read(db, maxDb, fd => {
    const header = Buffer.alloc(100);
    requireValid(readSync(fd, header, 0, header.length, 0) === header.length &&
      header.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")) && header[18] === 1 && header[19] === 1,
      "仅支持正常停服的 SQLite 团队库（非 WAL）");
    const size = fstatSync(fd).size;
    const pageSize = header.readUInt16BE(16);
    requireValid((pageSize === 1 ? 65536 : pageSize) * header.readUInt32BE(28) === size);
    checkLayout(root, !creating);
    const source = creating ? db : readFileSync(fd);
    const digest = Buffer.isBuffer(source) ? hash("sha256", source) : undefined;
    // 完整性检查前先比对原始字节，避免把与清单不符的镜像交给 SQLite。
    if (expected) requireValid(JSON.parse(expected.toString("utf8"))?.files?.[0]?.sha256 === digest);
    return withTeamBackup(source, (bytes, archives, integrations) => {
      requireValid(bytes.length === size);
      const files = [{ path: "team.db", bytes: size, sha256: digest ?? hash("sha256", bytes) }];
      write("team.db", bytes);
      let credentials = 0;
      for (const { id, payload, revision } of integrations) {
        const { item, sealed } = unpack(payload);
        requireValid(item.id === id && item.revision === revision);
        if (sealed !== null) {
          const raw = Buffer.from(sealed, "base64url");
          requireValid(raw.length > 28 && raw.toString("base64url") === sealed);
          credentials++;
        }
      }
      // 清单从库中重新推导，绝不使用外部清单中的路径拼接文件名。
      let previous = "";
      for (const { folder, id, expected: record } of archives) {
        requireValid(folders.includes(folder) && typeof id === "string" && uuid.test(id));
        const path = folder + "/" + id + ".json";
        const data = read(join(root, path), maxRecord, fd => readFileSync(fd));
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
        const parsed = JSON.parse(text);
        requireValid(JSON.stringify(parsed) + "\n" === text && isDeepStrictEqual(parsed, record),
          "团队档案与数据库内容不一致");
        if (stage && previous !== folder) mkdirSync(join(stage, folder), { mode: 0o700 });
        previous = folder;
        write(path, data);
        files.push({ path, bytes: data.length, sha256: hash("sha256", data) });
      }
      requireValid(files.length - 1 === checkLayout(root, !creating), "团队档案与数据库数量不一致");
      const data = Buffer.from(JSON.stringify({ format: "twig-team/1", backend: "sqlite", schema: 7, files }) + "\n");
      requireValid(data.length <= maxManifest && (!expected || expected.equals(data)));
      if (creating) write(manifest, data);
      return { backend: "sqlite", schema: 7, archives: files.length - 1, credentials,
        sha256: hash("sha256", data), warning };
    });
  });
}

function run(action: "backup" | "verify" | "restore", input: string, output?: string,
  { dryRun = false, sha256 }: { dryRun?: boolean; sha256?: string } = {}) {
  if (process.env.TWIG_TEAM_DATABASE_URL !== undefined || process.env.TWIG_TEAM_DATABASE_URL_FILE !== undefined) {
    throw new BackupError("外部团队库须停服后使用 pg_dump 或 mysqldump 并配套保存档案，详见 docs/TEAM-BACKUP.md");
  }
  try {
    const source = directory(input);
    if (action === "verify") return { action, ...snapshot(source, false, undefined, sha256) };
    const target = directory(output!);
    requireValid(!stat(target) && stat(dirname(target))?.isDirectory() &&
      !pathKey(target).startsWith(pathKey(source + sep)), "目标须为已存在父目录下的全新目录，且不能位于源目录中");
    if (dryRun) return { action, dryRun, ...snapshot(source, false, undefined, sha256) };

    // 先在同一文件系统完成全部校验及写入。以独占 mkdir 认领目标，避免 rename 覆盖已有空目录。
    const sameParent = directoryGuard(dirname(target));
    const stage = mkdtempSync(join(dirname(target), ".twig-team-"));
    const sameStage = directoryGuard(stage);
    try {
      const result = snapshot(source, action === "backup", stage, sha256);
      requireValid(sameParent() && sameStage());
      mkdirSync(checkedPath(target), { mode: 0o700 });
      const reserved = directoryGuard(target);
      try { renameSync(stage, target); }
      catch (error) {
        try { if (reserved()) rmdirSync(checkedPath(target)); } catch { /* 保留并发写入 */ }
        throw error;
      }
      return { action, dryRun, ...result };
    } catch (error) {
      if (sameStage()) rmSync(checkedPath(stage), { force: true, recursive: true });
      throw error;
    }
  } catch (error) {
    if (error instanceof BackupError) throw error;
    // 不回显文件系统路径、SQLite 报错、JSON 内容或凭据。
    throw new BackupError("团队备份操作失败，请检查停服状态、SQLite v7 结构、文件完整性、路径和权限");
  }
}

export const backupTeam = (home: string, output: string) => run("backup", home, output);
export const verifyTeamBackup = (input: string, sha256?: string) => run("verify", input, undefined, { sha256 });
export const restoreTeam = (input: string, home: string, opts?: { dryRun?: boolean; sha256?: string }) =>
  run("restore", input, home, opts);
