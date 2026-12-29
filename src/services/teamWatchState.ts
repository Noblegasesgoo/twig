import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { twigHomePath } from "../storage/db.js";
import { checkedPath, readText } from "./dataPaths.js";

export function digestFields(...fields: (string | undefined)[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const cursor = z.string().regex(/^[0-9a-f]{32}$/).nullable();
const schema = z.strictObject({
  cursor,
  git: z.strictObject({
    binding: digest, branchHash: digest, commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  }).optional(),
});

export type Position = z.infer<typeof schema>;

// 状态只包含已确认游标和可选 Git 检查点。每次落盘前检测其他进程是否已推进。
export function checkpoint(identity: string) {
  const directory = checkedPath(join(twigHomePath(), "team-watch"));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = checkedPath(join(directory, identity + ".json"));
  const lock = checkedPath(path + ".lock");
  const read = () => existsSync(path) ? readText(path, 1024) : undefined;
  let previous = read();
  let position: Position | undefined;
  try { position = previous === undefined ? undefined : schema.parse(JSON.parse(previous)); }
  catch { throw new Error("本地同步位置损坏，请核对并备份 " + path); }
  return {
    get position() { return position; },
    save(next: Position) {
      if (!schema.safeParse(next).success) throw new Error("服务返回了无效的同步位置");
      const json = JSON.stringify(next);
      if (json === previous) return;
      let fd: number;
      try { fd = openSync(lock, "wx", 0o600); }
      catch { throw new Error("无法独占写入，请检查并发进程与 " + lock); }
      try {
        try {
          writeFileSync(fd, json);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        if (read() !== previous) throw new Error("同步位置已变化，请为各进程指定不同的 --agent");
        renameSync(lock, path);
        previous = json;
        position = next;
      } finally {
        if (previous !== json) rmSync(lock, { force: true });
      }
    },
  };
}
