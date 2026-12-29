import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { TeamCommitUnknown, type TeamRepositories } from "../storage/repositories.js";
import { checkedPath, readText } from "./dataPaths.js";
import { StagedFiles } from "./stagedFiles.js";
import { requireTeamStorage, type TeamStorageIdentity } from "./teamReadiness.js";

const fileNumber = z.string().regex(/^\d+$/);
const manifest = z.array(z.strictObject({
  folder: z.enum(["records", "tasks", "memories", "audit", "invitations"]),
  id: z.uuid(), dev: fileNumber, ino: fileNumber,
})).min(1);
type Pending = { path: string; files: z.infer<typeof manifest> };

// The marker contains no content, token or database credentials. Write it under the same lock as
// publication, before sending COMMIT. A second process cannot inspect an in-flight transaction.
function reconcile(repos: TeamRepositories, dir: string, original: TeamStorageIdentity, pending: Pending) {
  requireTeamStorage(dir, original);
  const committed = repos.committedFiles(pending.files);
  for (const { folder, id, dev, ino } of pending.files) {
    const path = checkedPath(join(dir, folder, id + ".json"));
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!st && !committed) continue;
    if (!st?.isFile() || String(st.dev) !== dev || String(st.ino) !== ino) throw new Error("待核对的团队档案已变化");
    if (!committed) unlinkSync(path);
  }
  try { unlinkSync(checkedPath(pending.path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return committed;
}

export function recoverTeamFiles(repos: TeamRepositories, dir: string, original: TeamStorageIdentity) {
  const prefix = repos.journalPrefix();
  if (!prefix) return;
  requireTeamStorage(dir, original);
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix) || !z.uuid().safeParse(name.slice(prefix.length)).success) continue;
    repos.write(() => {
      const path = checkedPath(join(dir, name));
      let text: string;
      try { text = readText(path); }
      catch (error) {
        // The original writer can remove the marker after receiving a successful COMMIT.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      reconcile(repos, dir, original, { path, files: manifest.parse(JSON.parse(text)) });
    });
  }
}

export function writeTeamFiles<T>(repos: TeamRepositories, dir: string, original: TeamStorageIdentity,
  apply: (staged: StagedFiles) => T): T {
  const staged = new StagedFiles();
  const prefix = repos.journalPrefix();
  let pending: Pending | undefined;
  let result: T;
  try {
    repos.write(() => {
      requireTeamStorage(dir, original);
      result = apply(staged);
      requireTeamStorage(dir, original);
      if (prefix) {
        const entries = staged.identities();
        if (entries.length) {
          const files = manifest.parse(entries.map(({ target, dev, ino }) => ({
            folder: basename(dirname(target)), id: basename(target, ".json"), dev: String(dev), ino: String(ino),
          })));
          const path = checkedPath(join(dir, prefix + randomUUID()));
          // Publish the complete, synced manifest last. A failed write cannot leave a partial marker.
          staged.add(path, JSON.stringify(files), true);
          pending = { path, files };
        }
      }
      staged.publish();
      requireTeamStorage(dir, original);
    });
  } catch (error) {
    if (error instanceof TeamCommitUnknown) {
      // Disconnect already happened. A failed reconnect leaves the marker for the next startup.
      if (pending && repos.write(() => reconcile(repos, dir, original, pending!))) return result!;
      throw error;
    }
    staged.rollback();
    throw error;
  }
  // Cleanup failure after a successful COMMIT must never run the rollback path.
  if (pending) {
    try { unlinkSync(checkedPath(pending.path)); } catch { /* Another process may have reconciled it. */ }
  }
  return result!;
}
