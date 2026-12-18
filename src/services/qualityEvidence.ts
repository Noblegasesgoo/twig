import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Project, QualityEvidence, QualityFingerprint, QualityRunReport } from "../domain/types.js";
import { twigHomePath } from "../storage/db.js";

export function configHash(commands: Record<string, string>, timeout: number): string {
  return createHash("sha256").update(JSON.stringify([Object.entries(commands), timeout])).digest("hex");
}

/** 显式读取 HEAD、索引和实际文件，避免 Git stat 缓存、换行转换和仅看脏文件名的漏报。 */
export function snapshot(project: Project, config: string) {
  const cwd = project.rootPath;
  const source = createHash("sha256");
  const stamps = createHash("sha256");
  const fingerprint: QualityFingerprint = { config };
  try {
    const options = { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
    const git = (...args: string[]) => new TextDecoder("utf-8", { fatal: true })
      .decode(execFileSync("git", args, { ...options, stdio: ["ignore", "pipe", "pipe"] })).split("\0").filter(Boolean);
    const archive = resolve(cwd, project.archiveRoot);
    const home = resolve(twigHomePath());
    const include = (name: string) => {
      const path = resolve(cwd, name);
      if (name === ".twig.json" || name === ".devguard.json") return false;
      if (path === resolve(cwd, project.specFile)) return false;
      if (path.startsWith(archive + sep) && name.endsWith(".md")) return false;
      if (home.startsWith(cwd + sep) && path.startsWith(home + sep)) return false;
      return true;
    };
    // 配置只按有效命令参与长期比对。执行期间即使改完又恢复，也保守地要求重跑。
    for (const name of [".twig.json", ".devguard.json"]) {
      const st = lstatSync(join(cwd, name), { bigint: true, throwIfNoEntry: false });
      stamps.update(String(st?.ctimeNs)).update("\0");
    }
    const files = new Set<string>();
    const addTree = (entries: string[], index: boolean) => {
      for (const entry of entries) {
        const name = entry.slice(entry.indexOf("\t") + 1);
        if (!include(name)) continue;
        source.update(index ? "index" : "head").update(entry).update("\0");
        if (index) files.add(name);
      }
    };
    const head = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], options);
    if (head.status === 0) addTree(git("ls-tree", "-rz", "HEAD", "--", "."), false);
    else if (head.status !== 1) throw new Error("Git 不可用");
    addTree(git("ls-files", "--stage", "-z", "--", "."), true);
    for (const path of git("ls-files", "--others", "--exclude-standard", "-z", "--", ".")) {
      if (include(path)) files.add(path);
    }
    for (const name of [...files].sort()) {
      const path = join(cwd, name);
      const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      source.update(name).update("\0");
      if (!st) {
        source.update("deleted\0");
        continue;
      }
      if (!st.isFile()) throw new Error("无法验证非常规文件");
      const hash = createHash("sha256").update(readFileSync(path)).digest();
      source.update(String(st.mode & 0o111n)).update("\0").update(hash);
      stamps.update(String(st.ctimeNs)).update("\0");
    }
    fingerprint.source = source.digest("hex");
  } catch {
    fingerprint.problem = "无法完整读取 Git 源码快照（检查仓库、文件权限、链接或子模块）";
  }
  return { fingerprint, stamps: stamps.digest("hex") };
}

export function assess(report: QualityRunReport, now: QualityFingerprint): QualityEvidence {
  const unknown = (reason: string): QualityEvidence => ({
    state: "unknown", message: `质量证据无法判定：${reason}，请检查后重跑 twig run-quality`,
  });
  const stale = (reason: string): QualityEvidence => ({
    state: "stale", message: `质量证据已过期：${reason}，请重跑 twig run-quality`,
  });
  if (!report?.results?.length) return unknown("历史摘要缺失");
  for (const result of report.results) {
    const fp = result.fingerprint;
    if (!fp?.config) return unknown("旧记录缺少指纹");
    if (fp.config !== now.config) return stale("质量命令配置已变更");
    if (fp.problem || now.problem || !fp.source || !now.source) {
      return unknown(fp.problem ?? now.problem ?? "缺少源码指纹");
    }
    if (fp.source !== now.source) return stale(`${result.name} 执行后的源码或暂存内容已变更`);
  }
  return { state: "current", message: "质量证据仍有效（源码与命令配置一致）" };
}
