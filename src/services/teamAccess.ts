import type { TeamPermissions } from "../domain/types.js";
import { TeamError, parse, safe } from "./teamAdmin.js";
import { forRole, ownPermissions, permissionChange, permissionQuery, permissionView } from "./teamPermissions.js";
import { TeamPlanning } from "./teamPlan.js";
import { teamReportAudit, teamReports } from "./teamReports.js";

type Source = { actor: "@host" } | { actor: "@admin"; token: string };

export abstract class TeamAccessControl extends TeamPlanning {
  permissions(token: string, input: unknown) {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const { project } = parse(ownPermissions, input);
      const role = this.repos.role(project, member);
      if (!role) throw new TeamError("forbidden");
      return permissionView(this.repos, project, member, role);
    }));
  }

  hostReportAudit(input: unknown) {
    return safe(() => this.repos.read(() => teamReportAudit(this.repos, input)));
  }

  hostReports(input: unknown) {
    return safe(() => this.repos.read(() => teamReports(this.repos, input)));
  }

  adminReports(token: string, input: unknown) {
    return safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      return teamReports(this.repos, input);
    }));
  }

  hostPermissions(input: unknown) {
    return this.managePermissions({ actor: "@host" }, input);
  }

  adminPermissions(token: string, input: unknown) {
    return this.managePermissions({ actor: "@admin", token }, input);
  }

  private managePermissions(source: Source, input: unknown): TeamPermissions & { grantVersion: number } {
    const current = (project: string, member: string) => {
      const role = this.repos.role(project, member);
      if (!role) throw new TeamError("invalid");
      // 授权版本取自实例级审计，仅主机和管理员可见，不进入成员查询及项目变更流。
      return { ...permissionView(this.repos, project, member, role), grantVersion: this.repos.grantVersion(project, member) };
    };
    const query = permissionQuery.safeParse(input);
    if (query.success) {
      return safe(() => this.repos.read(() => {
        if (source.actor === "@admin") this.requireAdmin(source.token);
        return current(query.data.project, query.data.member);
      }));
    }

    return this.audited(staged => {
      const { actor } = source;
      if (source.actor === "@admin") this.requireAdmin(source.token);
      const cmd = parse(permissionChange, input);
      const { project, member, expectedRevision } = cmd;
      const prior = current(project, member);
      if (prior.revision !== expectedRevision || (cmd.expectedRole !== undefined && prior.role !== cmd.expectedRole) ||
        (cmd.expectedGrant !== undefined && prior.grantVersion !== cmd.expectedGrant)) throw new TeamError("conflict");
      const denied = cmd.action === "reset" ? [] : cmd.denied;
      const allowed = forRole(prior.role);
      if (denied.some(key => !allowed.includes(key) && !prior.denied.includes(key))) throw new TeamError("invalid");
      const revokeTasks = denied.includes("tasks") && !prior.denied.includes("tasks");
      if (revokeTasks) this.releaseAssignments(staged, actor, member, project);
      const revision = this.appendLibrary(staged, project, "permissions", member, expectedRevision, { denied });
      const action = revokeTasks ? "permissions.tasks_revoked" : cmd.action === "reset" ? "permissions.reset" : "permissions.update";
      const result = { ...permissionView(this.repos, project, member, prior.role), grantVersion: prior.grantVersion };
      return { result, audit: { actor, action, project, target: member, revision } };
    });
  }
}
