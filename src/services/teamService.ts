import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { TeamContextInput, TeamHistoryInput, TeamPage, TeamPublishInput, TeamRecord, TeamRole } from "../domain/types.js";
import { TeamRepositories } from "../storage/repositories.js";
import { checkedPath } from "./dataPaths.js";
import { StagedFiles } from "./stagedFiles.js";

const messages = {
  invalid: "团队参数无效或指定的成员、项目或授权不存在",
  unauthorized: "团队令牌无效或已撤销",
  forbidden: "没有该项目的操作权限",
  conflict: "项目或成员已存在，或记录版本冲突，请刷新后重试",
  internal: "团队服务存储异常",
};

export class TeamError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "TeamError";
  }
}

function safe<T>(fn: () => T): T {
  try { return fn(); }
  catch (error) {
    if (error instanceof TeamError) throw error;
    throw new TeamError("internal");
  }
}

const id = z.string().regex(/^[a-z0-9_-]{1,64}$/);
const kind = z.enum(["spec", "decision", "progress", "handoff"]);
// 空字符和孤立代理项不能无损往返 SQLite UTF-8 文本。
const nonblank = (max: number) => z.string().min(1).max(max)
  .refine(value => /\S/.test(value) && !/[\0\uD800-\uDFFF]/u.test(value));
const key = nonblank(128).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/);
const index = z.int().nonnegative();
const page = {
  offset: index.optional().describe("从 0 开始，翻页传上次的 nextOffset"),
  limit: z.int().min(1).max(20).optional().describe("每页条数，默认 10"),
};
export const teamInputs = {
  context: z.strictObject({ project: id, kind: kind.optional(), key: key.optional(), ...page }),
  history: z.strictObject({ project: id, kind, key, ...page }),
  publish: z.strictObject({
    project: id, kind, key, content: nonblank(16384),
    expectedRevision: index.describe("新建传 0，更新传 team_context 返回的当前 revision"),
  }),
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new TeamError("invalid");
  return result.data;
}

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export class TeamService {
  private readonly repos: TeamRepositories;
  private readonly dir: string;

  constructor(dataDir: string) {
    if (!dataDir?.trim()) throw new TeamError("invalid");
    this.dir = safe(() => checkedPath(dataDir));
    this.repos = safe(() => {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const file = checkedPath(join(this.dir, "team.db"));
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (st && (!st.isFile() || st.nlink !== 1)) throw new TeamError("internal");
      closeSync(openSync(file, "a", 0o600));
      return new TeamRepositories(file);
    });
  }

  close() {
    safe(() => this.repos.close());
  }

  // 管理入口仅由服务端本机命令调用。令牌明文只在签发时返回一次。
  addProject(project: string, name: string) {
    if (!safe(() => this.repos.addProject(parse(id, project), parse(key, name)))) throw new TeamError("conflict");
  }

  addMember(member: string): string {
    const token = randomBytes(32).toString("base64url");
    if (!safe(() => this.repos.addMember(parse(id, member), digest(token)))) throw new TeamError("conflict");
    return token;
  }

  rotate(member: string): string {
    const token = randomBytes(32).toString("base64url");
    if (!safe(() => this.repos.setToken(parse(id, member), digest(token)))) throw new TeamError("invalid");
    return token;
  }

  revoke(member: string) {
    if (!safe(() => this.repos.setToken(parse(id, member), null))) throw new TeamError("invalid");
  }

  grant(project: string, member: string, role: TeamRole) {
    const validRole = parse(z.enum(["reader", "editor"]), role);
    if (!safe(() => this.repos.grant(parse(id, project), parse(id, member), validRole))) throw new TeamError("invalid");
  }

  ungrant(project: string, member: string) {
    if (!safe(() => this.repos.ungrant(parse(id, project), parse(id, member)))) throw new TeamError("invalid");
  }

  access() {
    return safe(() => this.repos.read(() => this.repos.access()));
  }

  authenticate(token: string): string | null {
    if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
    return safe(() => this.repos.authenticate(digest(token)));
  }

  private member(token: string) {
    const member = this.authenticate(token);
    if (!member) throw new TeamError("unauthorized");
    return member;
  }

  projects(token: string) {
    return safe(() => this.repos.read(() => this.repos.projects(this.member(token))));
  }

  context(token: string, input: TeamContextInput): TeamPage {
    return this.list(token, input, true);
  }

  history(token: string, input: TeamHistoryInput): TeamPage {
    return this.list(token, input, false);
  }

  private list(token: string, input: TeamContextInput, latest: boolean): TeamPage {
    return safe(() => this.repos.read(() => {
      const member = this.member(token);
      const query = latest ? parse(teamInputs.context, input) : parse(teamInputs.history, input);
      if (!this.repos.role(query.project, member)) throw new TeamError("forbidden");
      const { offset = 0, limit = 10 } = query;
      const rows = this.repos.records(query, latest, offset, limit + 1);
      return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
    }));
  }

  publish(token: string, input: TeamPublishInput): TeamRecord {
    // 同一写锁内完成鉴权、版本比较和双写，包含 SQLite 提交失败在内的异常均撤回本次文件。
    return safe(() => {
      const staged = new StagedFiles();
      try {
        return this.repos.write(() => {
          const author = this.member(token);
          const { project, kind, key, content, expectedRevision } = parse(teamInputs.publish, input);
          if (this.repos.role(project, author) !== "editor") throw new TeamError("forbidden");
          if (this.repos.revision(project, kind, key) !== expectedRevision) throw new TeamError("conflict");
          const record = { project, kind, key, content, revision: expectedRevision + 1, author, createdAt: new Date().toISOString() };
          // 若进程在文件发布后、库提交前中断，重试也不会碰撞残留文件。
          const fileId = randomUUID();
          this.repos.append(record, fileId);
          staged.add(join(this.dir, "records", fileId + ".json"), JSON.stringify(record) + "\n");
          staged.publish();
          return record;
        });
      } catch (error) {
        staged.rollback();
        throw error;
      }
    });
  }
}
