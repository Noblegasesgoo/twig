import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { schemaVersion, withSnapshot } from "../storage/db.js";
import { Repositories } from "../storage/repositories.js";

export function pathKey(path: string) {
  return path.normalize("NFC").toLowerCase();
}

export function relativeName(name: string) {
  const parts = name.split("/");
  if (parts.length > 64 || parts.some(p => !p || /[\\:\x00-\x1f]|[. ]$/.test(p) ||
      /^(?:\.git.*|\.env.*|\.ssh|\.agents|\.claude|\.cursor|\.codex|\.vscode|\.cache|node_modules|AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.twig\.json|\.devguard\.json)$/i.test(p))) {
    throw new Error(`非法档案路径：${name}`);
  }
  return name;
}

/** 拒绝每一级链接（包括悬空链接）。macOS 的系统临时目录别名先归一化。 */
export function checkedPath(path: string) {
  let full = resolve(path);
  if (process.platform === "darwin") full = full.replace(/^\/(tmp|var)(?=\/|$)/, p => realpathSync(p));
  let here = parse(full).root;
  for (const part of full.slice(here.length).split(sep)) {
    here = join(here, part);
    const st = lstatSync(here, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new Error(`拒绝链接：${here}`);
    if (st && here !== full && !st.isDirectory()) throw new Error(`目录冲突：${here}`);
  }
  return full;
}

export const maxBytes = 64 * 1024 * 1024;

export function readText(path: string, limit = maxBytes) {
  const file = checkedPath(path);
  const st = lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > limit) throw new Error(`文件过大、链接或非常规文件：${file}`);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
}

export function snapshotRead<T>(fn: (repos: Repositories) => T) {
  return withSnapshot((db, version) => {
    if (version !== schemaVersion) throw new Error(`数据库版本不兼容：v${version}`);
    return fn(new Repositories(db));
  });
}
