import { readFileSync, statSync } from "node:fs";

/**
 * SQLite 即使以 readonly 打开 WAL 库也可能创建或更新共享内存文件。
 * 仅在内存副本上按 WAL 格式校验帧，应用至最后一个完整提交。遇到不稳定输入拒绝推测。
 * https://sqlite.org/fileformat2.html#walformat
 */
export function snapshotBytes(file: string): Buffer {
  const stamp = (path: string) => {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.ino}:${stat.size}:${stat.ctimeNs}`;
  };
  const check = () => {
    if (statSync(file + "-journal", { throwIfNoEntry: false })?.size) {
      throw new Error("存在回滚日志，请正常关闭其它 twig 进程后重试，勿删除日志");
    }
    return [stamp(file), stamp(file + "-wal")] as const;
  };
  const [main, log] = check();
  const bytes = readFileSync(file);
  const wal = log ? readFileSync(file + "-wal") : null;
  const [after, afterLog] = check();
  if (main !== after || log !== afterLog) throw new Error("数据库正在变化，请稍后重试");
  if (bytes.length < 100 || bytes.toString("ascii", 0, 16) !== "SQLite format 3\0") {
    throw new Error("数据库文件损坏，请从备份恢复");
  }
  const result = wal?.length ? applyWal(bytes, wal) : bytes;
  // deserialize 只接受 rollback 格式。仅更改内存副本的文件格式标记。
  if (result[18] === 2 && result[19] === 2) result[18] = result[19] = 1;
  return result;
}

function applyWal(db: Buffer, wal: Buffer): Buffer {
  const invalid = () => new Error("无法验证 WAL，请正常关闭其它 twig 进程后重试，勿删除日志");
  if (wal.length < 32 || db[18] !== 2 || wal.readUInt32BE(4) !== 3007000) throw invalid();
  const magic = wal.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) throw invalid();
  const page = wal.readUInt32BE(8);
  const size = db.readUInt16BE(16);
  if (page < 512 || page > 65536 || page !== (size === 1 ? 65536 : size) || page % 8) throw invalid();
  const word = magic & 1 ? (i: number) => wal.readUInt32BE(i) : (i: number) => wal.readUInt32LE(i);
  let a = 0, b = 0;
  function sum(start: number, length: number) {
    for (let i = start; i < start + length; i += 8) {
      a = (a + word(i) + b) >>> 0;
      b = (b + word(i + 4) + a) >>> 0;
    }
  }
  function verify(at: number) {
    if (a !== wal.readUInt32BE(at) || b !== wal.readUInt32BE(at + 4)) throw invalid();
  }
  sum(0, 24);
  verify(24);
  const frame = page + 24;
  let last = 0, length = 0;
  for (let pos = 32; pos < wal.length; pos += frame) {
    if (pos + frame > wal.length) throw invalid();
    if (!wal.subarray(16, 24).equals(wal.subarray(pos + 8, pos + 16))) break; // 上一轮日志尾部
    sum(pos, 8);
    sum(pos + 24, page);
    verify(pos + 16);
    const pages = wal.readUInt32BE(pos + 4);
    if (pages) {
      last = pos;
      length = pages * page;
    }
  }
  if (!last) return db;
  if (length > db.length + wal.length) throw invalid();
  const result = Buffer.alloc(length);
  db.copy(result);
  for (let pos = 32; pos <= last; pos += frame) {
    const offset = (wal.readUInt32BE(pos) - 1) * page;
    if (offset < 0) throw invalid();
    if (offset < length) wal.copy(result, offset, pos + 24, pos + frame);
  }
  return result;
}
