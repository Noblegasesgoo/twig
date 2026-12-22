import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { Integration } from "../domain/integrations.js";
import { TeamError, id, nonblank } from "./teamAdmin.js";

// Only deployment operators supply the encryption key. Neither the administrator
// token nor a secret stored inside the database is used as a key.
export function masterKey(): Buffer | undefined {
  const { TWIG_TEAM_MASTER_KEY: inline, TWIG_TEAM_MASTER_KEY_FILE: file } = process.env;
  if ((inline === undefined) === (file === undefined)) return;
  try {
    if (file !== undefined) {
      const st = statSync(file);
      if (!st.isFile() || st.size > 128) return;
    }
    const encoded = file === undefined ? inline! : readFileSync(file, "utf8").trimEnd();
    if (!/^[a-zA-Z0-9_-]{43}$/.test(encoded)) return;
    const key = Buffer.from(encoded, "base64url");
    if (key.length === 32 && key.toString("base64url") === encoded) return key;
  } catch { /* Unavailable keys lock integrations without taking down team access. */ }
}

export function allowedHosts(): string[] {
  const list = (process.env.TWIG_TEAM_SOURCE_ALLOW ?? "").split(",").map(s => s.trim().toLowerCase());
  return [...new Set(list.filter(s => /^[a-z0-9][a-z0-9.-]*:[1-9][0-9]{0,4}$/.test(s)
    && Number(s.split(":")[1]) <= 65535))];
}

const label = (max: number) => nonblank(max).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const value = nonblank(4096);
const ident = label(64);
const tables = z.array(z.strictObject({
  table: ident, columns: z.array(ident).min(1).max(20),
})).max(20).refine(list => new Set(list.map(t => t.table)).size === list.length &&
  list.every(t => new Set(t.columns).size === t.columns.length));
const secret = { name: label(64), platform: label(64), type: z.enum(["secret_key", "token"]) };
const source = {
  name: label(64), project: id, engine: z.enum(["mysql", "postgresql"]),
  host: z.string().max(253).regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/).toLowerCase(),
  port: z.int().min(1).max(65535), database: label(63), schema: label(63), user: label(63),
  tls: z.enum(["verify-full", "disable"]),
};
const ref = { id: z.uuid(), expectedRevision: z.int().positive() };
export const adminCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("secret.create"), ...secret, value }),
  z.strictObject({ action: z.literal("source.create"), ...source, value }),
  z.strictObject({ action: z.literal("rotate"), ...ref, value }),
  z.strictObject({ action: z.literal("revoke"), ...ref }),
  z.strictObject({ action: z.literal("catalog"), ...ref }),
  z.strictObject({ action: z.literal("authorize"), ...ref, tables }),
]);
export const sourceQuery = z.strictObject({ project: id, source: z.uuid(), table: ident,
  columns: z.array(ident).min(1).max(20).refine(cols => new Set(cols).size === cols.length),
  limit: z.int().min(1).max(20).optional() });
const base = { id: z.uuid(), revision: z.int().positive(), updatedAt: z.iso.datetime(),
  status: z.enum(["active", "revoked"]) };
const info = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("secret"), ...base, ...secret }),
  z.strictObject({ kind: z.literal("source"), ...base, ...source, tables }),
]);
const stored = z.strictObject({ item: info, sealed: z.string().nullable() });
export type StoredIntegration = z.infer<typeof stored>;

export function unpack(raw: string): StoredIntegration {
  const { item, sealed } = stored.parse(JSON.parse(raw));
  if ((item.status === "active") !== (sealed !== null)) throw new TeamError("internal");
  return { item, sealed };
}

// Authenticate the exact destination, access policy and revision as well as the
// credential. Canonical field order comes from the same schema on both paths.
function aad(item: Integration) {
  return Buffer.from("twig.integration.v1\0" + JSON.stringify(info.parse(item)));
}

export function seal(item: Integration, cleartext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(item));
  const ciphertext = Buffer.concat([cipher.update(cleartext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function openValue(row: StoredIntegration, key = masterKey()): string {
  if (!key || !row.sealed || row.item.status !== "active") throw new TeamError("locked");
  try {
    const bytes = Buffer.from(row.sealed, "base64url");
    if (bytes.length <= 28 || bytes.toString("base64url") !== row.sealed) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
    cipher.setAAD(aad(row.item));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
  } catch {
    throw new TeamError("locked");
  }
}
