import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { assertFeatureKey, resolveStaleLockHours, SIX_FILES, SPEC_UPGRADE_FEATURE_KEY, type Project } from "../domain/types.js";
import { schemaVersion, twigHomePath, withSnapshot } from "../storage/db.js";
import { Repositories } from "../storage/repositories.js";
import { archiveDir, oldArchiveDirs, planArchiveMigration } from "./archivePaths.js";
import { ArchiveService } from "./archiveService.js";
import { lockTimestamp } from "./featureService.js";
import { HookService } from "./hookService.js";
import { pendingConflicts } from "./merge3.js";
import { configuredProject, ProjectResolver, readProjectFile } from "./projectResolver.js";
import { qualityConfig } from "./qualityService.js";

export function doctor(root: string) {
  const lines: string[] = [];
  let ok = true;
  const fail = (msg: string) => { ok = false; lines.push(`[FAIL] ${msg}`); };
  const warn = (msg: string) => lines.push(`[WARN] ${msg}`);
  const info = (msg: string) => lines.push(`[OK] ${msg}`);
  let registered: Project | undefined;
  let locks: ReturnType<Repositories["listLocks"]> | undefined;
  const path = join(twigHomePath(), "twig.db");
  try {
    withSnapshot((db, version) => {
      const repos = new Repositories(db);
      repos.checkIntegrity();
      if (version !== schemaVersion) {
        fail(`数据库 ${path} v${version}（需要 v${schemaVersion}），请备份后${version < schemaVersion ? "核对配置并用 twig init 迁移" : "更新 twig"}`);
        return;
      }
      info(`数据库可读 ${path} v${version}`);
      try {
        registered = new ProjectResolver(repos).lookup(root);
      } catch (e) {
        fail(`项目未初始化：${e}，请检查目录后运行 twig init`);
        return;
      }
      info(`已登记 ${registered.name}（${registered.rootPath}）`);
      locks = repos.listLocks(registered.id);
      try {
        const file = readProjectFile(registered);
        const next = configuredProject(registered, file);
        if (next.name !== registered.name || next.archiveRoot !== registered.archiveRoot || next.specFile !== registered.specFile) {
          warn(`配置与登记不同，原档案：${archiveDir(registered)}，原规范：${new ArchiveService(registered).specPath}，请核对后运行 twig init`);
        }
        const other = { ...next, archiveLocation: next.archiveLocation === "twig" ? "project" as const : "twig" as const };
        if (registered.archiveLocation !== next.archiveLocation) {
          warn(`档案位置待切换：${archiveDir(registered)} → ${archiveDir(next)}，核对两侧后运行 twig init`);
          planArchiveMigration(repos, registered, next);
        } else if (existsSync(archiveDir(other)) || existsSync(new ArchiveService(other).specPath)) {
          warn(`另一位置也有档案：${archiveDir(other)}，切换位置前请核对副本`);
          planArchiveMigration(repos, next, other);
        }
        const old = oldArchiveDirs(next);
        if (old.length) warn(`发现旧托管目录 ${old.join(", ")}，请备份并比对同名文件后用 twig init 对齐`);
      } catch (e) {
        fail(`请核对配置与档案，保留两侧并人工解决冲突：${e}`);
      }
    });
  } catch (e) {
    fail(`数据库 ${path} 无法验证：${e}。请检查 TWIG_HOME、权限或备份`);
  }

  const cwd = registered?.rootPath ?? resolve(root);
  if (!registered) warn("尚未确认项目登记，请检查目录与数据库后运行 twig init");
  const project = registered ?? {
    id: 0, name: basename(cwd), rootPath: cwd, archiveRoot: "doc/development",
    specFile: "doc/development/通用开发工作流规范.md", archiveLocation: "project", createdAt: "",
  };
  let hours = resolveStaleLockHours(undefined);
  try {
    const file = readProjectFile(project);
    if (!existsSync(join(cwd, ".twig.json"))) {
      if (existsSync(join(cwd, ".devguard.json"))) warn("旧配置 .devguard.json，请用 twig init 迁移");
      else fail("缺失 .twig.json，请在项目根运行 twig init");
    } else info("项目配置 .twig.json 可读");
    hours = resolveStaleLockHours(file.staleLockHours);
    if (file.staleLockHours !== undefined && hours !== file.staleLockHours) warn("staleLockHours 请填写正数");
    try {
      const { commands, timeoutSeconds } = qualityConfig(file);
      const names = Object.keys(commands);
      if (names.length) info(`质量命令 qualityCommands：${names.join(", ")}，超时 ${timeoutSeconds}s（未执行）`);
      else warn("未配置质量命令，可在 .twig.json 设置 qualityCommands");
    } catch (e) { fail(`请修复 .twig.json 质量配置：${e}`); }
    const actual = configuredProject(project, file);
    if (registered || actual.archiveLocation === "project") {
      const archive = new ArchiveService(actual);
      lines.push(`档案位置 ${actual.archiveLocation}：${archive.archiveDir}，规范：${archive.specPath}`);
      for (const target of [archive.specPath, archive.indexFile]) {
        if (!statSync(target, { throwIfNoEntry: false })?.isFile()) fail(`缺失 ${target}，请从备份恢复或用 twig init 补齐`);
      }
      const spec = archive.existingSpecPath();
      if (spec && pendingConflicts(readFileSync(spec, "utf8"))) {
        fail("规范仍有冲突标记，请人工裁决后保存并运行 twig sync");
      }
      const keys = new Set([...archive.listFeatureKeysOnDisk(), ...archive.listFeatureKeysInIndex()]);
      for (const key of keys) {
        if (key === SPEC_UPGRADE_FEATURE_KEY) continue;
        assertFeatureKey(key);
        const status = archive.sixFileStatus(key);
        for (const name of SIX_FILES) if (!status[name]) fail(`缺失 features/${key}/${name}，请核对开发索引并从备份恢复`);
      }
    } else warn("尚未登记，无法确定 twig 托管目录，请先核对 TWIG_HOME");
  } catch (e) { fail(`请检查 .twig.json 和档案路径：${e}`); }

  if (!locks) warn("数据库或项目不可用，无法检查主处理锁");
  else {
    info(`主处理锁 ${locks.length} 个，超时阈值 ${hours} 小时`);
    for (const lock of locks) {
      const age = Date.now() - lockTimestamp(lock.acquiredAt);
      if (!lock.sessionId || !Number.isFinite(age) || age < 0 || age > hours * 3600000) {
        warn(`异常锁 ${lock.featureKey}（${lock.sessionId}，${lock.acquiredAt}），确认持有者失联后才执行 twig lock release --force --key ${lock.featureKey} --session recovery`);
      }
    }
  }
  try {
    const hook = new HookService(cwd);
    const target = hook.effectiveHookPath();
    lines.push(`Git post-commit：${target}`);
    if (!hook.isInstalled()) warn("未安装 twig hook，请先检查现有钩子，再运行 twig hook install 或手工集成");
    else {
      accessSync(target, constants.X_OK);
      info("twig hook 已安装且可执行");
    }
  } catch (e) { warn(`无法确认 Git hook：${e}。请检查 Git 仓库、core.hooksPath 和执行权限`); }
  return { lines, ok };
}
