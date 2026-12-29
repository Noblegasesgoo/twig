import { Collaboration } from "./collaboration.js";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync, truncateSync } from "node:fs";
import { join, sep } from "node:path";
import { assertFeatureKey, SPEC_UPGRADE_FEATURE_KEY, type HandoffFacts, type HandoffNote, type Project } from "../domain/types.js";
import { schemaVersion, withSnapshot } from "../storage/db.js";
import { Repositories } from "../storage/repositories.js";
import { ArchiveService } from "./archiveService.js";
import { FeatureService, maxSession } from "./featureService.js";
import { captureGit, compareGit, gitSummary, limited } from "./handoffGit.js";
import { HandoffService } from "./handoffService.js";
import { ProjectResolver, readProjectFile } from "./projectResolver.js";
import { QualityService } from "./qualityService.js";
import { parseDecisions } from "./decisionService.js";
import { checkedPath, readText } from "./dataPaths.js";
import { SyncService } from "./syncService.js";

function validate(key: string) {
  if (typeof key !== "string" || key === SPEC_UPGRADE_FEATURE_KEY) throw new Error("需要有效的功能标识");
  assertFeatureKey(key);
}

function decisions(path: string) {
  if (!existsSync(path)) return null;
  return parseDecisions(readText(path)).map(({ seq, title, line }) => ({ seq, title, line }));
}

function capture(repos: Repositories, project: Project, key: string, hours?: number): HandoffFacts {
  const archive = new ArchiveService(project);
  const dir = archive.featureDir(key);
  const specPath = archive.existingSpecPath();
  const state = new FeatureService(repos, project, hours).getState(key);
  const { status, branch, mainSession, dependsOn, blockedBy, onDisk, lock } = state;
  const quality = new QualityService(repos, project);
  const run = quality.latestRun();
  let configured: boolean | null = null;
  try {
    configured = Object.keys(quality.config().commands).length > 0;
  } catch { /* 配置错误与未配置分别显示 */ }
  return {
    spec: { version: repos.latestSpec(project.id)?.version ?? null, path: archive.specPath,
      digest: specPath ? createHash("sha256").update(readFileSync(specPath)).digest("hex") : null },
    feature: { key, status, branch, mainSession, dependsOn, blockedBy, onDisk,
      lock: lock && { sessionId: lock.sessionId, acquiredAt: lock.acquiredAt, stale: lock.stale } },
    git: captureGit(project),
    checklist: existsSync(join(dir, "验收清单.md"))
      ? archive.checklistItems(key).map(i => ({ text: i.text, checked: i.checked, line: i.lineIndex + 1 })) : null,
    decisions: decisions(join(dir, "决策记录.md")),
    quality: { configured, ok: run?.ok ?? null, createdAt: run?.createdAt ?? null,
      evidence: run ? quality.evidence(run.summary) : null },
  };
}

function summary(facts: HandoffFacts) {
  const { feature, checklist, decisions, quality, spec, git } = facts;
  return { spec, feature: { ...feature, dependsOn: limited(feature.dependsOn), blockedBy: limited(feature.blockedBy) },
    quality, git: gitSummary(git),
    open: checklist && limited(checklist.filter(i => !i.checked)),
    decisions: decisions && limited(decisions.slice().reverse(), 5) };
}

export function handoff(repos: Repositories, root: string | undefined, key: string, input: HandoffNote, revision?: string) {
  validate(key);
  const { progress, blockers = "", next, session } = input;
  if ([progress, blockers, next, session ?? ""].some(s => typeof s !== "string" || s.length > 2000) ||
      !progress.trim() || !next.trim()) throw new Error("请填写进展和下一步，各字段须为 2000 字以内文本");
  const note = { progress, blockers, next, session };
  const resolver = new ProjectResolver(repos);
  const project = revision === undefined ? resolver.resolve(root).project : resolver.lookup(root);
  const file = readProjectFile(project);
  if (revision !== undefined && (project.archiveLocation !== file.archiveLocation || project.name !== file.name ||
    project.specFile !== file.specFile || project.archiveRoot !== file.archiveRoot)) throw new Error("登记已变化，请运行 twig doctor");
  const archive = new ArchiveService(project);
  const path = join(archive.featureDir(key), "会话记录.md");
  let undo: (() => void) | undefined;
  try {
    return repos.transaction(() => {
      archive.assertFeatureDir(key);
      const lock = repos.getLock(project.id, key);
      if (session && lock && session !== lock.sessionId) throw new Error(`主处理锁被 ${lock.sessionId} 持有，请只读旁观`);
      if (revision !== undefined) new Collaboration(repos, project).verify(key, session ?? "", revision);
      const report = new HandoffService(repos, project, file.staleLockHours).check();
      const ordered = report.issues.slice().sort((a, b) => Number(a.level === "warn") - Number(b.level === "warn"));
      const gate = { ...report, issues: limited(ordered) };
      if (!gate.ok) return { ok: false as const, gate };
      if (!existsSync(path)) throw new Error("功能尚未建档，请先用 append-session 创建六件套");
      checkedPath(path);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || !realpathSync(path).startsWith(realpathSync(archive.baseDir) + sep)) {
        throw new Error("会话记录不是档案内的独立普通文件");
      }
      const facts = capture(repos, project, key, file.staleLockHours);
      const at = new Date().toISOString();
      const content = [`交接时间：${at}`, `Session：${session || "未填写"}`, `进展：${progress}`,
        `阻塞：${blockers || "未填写"}`, `下一步：${next}`].map(s => "> " + s.replace(/\r?\n/g, "\n> ")).join("\n\n");
      const entry = repos.appendSession(project.id, key, "功能交接", content, at, at, maxSession(path));
      repos.saveHandoff(entry.id, JSON.stringify(note), JSON.stringify(facts));
      const addition = Buffer.from(`\n## S-${entry.seq}：功能交接\n\n${content}\n`);
      // SQLite 提交失败时只撤回自己的尾部，保留已有历史和其他进程的追加。
      undo = () => {
        const tail = readFileSync(path).subarray(stat.size);
        if (tail.length && addition.subarray(0, tail.length).equals(tail)) truncateSync(path, stat.size);
      };
      appendFileSync(path, addition);
      new SyncService(repos, project).recordFile(path);
      return { ok: true as const, gate, key, seq: entry.seq, at, path, note, baseline: summary(facts),
        needsStaging: project.archiveLocation === "project" && archive.isGitRepo() };
    });
  } catch (error) {
    undo?.();
    throw error;
  }
}

// 同文重复项先抵消相同状态，再把余量配对，避免插入或重排导致整表误报。
function checklistChanges(before: HandoffFacts["checklist"], now: HandoffFacts["checklist"]) {
  if (!before || !now) return null;
  const counts = new Map<string, number[]>();
  for (const i of before) {
    const pair = counts.get(i.text) ?? [0, 0];
    pair[Number(i.checked)]++;
    counts.set(i.text, pair);
  }
  const remaining = now.filter(i => {
    const pair = counts.get(i.text);
    if (!pair?.[Number(i.checked)]) return true;
    pair[Number(i.checked)]--;
    return false;
  });
  const added: typeof now = [], checked: typeof now = [], reopened: typeof now = [];
  for (const i of remaining) {
    const pair = counts.get(i.text);
    if (pair?.[Number(!i.checked)]) {
      pair[Number(!i.checked)]--;
      (i.checked ? checked : reopened).push(i);
    } else added.push(i);
  }
  const removed = [...counts.values()].reduce((n, [a, b]) => n + a + b, 0);
  return { added: limited(added), checked: limited(checked), reopened: limited(reopened), removed };
}

function compare(project: Project, before: HandoffFacts, now: HandoffFacts) {
  const git = compareGit(project, before.git, now.git);
  const checklist = checklistChanges(before.checklist, now.checklist);
  const prior = new Set(before.decisions?.map(d => d.seq));
  const decisions = before.decisions && now.decisions && limited(now.decisions.filter(d => !prior.has(d.seq)));
  const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const specChanged = changed(before.spec, now.spec);
  const featureChanged = changed(before.feature, now.feature);
  const qualityChanged = changed(before.quality, now.quality);
  const any = !!(git.commits?.items.length || git.files?.items.length || checklist?.added.items.length ||
    checklist?.checked.items.length || checklist?.reopened.items.length || checklist?.removed ||
    decisions?.items.length || specChanged || featureChanged || qualityChanged);
  const incomplete = !!git.reason || !checklist || !decisions || !now.spec.digest || !now.spec.version;
  return { git, checklist, decisions, specChanged, featureChanged, qualityChanged,
    state: any ? "changed" : incomplete ? "unknown" : "unchanged" };
}

function read(repos: Repositories, root: string | undefined, key: string, legacy = false) {
  const project = new ProjectResolver(repos).lookup(root);
  const file = readProjectFile(project);
  const warnings: string[] = [];
  if (file.archiveLocation !== project.archiveLocation || file.archiveRoot !== project.archiveRoot ||
      file.specFile !== project.specFile || file.name !== project.name) {
    warnings.push("配置与登记不一致，按登记位置读取，请用 twig doctor 核对");
  }
  const archive = new ArchiveService(project);
  const directory = archive.featureDir(key);
  const facts = capture(repos, project, key, file.staleLockHours);
  if (!facts.spec.digest || !facts.spec.version) warnings.push("规范文件或登记版本缺失，请核对");
  if (!facts.checklist || !facts.decisions) warnings.push("验收清单或决策记录缺失，相关差异未知");
  if (!existsSync(join(directory, "会话记录.md"))) warnings.push("会话档案缺失，请核对本地库与档案");
  if (facts.git.problem) warnings.push(facts.git.problem);
  if (facts.quality.configured === null) warnings.push("质量配置无效，请用 twig doctor 检查");
  const row = legacy ? undefined : repos.latestHandoff(project.id, key);
  const latest = repos.latestSession(project.id, key);
  const result = {
    project: { name: project.name, root: project.rootPath, archiveLocation: project.archiveLocation },
    directory, current: summary(facts), warnings,
    latestSession: latest && latest.seq !== row?.seq ? { seq: latest.seq, title: latest.title.slice(0, 160) } : null,
  };
  if (row) {
    try {
      const note: HandoffNote = JSON.parse(row.note);
      const before: HandoffFacts = JSON.parse(row.facts);
      if (before.feature.key !== key || typeof note.progress !== "string" || typeof note.next !== "string") {
        throw new Error("基线不匹配");
      }
      const changes = compare(project, before, facts);
      if (!changes.checklist || !changes.decisions) warnings.push("交接或当前档案数据不足，部分差异未知");
      return { ...result, last: { seq: row.seq, at: row.at, note, baseline: summary(before) }, changes };
    } catch {
      warnings.push("交接基线损坏或不完整，无法比较");
    }
  } else warnings.push(legacy ? "旧库无交接基线，未迁移" : "该功能还没有成功交接，暂无比较基线");
  return { ...result, last: null, changes: null };
}

export function resume(root: string | undefined, key: string, active?: Repositories) {
  validate(key);
  if (active) return active.read(() => read(active, root, key, active.version === 6));
  return withSnapshot((db, version) => {
    if (version > schemaVersion || version < 6) {
      throw new Error(`数据库 v${version} 无法只读恢复，请运行 twig doctor 核对版本（未迁移）`);
    }
    return read(new Repositories(db), root, key, version === 6);
  });
}
