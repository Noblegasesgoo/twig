import { requirePermission } from "./teamPermissions.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Integration, SourceItem, SourceTable } from "../domain/integrations.js";
import type { TeamAuditAction } from "../domain/types.js";
import { TeamAdmin, TeamError, digest, id, parse, safe } from "./teamAdmin.js";
import { validateSource } from "../storage/businessSource.js";
import { adminCommand, allowedHosts, masterKey, openValue, seal, sourceQuery, unpack,
  type StoredIntegration } from "./teamVault.js";

const listQuery = z.strictObject({ project: id });
export const integrationTools = { list: listQuery, preview: sourceQuery };
const ok = { ok: true } as const;

function requireEndpoint(item: SourceItem) {
  if (!allowedHosts().includes(item.host + ":" + item.port)) throw new TeamError("forbidden");
}

function checkPolicy(tables: SourceTable[], catalog: SourceTable[]) {
  for (const { table, columns } of tables) {
    const found = catalog.find(t => t.table === table);
    if (!found || columns.some(key => !found.columns.includes(key))) throw new TeamError("forbidden");
  }
}

async function external<T>(run: () => Promise<T>) {
  try { return await run(); }
  catch { throw new TeamError("unavailable"); }
}

export abstract class TeamIntegrations extends TeamAdmin {
  private getIntegration(key: string, expected?: number) {
    const payload = this.repos.integration(key);
    if (!payload) throw new TeamError("invalid");
    const row = unpack(payload);
    if (row.item.id !== key) throw new TeamError("internal");
    if (row.item.status !== "active" || (expected !== undefined && row.item.revision !== expected)) {
      throw new TeamError("conflict");
    }
    return row;
  }

  // A deployment with the wrong key must not accidentally start a second vault.
  private availableKey(rows: StoredIntegration[]) {
    const key = masterKey();
    if (!key) return;
    try {
      for (const row of rows) if (row.item.status === "active") openValue(row, key);
    } catch { return; }
    return key;
  }

  private save(item: Integration, value: string | undefined, action: TeamAuditAction) {
    let sealed: string | null = null;
    if (item.status === "active") {
      const key = this.availableKey(this.repos.integrations().map(unpack));
      if (!key || !value) throw new TeamError("locked");
      sealed = seal(item, value, key);
    }
    if (!this.repos.putIntegration(item.id, JSON.stringify({ item, sealed }), item.revision - 1)) {
      throw new TeamError("conflict");
    }
    // The audit file contains only opaque identifiers. Never archive a credential,
    // connection string or query result (including after rotation and revocation).
    return { result: ok, audit: { actor: "@admin", action, target: item.id, revision: item.revision,
      ...(item.kind === "source" && { project: item.project }) } };
  }

  async adminIntegration(token: string, input: unknown) {
    const cmd = safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      return parse(adminCommand, input);
    }));
    if (cmd.action === "list") return safe(() => this.repos.read(() => {
      this.requireAdmin(token);
      const rows = this.repos.integrations().map(unpack);
      return { backend: this.repos.storageKind(), vault: this.availableKey(rows) ? "ready" : "locked",
        allowedHosts: allowedHosts(), items: rows.map(({ item }) => ({ ...item, mask: "••••••••" }))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
    }));

    if (cmd.action === "catalog" || cmd.action === "authorize") {
      const row = safe(() => this.repos.read(() => {
        this.requireAdmin(token);
        const row = this.getIntegration(cmd.id, cmd.expectedRevision);
        if (row.item.kind !== "source") throw new TeamError("invalid");
        if (cmd.action === "catalog" || cmd.tables.length) requireEndpoint(row.item);
        return { item: row.item, password: openValue(row) };
      }));
      // Never keep a team transaction open while connecting to a business database.
      // Removing all grants must also work when the business database is offline.
      const tables = cmd.action === "authorize" && !cmd.tables.length ? [] : await external(async () => {
        const { sourceCatalog } = await import("../storage/businessSource.js");
        return sourceCatalog(row.item, row.password);
      });
      if (cmd.action === "catalog") return this.audited(() => {
        this.requireAdmin(token);
        this.getIntegration(cmd.id, cmd.expectedRevision);
        return { result: { tables }, audit: { actor: "@admin", action: "source.catalog",
          target: cmd.id, project: row.item.project, revision: cmd.expectedRevision } };
      });
      checkPolicy(cmd.tables, tables);
    }

    return this.audited(() => {
      this.requireAdmin(token);
      const updatedAt = new Date().toISOString();
      if (cmd.action === "secret.create" || cmd.action === "source.create") {
        const initial = { id: randomUUID(), status: "active", revision: 1, updatedAt } as const;
        if (cmd.action === "secret.create") {
          const { name, platform, type } = cmd;
          return this.save({ ...initial, name, platform, type, kind: "secret" }, cmd.value, cmd.action);
        }
        const { action, value, ...fields } = cmd;
        if (!this.repos.projectName(cmd.project) || (cmd.engine === "mysql" && cmd.schema !== cmd.database)) {
          throw new TeamError("invalid");
        }
        const item: SourceItem = { ...initial, ...fields, kind: "source", tables: [] };
        requireEndpoint(item);
        try { validateSource(item, value); } catch { throw new TeamError("invalid"); }
        return this.save(item, value, action);
      }
      const old = this.getIntegration(cmd.id, cmd.expectedRevision);
      const item = { ...old.item, revision: old.item.revision + 1, updatedAt };
      if (cmd.action === "revoke") {
        if (item.kind === "source") item.tables = [];
        return this.save({ ...item, status: "revoked" }, undefined, item.kind + ".revoke" as TeamAuditAction);
      }
      const password = openValue(old);
      if (cmd.action === "rotate") {
        return this.save(item, cmd.value, item.kind + ".rotate" as TeamAuditAction);
      }
      if (item.kind !== "source") throw new TeamError("invalid");
      return this.save({ ...item, tables: cmd.tables }, password, "source.authorize");
    });
  }

  private memberForSource(token: string, project: string) {
    const member = this.repos.authenticate(digest(token));
    if (!member) throw new TeamError("unauthorized");
    return requirePermission(this.repos, project, member, "sources");
  }

  sources(token: string, input: z.infer<typeof listQuery>) {
    return safe(() => this.repos.read(() => {
      const { project } = parse(listQuery, input);
      this.memberForSource(token, project);
      const key = masterKey();
      return this.repos.integrations().map(unpack).flatMap(row => {
        const { item } = row;
        if (item.kind !== "source" || item.project !== project || item.status !== "active" || !item.tables.length) return [];
        // Never advertise grants until the project and policy have authenticated.
        openValue(row, key);
        return [{ id: item.id, name: item.name, tables: item.tables }];
      });
    }));
  }

  async previewSource(token: string, input: z.infer<typeof sourceQuery>) {
    const { source, project, table, columns, limit = 10 } = parse(sourceQuery, input);
    const grant = () => {
      const { member: actor, revision: permissionRevision } = this.memberForSource(token, project);
      const raw = this.repos.integration(source);
      if (!raw) throw new TeamError("forbidden");
      const row = unpack(raw);
      const item = row.item;
      if (item.kind !== "source" || item.status !== "active" || item.id !== source || item.project !== project) {
        throw new TeamError("forbidden");
      }
      requireEndpoint(item);
      checkPolicy([{ table, columns }], item.tables);
      const grantVersion = this.repos.grantVersion(project, actor);
      return { actor, grantVersion, permissionRevision, item, password: openValue(row) };
    };
    const before = safe(() => this.repos.read(grant));
    const result = await external(async () => {
      const { sourcePreview } = await import("../storage/businessSource.js");
      return sourcePreview(before.item, before.password, table, columns, limit);
    });
    // A revocation or rotation during the query invalidates the entire response.
    return this.audited(() => {
      const { actor, item, permissionRevision, grantVersion } = grant();
      if (actor !== before.actor || item.revision !== before.item.revision ||
        permissionRevision !== before.permissionRevision || grantVersion !== before.grantVersion)
        throw new TeamError("conflict");
      return { result, audit: { actor, action: "source.read", project, target: source, revision: item.revision } };
    });
  }
}
