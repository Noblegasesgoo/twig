import { execFileSync, spawnSync } from "node:child_process";
import { createHash, hash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Project, QualityEvidence, QualityFingerprint, QualityRunReport } from "../domain/types.js";
import { twigHomePath } from "../storage/db.js";

export function configHash(commands: Record<string, string>, timeout: number): string {
  return createHash("sha256").update(JSON.stringify([Object.entries(commands), timeout])).digest("hex");
}

/** 显式读取 HEAD、索引和实际文件，避免 Git stat 缓存、换行转换和仅看脏文件名的漏报。 */
export function snapshot(project: Project, config: string) {
  const cwd = resolve(project.rootPath);
  const source = createHash("sha256");
  const stamps = createHash("sha256");
  const fingerprint: QualityFingerprint = { config };
  try {
    const options = { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
    const git = (...args: string[]) => new TextDecoder("utf-8", { fatal: true })
      .decode(execFileSync("git", args, { ...options, stdio: ["ignore", "pipe", "pipe"] })).split("\0").filter(Boolean);
    const archive = resolve(cwd, project.archiveRoot);
    const spec = resolve(cwd, project.specFile);
    const home = resolve(twigHomePath());
    const localHome = home.startsWith(cwd + sep);
    const include = (name: string) => {
      const path = resolve(cwd, name);
      if (name === ".twig.json" || name === ".devguard.json") return false;
      if (project.archiveLocation === "project" && (path === spec ||
          (path.startsWith(archive + sep) && name.endsWith(".md")))) return false;
      if (localHome && path.startsWith(home + sep)) return false;
      return true;
    };
    // 配置只按有效命令参与长期比对。执行期间即使改完又恢复，也保守地要求重跑。
    for (const name of [".twig.json", ".devguard.json"]) {
      const st = lstatSync(join(cwd, name), { bigint: true, throwIfNoEntry: false });
      stamps.update(String(st?.ctimeNs)).update("\0");
    }
    const files = new Set<string>();
    const add = (entry: string, kind: "head" | "index" | "other") => {
      const name = kind === "other" ? entry : entry.slice(entry.indexOf("\t") + 1);
      if (!include(name)) return;
      if (kind !== "other") source.update(kind).update(entry).update("\0");
      if (kind !== "head") files.add(name);
    };
    try {
      for (const entry of git("ls-tree", "-rz", "HEAD", "--", ".")) add(entry, "head");
    } catch (error) {
      // 仅未提交的初始分支可省略 HEAD。对象损坏、解码失败等均不能当成空树。
      if ((error as { status?: number }).status !== 128 ||
          spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], options).status !== 1) throw error;
      // 损坏的分支引用也可能返回 1，未提交仓因此比旧流程多一次 Git 调用来排除这种情况。
      git("symbolic-ref", "-q", "HEAD");
    }
    try {
      // Git 用标签区分未跟踪路径和索引记录。去掉标签，保留各冲突阶段的原始字节与顺序。
      for (const row of git("ls-files", "-t", "--stage", "--others", "--exclude-standard", "-z", "--", ".")) {
        if (row.startsWith("? ")) add(row.slice(2), "other");
        else if (/^[HSM] /.test(row)) add(row.slice(2), "index");
        else throw new Error("无法识别 Git 索引条目");
      }
    } catch (error) {
      // 合并输出超过单次缓冲上限时，仍支持原先能分别读取的两个清单。
      if ((error as NodeJS.ErrnoException).code !== "ENOBUFS") throw error;
      for (const entry of git("ls-files", "--stage", "-z", "--", ".")) add(entry, "index");
      for (const name of git("ls-files", "--others", "--exclude-standard", "-z", "--", ".")) add(name, "other");
    }
    // 即使目录已被替换为 Git 忽略的链接，索引仍会列出它的子项。逐级核对，每次快照每个目录只检查一次。
    const checked = new Set([cwd]);
    function checkDirectory(dir: string) {
      if (checked.has(dir)) return;
      const parent = dirname(dir);
      if (parent === dir) throw new Error("源码路径超出项目目录");
      checkDirectory(parent);
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("源码目录为链接");
      checked.add(dir);
    }
    for (const name of [...files].sort()) {
      const path = join(cwd, name);
      checkDirectory(dirname(path));
      const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      source.update(name).update("\0");
      if (!st) {
        source.update("deleted\0");
        continue;
      }
      if (!st.isFile()) throw new Error("无法验证非常规文件");
      const digest = hash("sha256", readFileSync(path), "buffer");
      source.update(String(st.mode & 0o111n)).update("\0").update(digest);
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
