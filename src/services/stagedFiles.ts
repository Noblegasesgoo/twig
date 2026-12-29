import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkedPath } from "./dataPaths.js";

/** 临时文件与目标同目录，link 原子发布且绝不替换已有文件。回滚只撤销自己的 inode。 */
export class StagedFiles {
  private dirs: string[] = [];
  private files: { temp: string; target: string; dev: bigint; ino: bigint; linked: boolean }[] = [];

  private mkdir(dir: string) {
    if (existsSync(dir)) return;
    this.mkdir(dirname(dir));
    mkdirSync(dir, { mode: 0o700 });
    this.dirs.push(dir);
  }

  add(target: string, data: Buffer | string, flush = false) {
    target = checkedPath(target);
    this.mkdir(dirname(target));
    const temp = join(dirname(target), ".twig-" + randomUUID());
    try {
      writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush });
      const { dev, ino } = lstatSync(temp, { bigint: true });
      this.files.push({ temp, target, dev, ino, linked: false });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" && existsSync(temp)) unlinkSync(temp);
      throw e;
    }
  }

  identities() {
    return this.files.map(({ target, dev, ino }) => ({ target, dev, ino }));
  }

  publish() {
    for (const file of this.files) {
      linkSync(checkedPath(file.temp), checkedPath(file.target));
      file.linked = true;
      unlinkSync(file.temp);
    }
  }

  rollback() {
    const failed: string[] = [];
    for (const file of this.files.reverse()) {
      for (const path of file.linked ? [file.target, file.temp] : [file.temp]) {
        try {
          const st = lstatSync(checkedPath(path), { bigint: true, throwIfNoEntry: false });
          if (st?.dev === file.dev && st.ino === file.ino) unlinkSync(path);
        } catch { failed.push(path); }
      }
    }
    for (const dir of this.dirs.reverse()) {
      try { rmdirSync(checkedPath(dir)); } catch { /* 保留并发新增内容 */ }
    }
    if (failed.length) throw new Error(`请检查回滚路径：${failed.join(", ")}`);
  }
}
