/** 跨进程竞态测试子进程：对指定 db 文件执行一次锁获取、会话追加或决策追加，结果以 JSON 打到 stdout。 */
import { openDb } from "../../src/storage/db.js";
import { Repositories } from "../../src/storage/repositories.js";

const [dbFile, sessionId, mode] = process.argv.slice(2);
const repos = new Repositories(openDb(dbFile));
const projectId = repos.listProjects()[0].id;

if (mode === "lock") {
  console.log(JSON.stringify(repos.acquireLock(projectId, "race-feat", sessionId)));
} else if (mode === "decision") {
  const entry = repos.appendDecision(projectId, "race-feat", `决策${sessionId}`, "正文");
  console.log(JSON.stringify({ seq: entry.seq }));
} else {
  const entry = repos.appendSession(projectId, "race-feat", `会话${sessionId}`, "内容", "2026-12-09T10:00:00+08:00", null);
  console.log(JSON.stringify({ seq: entry.seq }));
}
