import { permitted, requirePermission } from "./teamPermissions.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { TeamAuditData, TeamKnowledge, TeamKnowledgePage, TeamPolicy, TeamStoredRecord,
  TeamTaskWriteInput } from "../domain/types.js";
import type { StagedFiles } from "./stagedFiles.js";
import { TeamError, digest, id, key, nonblank, parse, safe, rejectCredential } from "./teamAdmin.js";
import { TeamIntegrations } from "./teamIntegrations.js";
import { currentTask } from "./teamTasks.js";

const revision = z.int().nonnegative();
const repo = z.string().regex(/^[a-z0-9_-]{1,64}$/);
const category = z.enum(["stack", "rule", "archive", "api", "table", "impact"]);
export const libraryText = (size: number) => nonblank(size).refine(value =>
  !/[\x01-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]|-----BEGIN .*PRIVATE KEY-----|(?:password|secret|token|api[_-]?key)\s*[:=]\s*\S+|:\/\/[^/\s@]+@/i.test(value));
const text = libraryText;
const item = z.strictObject({
  kind: category, repo, title: text(160), summary: text(3000),
  source: text(256).refine(value => !/^[~/]|^[a-z]:|\\|[\r\n]|(^|\/)\.\.?(\/|$)/i.test(value)),
});
const search = z.strictObject({
  project: id, key: key.optional(), repo: repo.optional(), kind: category.optional(),
  query: nonblank(256).optional(), offset: revision.optional(), limit: z.int().min(1).max(20).optional(),
});
const proposal = z.strictObject({ project: id, key, content: text(16384), expectedRevision: revision });
export const libraryInputs = { search, proposal };
const policyFields = {
  requireScope: z.boolean(), requireReview: z.boolean(),
  repositories: z.array(repo).max(32), standard: z.string().max(4096),
  overrides: z.array(z.strictObject({ repo, standard: text(2048) })).max(32),
};
const batch = z.array(item.extend({ expectedRevision: revision })).min(1).max(50);
const admin = z.discriminatedUnion("action", [
  search.extend({ action: z.literal("list"), proposalOffset: revision.optional(), taskOffset: revision.optional() }),
  z.strictObject({ action: z.literal("compare"), project: id, items: z.array(item).min(1).max(50) }),
  z.strictObject({ action: z.literal("import"), project: id, items: batch, confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("retire"), project: id, key, expectedRevision: revision }),
  z.strictObject({ action: z.literal("policy"), project: id, expectedRevision: revision, ...policyFields }),
  z.strictObject({ action: z.literal("review"), project: id, policyRevision: revision, key, approve: z.boolean(), expectedRevision: revision }),
  z.strictObject({ action: z.literal("gate"), project: id, key, taskRevision: revision, policyRevision: revision,
    specStamp: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(), approve: z.boolean(), evidence: text(1024), expectedRevision: revision }),
]);

// Project-wide standards always apply. Repository rules extend them and cannot turn off a gate.
export abstract class TeamLibrary extends TeamIntegrations {
  protected abstract member(token: string): string;

  protected policy(project: string): TeamPolicy {
    const [row] = this.repos.library(project, "policy", { key: "settings" });
    if (!row) return { revision: 0, requireScope: false, requireReview: false, repositories: [], standard: "", overrides: [] };
    return { ...parse(z.strictObject(policyFields), JSON.parse(row.content)), revision: row.revision };
  }

  protected knowledgePage(input: z.infer<typeof search>): TeamKnowledgePage {
    const { project, query, offset = 0, limit = 10, repo, kind, key } = input;
    const contains = ['"active":true'];
    if (repo) contains.push('"repo":' + JSON.stringify(repo));
    if (kind) contains.push('"kind":' + JSON.stringify(kind));
    const rows = this.repos.library(project, "knowledge", { key, query, contains, offset, limit: limit + 1 });
    return {
      items: rows.slice(0, limit).map(({ content, revision, createdAt, key }) => {
        const { active, ...data } = JSON.parse(content);
        return { ...parse(item, data), revision, createdAt, key };
      }),
      policy: this.policy(project), nextOffset: rows.length > limit ? offset + limit : null,
    };
  }

  knowledge(token: string, input: unknown): TeamKnowledgePage {
    return safe(() => this.repos.read(() => {
      const actor = this.member(token);
      const query = parse(search, input);
      if (!this.repos.role(query.project, actor)) throw new TeamError("forbidden");
      return this.knowledgePage(query);
    }));
  }

  protected appendLibrary(staged: StagedFiles, project: string, kind: TeamStoredRecord["kind"], key: string,
    expectedRevision: number, data: unknown, author = "@admin") {
    if (this.repos.revision(project, kind, key) !== expectedRevision) throw new TeamError("conflict");
    const file = randomUUID();
    const content = kind === "spec" ? String(data) : JSON.stringify(data);
    const record = { project, key, kind, revision: expectedRevision + 1, content, author, createdAt: new Date().toISOString() };
    this.repos.append(record, file);
    staged.add(join(this.dir, "records", file + ".json"), JSON.stringify(record) + "\n");
    return record.revision;
  }

  propose(token: string, input: unknown) {
    return this.audited(staged => {
      const actor = this.member(token);
      const { project, ...draft } = parse(proposal, input);
      rejectCredential(token, { project, ...draft });
      requirePermission(this.repos, project, actor, "records");
      if (this.repos.revision(project, "spec", draft.key) !== draft.expectedRevision) throw new TeamError("conflict");
      const target = randomUUID();
      const revision = this.appendLibrary(staged, project, "proposal", target, 0, { pending: true, ...draft }, actor);
      return { result: { key: target, revision }, audit: { actor, action: "spec.propose", project, target, revision } };
    });
  }

  protected allowedScope(policy: TeamPolicy, scope: string[] = []) {
    return (!policy.requireScope || scope.length > 0) &&
      (!policy.repositories.length || scope.every(path => policy.repositories.includes(path.split("/")[0])));
  }

  // 规范只追加，项目内最后一条发布记录的键和修订号可标识整组规范。草稿不影响验收。
  protected specStamp(project: string) {
    const [latest] = this.repos.records({ project, kind: "spec" }, false, 0, 1);
    return latest ? digest(JSON.stringify([latest.key, latest.revision])) : null;
  }

  protected taskGate(project: string, key: string, currentStamp = this.specStamp(project)) {
    const [record] = this.repos.library(project, "gate", { key });
    return this.readGate(record, currentStamp);
  }

  protected readGate(record: { content: string; revision: number } | undefined, currentStamp: string | null) {
    if (!record) return { revision: 0, stale: false, approve: false, taskRevision: 0, policyRevision: 0, evidence: "" };
    const { taskRevision, policyRevision, approve, evidence, specStamp = null } = JSON.parse(record.content);
    return { revision: record.revision, stale: specStamp !== currentStamp, approve: approve === true, taskRevision: Number(taskRevision),
      policyRevision: Number(policyRevision), evidence: String(evidence) };
  }

  protected checkGate(input: TeamTaskWriteInput) {
    if (input.action !== "claim" && input.action !== "complete" && input.action !== "renew") return;
    const policy = this.policy(input.project);
    if (input.action === "claim") {
      if (!this.allowedScope(policy, input.scope)) throw new TeamError("scope_required");
      return;
    }
    const [head] = this.repos.taskHeads(input, 0, 1);
    if (!head || head.event.revision !== input.expectedRevision) throw new TeamError("conflict");
    if (!this.allowedScope(policy, head.event.scope)) throw new TeamError("scope_required");
    if (input.action === "complete" && policy.requireReview) {
      const gate = this.taskGate(input.project, input.key);
      if (!gate.approve || gate.stale || gate.taskRevision !== input.expectedRevision || gate.policyRevision !== policy.revision ||
        (input.progress !== undefined && input.progress !== head.event.progress)) throw new TeamError("review_required");
    }
  }

  adminLibrary(token: string, input: unknown): unknown {
    const cmd = parse(admin, input);
    const { project } = cmd;
    const authorize = () => {
      this.requireAdmin(token);
      if (!this.repos.projectName(project)) throw new TeamError("invalid");
    };
    if (cmd.action === "compare") return safe(() => this.repos.read(() => {
      authorize();
      return cmd.items.map(data => {
        const key = knowledgeKey(data);
        const [row] = this.repos.library(project, "knowledge", { key });
        return { key, expectedRevision: row?.revision ?? 0, prior: row && JSON.parse(row.content) };
      });
    }));
    if (cmd.action === "list") return safe(() => this.repos.read(() => {
      authorize();
      const offset = cmd.proposalOffset ?? 0;
      const rows = this.repos.library(project, "proposal", { contains: ['"pending":true'], offset, limit: 11 });
      const proposals = rows.slice(0, 10).map(({ key, content, author, revision, createdAt }) => {
        const draft = JSON.parse(content);
        const [prior] = this.repos.records({ project, kind: "spec", key: draft.key }, true, 0, 1);
        return { key, author, revision, createdAt, draft, prior };
      });
      const now = new Date().toISOString();
      const taskOffset = cmd.taskOffset ?? 0;
      const heads = this.repos.taskHeads({ project }, taskOffset, 21);
      const knowledge = this.knowledgePage(cmd);
      const specStamp = this.specStamp(project);
      const tasks = heads.slice(0, 20).map(head => {
        const task = this.adminTask(head, now);
        return { ...task, scopeAllowed: this.allowedScope(knowledge.policy, task.scope),
          gate: task.state === "active" ? this.taskGate(project, task.key, specStamp) : undefined };
      });
      return { ...knowledge, specStamp, tasks, nextTaskOffset: heads.length > 20 ? taskOffset + 20 : null,
        proposals, nextProposalOffset: rows.length > 10 ? offset + 10 : null };
    }));
    return this.audited(staged => {
      authorize();
      const done = (action: TeamAuditData["action"], target: string, revision: number) => ({
        result: { key: target, revision }, audit: { actor: "@admin", project, action, target, revision },
      });
      if (cmd.action === "policy") {
        const { action, expectedRevision, project: _, ...settings } = cmd;
        const names = new Set(settings.repositories);
        if (names.size !== settings.repositories.length || (settings.requireScope && !names.size) ||
          (settings.standard && !text(4096).safeParse(settings.standard).success) ||
          new Set(settings.overrides.map(entry => entry.repo)).size !== settings.overrides.length ||
          settings.overrides.some(entry => !names.has(entry.repo))) throw new TeamError("invalid");
        // 旧会话未声明路径时无法参与冲突检查，不能让新领取者误以为已全量互斥。
        if (settings.requireScope && !this.repos.activeLeases(project, new Date().toISOString(), false).next().done)
          throw new TeamError("scope_required");
        return done("policy.update", "settings", this.appendLibrary(staged, project, "policy", "settings", expectedRevision, settings));
      }
      if (cmd.action === "import") {
        const seen = new Set<string>();
        for (const { expectedRevision, ...data } of cmd.items) {
          const target = knowledgeKey(data);
          if (seen.has(target)) throw new TeamError("invalid");
          seen.add(target);
          this.appendLibrary(staged, project, "knowledge", target, expectedRevision, { active: true, ...data });
        }
        return done("knowledge.import", String(seen.size), 1);
      }
      const { key, expectedRevision } = cmd;
      if (cmd.action === "retire") {
        if (!expectedRevision) throw new TeamError("invalid");
        return done("knowledge.retire", key, this.appendLibrary(staged, project, "knowledge", key, expectedRevision, { active: false }));
      }
      if (cmd.action === "review") {
        const [row] = this.repos.library(project, "proposal", { key });
        if (cmd.policyRevision !== this.policy(project).revision) throw new TeamError("conflict");
        if (!row || row.revision !== 1 || expectedRevision !== 1) throw new TeamError("conflict");
        const draft = JSON.parse(row.content);
        if (cmd.approve) {
          if (!permitted(this.repos, project, row.author, "records")) throw new TeamError("forbidden");
          this.appendLibrary(staged, project, "spec", draft.key, draft.expectedRevision, draft.content, row.author);
        }
        const version = this.appendLibrary(staged, project, "proposal", key, expectedRevision, { pending: false, approved: cmd.approve });
        return done(cmd.approve ? "spec.approve" : "spec.reject", key, version);
      }
      const [head] = this.repos.taskHeads({ project, key }, 0, 1);
      const task = head && currentTask(head, new Date().toISOString());
      const policy = this.policy(project);
      if (!task || task.state !== "active" || task.revision !== cmd.taskRevision ||
        policy.revision !== cmd.policyRevision) throw new TeamError("conflict");
      if (cmd.approve && !this.allowedScope(policy, task.scope)) throw new TeamError("scope_required");
      if (cmd.approve && (!task.progress || !task.progressRevision)) throw new TeamError("invalid");
      const specStamp = this.specStamp(project);
      if ((cmd.specStamp ?? null) !== specStamp) throw new TeamError("conflict");
      const { taskRevision, policyRevision, approve, evidence } = cmd;
      const version = this.appendLibrary(staged, project, "gate", key, expectedRevision, { taskRevision, policyRevision, specStamp, approve, evidence });
      return done("gate.review", key, version);
    });
  }
}

export function knowledgeKey({ kind, repo, source, title }: TeamKnowledge) {
  return digest(JSON.stringify([kind, repo, source, title]));
}
