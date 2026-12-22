// Run after build. All users, credentials, approvals and state live in this disposable fixture.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TeamService } from "../dist/services/teamService.js";
import { startTeamServer } from "../dist/mcp/teamServer.js";

for (const name of Object.keys(process.env)) if (name.startsWith("TWIG_TEAM_")) delete process.env[name];
const fixture = [
  { kind: "api", repo: "backend", source: "src/Checkout.java:18", title: "POST /checkout", summary: "server" },
  { kind: "api", repo: "frontend", source: "src/cart.ts:15", title: "POST /checkout", summary: "client" },
  { kind: "impact", repo: "frontend", source: "src/cart.ts:15", title: "checkout", summary: "client → server" },
];
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--reviewed-preview")) {
  throw new Error("Expected --reviewed-preview <filtered local scan.json>");
}
const report = args.length ? JSON.parse(readFileSync(args[1], "utf8")) : { version: 1, preview: true, items: fixture };
assert.ok(report.preview === true && report.version === 1 && report.items.length === 3);
const items = report.items;
const paths = ["backend", "frontend"].map(repo => {
  const api = items.find(x => x.kind === "api" && x.repo === repo);
  assert.ok(api, "Need one reviewed API per repository");
  return repo + "/" + api.source.replace(/:\d+$/, "");
});
assert.ok(items.some(x => x.kind === "impact"));
const dir = mkdtempSync(join(tmpdir(), "twig-cooperation-"));
const project = "sandbox";
const clients = [];
let service, server;
async function close() {
  await Promise.all(clients.splice(0).map(c => c.close()));
  await server?.close();
  service?.close();
  server = service = undefined;
}
try {
  service = new TeamService(dir);
  const admin = service.adminRotate();
  service.addProject(project, "Collaboration");
  const members = ["api", "ui", "verify", "peer"];
  const tokens = members.map(member => {
    const token = service.addMember(member);
    service.grant(project, member, "editor");
    return token;
  });
  const open = async () => {
    server = await startTeamServer(service, { port: 0 });
    const origin = "http://127.0.0.1:" + server.port;
    await Promise.all(tokens.map(async (token, i) => {
      const client = clients[i] = new Client({ name: members[i], version: "2.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }));
    }));
    return async command => {
      const response = await fetch(origin + "/admin/library", {
        method: "POST", redirect: "error", headers: { Origin: origin, Authorization: "Bearer " + admin,
          "Content-Type": "application/json" }, body: JSON.stringify({ project, ...command }),
      });
      assert.equal(response.status, 200, command.action);
      return response.json();
    };
  };
  const call = async (i, name, input = {}, expected) => {
    const result = await clients[i].callTool({ name, arguments: { project, ...input } });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(result.isError ? parsed.code : undefined, expected, name);
    return parsed;
  };
  const manage = await open();
  const compared = await manage({ action: "compare", items });
  await manage({ action: "import", confirmed: true,
    items: items.map((item, i) => ({ ...item, expectedRevision: compared[i].expectedRevision })) });
  await manage({ action: "policy", expectedRevision: 0, repositories: ["backend", "frontend"],
    requireScope: true, requireReview: true, standard: "Verify both ends",
    overrides: [{ repo: "frontend", standard: "Verify client contract" }] });
  const start = await Promise.all(members.map((_, i) => call(i, "team_start")));
  assert.ok(start.every((s, i) => s.member === members[i] && s.knowledge.items.length === 3 &&
    s.knowledge.policy.overrides.length === 1));
  console.log("PASS 4 HTTP MCP identities, reviewed API pair, impact and effective policy");
  const write = (i, key, action, expectedRevision, opts = {}, error) =>
    call(i, "team_task_write", { key, action, expectedRevision, ...opts }, error);
  for (const key of members) await write(0, key, "create", 0, {
    title: key, ...(key === "verify" && { dependsOn: ["api", "ui"] }),
  });
  const claim = (i, key, path, rev = 1, error) =>
    write(i, key, "claim", rev, { scope: [path], session: "client-" + i }, error);
  const [api, ui] = await Promise.all([claim(0, "api", paths[0]), claim(1, "ui", paths[1])]);
  await claim(3, "peer", paths[0], 1, "conflict");
  assert.equal((await call(3, "team_task_check", { key: "peer", scope: [paths[0]] })).conflicts[0].key, "api");
  await claim(2, "verify", "frontend/test", 1, "conflict");
  await write(0, "api", "handoff", 2, { lease: api.lease, progress: "review contract", to: "peer" });
  const peer = await claim(3, "api", paths[0], 3);
  await write(0, "api", "renew", 4, { lease: api.lease }, "conflict");
  console.log("PASS parallel repos, overlap refused, dependency blocking, handoff and stale lease refusal");
  for (const [i, key, active] of [[3, "api", peer], [1, "ui", ui]]) {
    const { lease } = active;
    const updated = await write(i, key, "progress", active.revision, { lease, progress: "fixture reviewed" });
    await write(i, key, "complete", updated.revision, { lease }, "review_required");
    await manage({ action: "gate", key, taskRevision: updated.revision, policyRevision: 1,
      approve: true, expectedRevision: 0, evidence: "synthetic acceptance" });
    assert.equal((await call(i, "team_task_check", { key })).review, "approved");
    await write(i, key, "complete", updated.revision, { lease });
  }
  const qa = await claim(2, "verify", "frontend/test");
  assert.equal(qa.owner, "verify");
  console.log("PASS approval required, independent admin verification, dependencies released");
  await close();
  service = new TeamService(dir);
  await open();
  const changes = await call(2, "team_changes", { after: start[2].changeCursor, limit: 20 });
  assert.ok(changes.items.some(x => x.unblocked?.includes("verify")));
  assert.equal((await call(2, "team_knowledge", { kind: "impact" })).items.length, 1);
  await write(2, "verify", "renew", qa.revision, { lease: qa.lease });
  service.ungrant(project, "verify");
  await call(2, "team_start", {}, "forbidden");
  assert.equal((await call(3, "team_task_check", { key: "verify", scope: ["frontend/test"] })).canClaim, true);
  console.log("PASS restart, catch-up, lease continuity, revocation and reassignment");
} finally {
  await close();
  rmSync(dir, { recursive: true, force: true });
}
