import { checkSession } from "../domain/types.js";
import type { Repositories } from "../storage/repositories.js";
import { oldArchiveDirs } from "./archivePaths.js";
import { Collaboration } from "./collaboration.js";
import { FeatureService } from "./featureService.js";
import { ProjectResolver, assertProjectCurrent } from "./projectResolver.js";

/** CLI 与 MCP 共用。带快照时只查登记，避免 resolve 在核验前迁移档案。 */
export function acquireProjectLock(repos: Repositories, root: string | undefined, key: string, session: string, revision?: unknown) {
  checkSession(key, session);
  const resolver = new ProjectResolver(repos);
  if (revision === undefined) {
    return new FeatureService(repos, resolver.resolve(root).project).acquireLock(key, session);
  }
  return withRevision(repos, root, revision, (service, token) => service.acquire(key, session, token));
}

export function releaseProjectLock(repos: Repositories, root: string | undefined, key: string, session: string, revision: unknown) {
  checkSession(key, session);
  return withRevision(repos, root, revision, (service, token) => service.release(key, session, token));
}

function withRevision<T>(repos: Repositories, root: string | undefined, revision: unknown, apply: (service: Collaboration, revision: string) => T) {
  const resolver = new ProjectResolver(repos);
  if (typeof revision !== "string" || !revision.trim()) throw new Error("revision 必须是非空字符串，请刷新协作快照");
  return repos.transaction(() => {
    const project = resolver.lookup(root);
    assertProjectCurrent(project);
    if (project.archiveLocation === "twig" && oldArchiveDirs(project).length) {
      throw new Error("托管目录待对齐，请用 twig doctor 核对后运行 twig init 并刷新协作快照");
    }
    return apply(new Collaboration(repos, project), revision);
  });
}
