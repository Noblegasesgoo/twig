import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, readlinkSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DirtyFile, GitSnapshot, Project } from "../domain/types.js";
import { twigHomePath } from "../storage/db.js";

export function limited<T>(items: T[], count = 12) {
  return { items: items.slice(0, count), omitted: Math.max(0, items.length - count) };
}

function git(project: Project, ...args: string[]) {
  const bytes = execFileSync("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args], {
    cwd: project.rootPath, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  return new TextDecoder("utf8", { fatal: true }).decode(bytes);
}

// 会话是交接输出。即使稍后单独暂存，也不计入工作区变化。
function include(project: Project, name: string) {
  const path = resolve(project.rootPath, name);
  const home = resolve(twigHomePath());
  if (home.startsWith(project.rootPath + sep) && path.startsWith(home + sep)) return false;
  const features = resolve(project.rootPath, project.archiveRoot, "features");
  return project.archiveLocation !== "project" || !path.startsWith(features + sep) || !path.endsWith(sep + "会话记录.md");
}

// 提交与净变化使用相同的项目范围。档案目录名中的通配符按字面量处理。
function historyPaths(project: Project) {
  const paths = ["--", "."];
  const root = project.rootPath;
  const local = (path: string) => relative(root, path).split(sep).join("/");
  const home = resolve(twigHomePath());
  if (home.startsWith(root + sep)) paths.push(":(exclude,literal)" + local(home));
  if (project.archiveLocation === "project") {
    const features = local(resolve(root, project.archiveRoot, "features")).replace(/[\\*?[]/g, "\\$&");
    paths.push(":(exclude,glob)" + features + "/**/会话记录.md");
  }
  return paths;
}

function fingerprint(path: string, metadata: string) {
  const hash = createHash("sha256").update(metadata).update("\0");
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isFile()) {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let size;
      while ((size = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, size));
    } finally {
      closeSync(fd);
    }
  } else if (st?.isSymbolicLink()) hash.update(readlinkSync(path, { encoding: "buffer" }));
  else if (st) throw new Error("非常规文件");
  return hash.digest("hex");
}

export function captureGit(project: Project): GitSnapshot {
  const result: GitSnapshot = { branch: null, head: null, dirty: [] };
  try {
    const prefix = git(project, "rev-parse", "--show-prefix").replace(/\n$/, "");
    const rows = git(project, "status", "--porcelain=v2", "--branch", "--no-renames", "-z",
      "--untracked-files=all", "--", ".").split("\0").filter(Boolean);
    for (const row of rows) {
      if (row.startsWith("# branch.head ")) {
        const branch = row.slice(14);
        result.branch = branch === "(detached)" ? null : branch;
      } else if (row.startsWith("# branch.oid ")) {
        const oid = row.slice(13);
        result.head = oid === "(initial)" ? null : oid;
      } else if (!row.startsWith("# ")) {
        // v2 普通项含索引 blob 和模式。按固定字段数切分，路径可含空格、换行。
        const untracked = row.startsWith("? ");
        if (!untracked && !row.startsWith("1 ")) throw new Error("无法解析冲突");
        const metadata = row.split(" ", untracked ? 1 : 8).join(" ");
        const raw = row.slice(metadata.length + 1);
        if (!raw.startsWith(prefix)) throw new Error("项目路径不匹配");
        const path = raw.slice(prefix.length);
        if (!include(project, path)) continue;
        const staged = untracked || row[2] === "." ? null : row[2];
        const unstaged = untracked || row[3] === "." ? null : row[3];
        result.dirty.push({ path, staged, unstaged, untracked, deleted: staged === "D" || unstaged === "D",
          fingerprint: fingerprint(join(project.rootPath, path), metadata) });
      }
    }
  } catch {
    result.dirty = [];
    result.problem = "非 Git 或工作区无法完整读取（检查路径、权限、冲突或子模块），无法比较 Git";
  }
  return result;
}

function visible({ path, staged, unstaged, untracked, deleted }: DirtyFile) {
  return { path, staged, unstaged, untracked, deleted };
}

export function gitSummary(snapshot: GitSnapshot) {
  return { branch: snapshot.branch, head: snapshot.head, problem: snapshot.problem,
    dirty: limited(snapshot.dirty.map(visible)) };
}

export function compareGit(project: Project, before: GitSnapshot, now: GitSnapshot) {
  const unavailable = (reason: string) => ({ reason, commits: null, committed: null, files: null });
  if (before.problem || now.problem) return unavailable(before.problem || now.problem!);
  if (before.branch !== now.branch) return unavailable("分支切换，无法归因期间 Git 变化");
  let commits = limited<string>([]);
  const committed: { path: string; status: string }[] = [];
  if (before.head !== now.head) {
    if (!before.head || !now.head) return unavailable("缺少可比的 HEAD，无法验证提交历史");
    const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
    if (!oid.test(before.head) || !oid.test(now.head)) return unavailable("HEAD 格式无效");
    try {
      git(project, "merge-base", "--is-ancestor", before.head, now.head);
      const range = before.head + ".." + now.head;
      const paths = historyPaths(project);
      const count = Number(git(project, "rev-list", "--count", range, ...paths));
      const items = git(project, "rev-list", "-12", range, ...paths).split("\n").filter(Boolean);
      commits = { items, omitted: count - items.length };
      const fields = git(project, "diff", "--no-ext-diff", "--no-textconv", "--relative", "--no-renames",
        "--name-status", "-z", before.head, now.head, ...paths).split("\0");
      for (let i = 0; i + 1 < fields.length; i += 2) {
        if (include(project, fields[i + 1])) committed.push({ path: fields[i + 1], status: fields[i] });
      }
    } catch {
      return unavailable("提交历史被改写、对象缺失或范围过大，无法验证 Git 差异");
    }
  }
  // 删除后在原路径重建时，Git 同时返回索引删除项与未跟踪项。
  const old = new Map<string, DirtyFile[]>();
  for (const f of before.dirty) {
    if (!resolve(project.rootPath, f.path).startsWith(project.rootPath + sep)) return unavailable("基线路径无效");
    old.set(f.path, [...old.get(f.path) ?? [], f]);
  }
  const files = [];
  for (const f of now.dirty) {
    const samePath = old.get(f.path);
    const previous = samePath?.splice(Math.max(0, samePath.findIndex(i => i.untracked === f.untracked)), 1)[0];
    if (previous?.fingerprint !== f.fingerprint) {
      files.push({ ...visible(f), change: previous ? "modified" : "new" });
    }
  }
  for (const f of [...old.values()].flat()) {
    files.push({ path: f.path, staged: null, unstaged: null, untracked: false,
      deleted: !lstatSync(join(project.rootPath, f.path), { throwIfNoEntry: false }), change: "no-longer-dirty" });
  }
  return { reason: null, commits, committed: limited(committed), files: limited(files) };
}
