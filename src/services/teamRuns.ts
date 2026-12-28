import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { TeamRun } from "../domain/types.js";
import type { TeamRepositories } from "../storage/repositories.js";
import { id, key, TeamError } from "./teamAdmin.js";
import { requirePermission } from "./teamPermissions.js";
import { currentTask, verifiedLease } from "./teamTasks.js";
import { checkPrivateText } from "./teamMessages.js";

const step = z.enum(["plan", "code", "test", "build", "review", "other"]);
const runId = z.uuid();
export const runInputs = {
  list: z.strictObject({
    project: id, key: key.optional(), offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(20).optional(),
  }),
  report: z.strictObject({
    project: id, key, lease: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
    action: z.enum(["start", "heartbeat", "succeed", "fail", "cancel"]),
    expectedRevision: z.int().nonnegative().optional(), runId: runId.optional(), step: step.optional(),
    exitCode: z.int().min(0).max(255).optional(),
  }).refine(input => {
    const start = input.action === "start";
    if (start !== (input.step !== undefined) || start !== (input.expectedRevision !== undefined) ||
        start === (input.runId !== undefined)) return false;
    if (input.action === "succeed") return input.exitCode === 0;
    if (input.action === "fail") return input.exitCode !== 0;
    return input.exitCode === undefined;
  }),
};

// Keep this payload closed. No arbitrary metadata, command line, output or lease material.
const payload = z.strictObject({
  runId, step, session: key, taskRevision: z.int().positive(),
  state: z.enum(["running", "succeeded", "failed", "cancelled"]),
  startedAt: z.iso.datetime(), updatedAt: z.iso.datetime(), exitCode: z.int().min(0).max(255).optional(),
});
type Report = z.infer<typeof runInputs.report>;
type Payload = z.infer<typeof payload>;
type Head = ReturnType<TeamRepositories["runHeads"]>[number];

function projectRun(row: Head, asOf: string) {
  const data = payload.parse(JSON.parse(row.content));
  const { taskRevision, ...visible } = data;
  // Progress and renewals may advance the task. A new claim always advances past
  // the task revision seen on start, even for a reused member/session pair.
  const sameClaim = row.claim !== null && row.claim <= taskRevision;
  const stale = !sameClaim || Date.parse(asOf) - Date.parse(data.updatedAt) >= 90_000;
  const run: TeamRun = { project: row.project, key: row.key, member: row.author, revision: row.revision,
    ...visible, state: stale && data.state === "running" ? "stale" : data.state };
  return { data, run, sameClaim };
}

export function latestRuns(repos: TeamRepositories, project: string, asOf: string, offset: number,
  limit: number, keys?: string[]) {
  return repos.runHeads(project, asOf, offset, limit, keys).map(row => projectRun(row, asOf).run);
}

// The caller holds the write transaction across validation, file staging and audit.
export function reportRun(repos: TeamRepositories, member: string, token: string, cmd: Report,
  append: (expectedRevision: number, data: Payload) => number): TeamRun {
  const { project, key, action, exitCode } = cmd;
  requirePermission(repos, project, member, "tasks");
  const now = new Date().toISOString();
  const [head] = repos.taskHeads({ project, key }, 0, 1);
  const task = head && currentTask(head, now);
  if (!task?.session || !verifiedLease(repos, task, member, cmd.lease)) throw new TeamError("conflict");
  const [row] = repos.runHeads(project, now, 0, 1, [key]);
  const prior = row && projectRun(row, now);
  let data: Payload;
  if (action === "start") {
    if (cmd.expectedRevision !== (row?.revision ?? 0) || prior?.run.state === "running") throw new TeamError("conflict");
    checkPrivateText([token, cmd.lease], key, task.session);
    data = { runId: randomUUID(), step: cmd.step!, session: task.session, taskRevision: task.revision,
      state: "running", startedAt: now, updatedAt: now };
  } else {
    if (!prior?.sameClaim || row.author !== member || prior.run.runId !== cmd.runId || prior.run.state === "stale")
      throw new TeamError("conflict");
    const state = ({ heartbeat: "running", succeed: "succeeded", fail: "failed", cancel: "cancelled" } as const)[action];
    if (prior.run.state !== "running") {
      if (prior.run.state === state && prior.run.exitCode === exitCode) return prior.run;
      throw new TeamError("conflict");
    }
    if (action === "heartbeat" && Date.parse(now) - Date.parse(prior.run.updatedAt) < 20_000) return prior.run;
    data = { ...prior.data, state, updatedAt: now, ...(exitCode !== undefined && { exitCode }) };
  }
  const revision = append(row?.revision ?? 0, data);
  const { taskRevision, ...visible } = data;
  return { project, key, member, revision, ...visible };
}
