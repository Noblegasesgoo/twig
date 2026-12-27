// Run against the built distribution, including during image build. Only loopback and disposable SQLite.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("TWIG_") || /^(?:https?|all|no)_proxy$/i.test(key)) delete process.env[key];
}
const { TeamService } = await import("../dist/services/teamService.js");
const { startTeamServer } = await import("../dist/mcp/teamServer.js");
const { backupTeam, restoreTeam, verifyTeamBackup } = await import("../dist/services/teamBackup.js");
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "twig-deployment-")));
const original = join(root, "original"), backup = join(root, "backup"), restored = join(root, "restored");
const project = "pilot", member = "alice";

async function doctor(url, expected) {
  const env = { HOME: root, TWIG_TEAM_HOME: join(root, "unused"), TWIG_TEAM_DATABASE_URL: "invalid" };
  const result = await promisify(execFile)(process.execPath, [cli, "team", "doctor", "--url", url], { env, timeout: 20000 })
    .then(data => ({ ...data, code: 0 }), error => error);
  assert.equal(result.code, expected ? 0 : 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, expected);
  assert.equal(report.live, true);
  assert.equal(report.ready, expected);
  assert(!existsSync(env.TWIG_TEAM_HOME));
}

async function check(service, admin, injectFault) {
  const server = await startTeamServer(service, { host: "127.0.0.1", port: 0 });
  try {
    const url = "http://127.0.0.1:" + server.port;
    const get = path => fetch(url + path, { redirect: "error", signal: AbortSignal.timeout(10000) });
    for (const page of ["admin", "join", "messages"]) {
      for (const path of ["/" + page, "/team-assets/" + page + ".js", "/team-assets/" + (page === "join" ? "team" : page) + ".css"]) {
        const asset = await get(path);
        assert.equal(asset.status, 200, path);
        assert((await asset.text()).length > 0);
      }
    }
    const report = async () => {
      const response = await fetch(url + "/admin/readiness", {
        method: "POST", body: "{}", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + admin },
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert((await report()).ready);
    if (injectFault) {
      const fault = join(original, "tasks");
      writeFileSync(fault, "temporary conflict", { flag: "wx" });
      const probe = await get("/readyz");
      assert.equal(probe.status, 503);
      assert.deepEqual(await probe.json(), { ok: false });
      assert((await report()).checks.some(c => c.id === "archives" && c.status === "fail"));
      await doctor(url, false);
      unlinkSync(fault);
    }
    await doctor(url, true);
  } finally { await server.close(); }
}

try {
  const first = new TeamService(original);
  let admin, token, policy, audit;
  try {
    first.addProject(project, "Pilot");
    token = first.addMember(member);
    first.grant(project, member, "editor");
    admin = first.adminRotate();
    const archive = first.archiveWrite(token, { project, key: "pilot", title: "部署演练", expectedRevision: 0 });
    assert.equal(Object.keys(archive.documents).length, 6);
    policy = first.hostPermissions({ project, member, action: "update", expectedRevision: 0, denied: ["records"] });
    audit = first.adminOverview(admin, {}).audit;
    await check(first, admin, true);
  } finally { first.close(); }
  const { sha256 } = backupTeam(original, backup);
  verifyTeamBackup(backup, sha256);
  restoreTeam(backup, restored, { sha256, dryRun: true });
  assert(!existsSync(restored));
  restoreTeam(backup, restored, { sha256 });
  const second = new TeamService(restored);
  try {
    assert.deepEqual(second.hostPermissions({ project, member }), policy);
    assert.deepEqual(second.adminOverview(admin, {}).audit, audit);
    assert.equal(second.archiveRead(token, { project, key: "pilot" }).title, "部署演练");
    const fresh = second.adminRotate();
    assert.throws(() => second.adminReadiness(admin, {}));
    const rotated = second.rotate(member);
    assert(!second.authenticate(token));
    assert.deepEqual(second.permissions(rotated, { project }).denied, ["records"]);
    await check(second, fresh, false);
  } finally { second.close(); }
  console.log("PASS · SQLite · UI assets · 503 recovery · doctor · verified restore · audit · permissions · credential rotation");
} finally {
  rmSync(root, { recursive: true, force: true });
}
