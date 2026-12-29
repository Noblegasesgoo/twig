import { z } from "zod";
import type { TeamArchive } from "../domain/types.js";
import { nonblank, TeamError } from "./teamAdmin.js";
import { checkPrivateText } from "./teamMessages.js";

const fragment = nonblank(32768);
export const archiveEdits = z.array(z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("replace"), document: z.enum(["requirements", "contract", "progress", "checklist"]),
    before: fragment, after: z.union([fragment, z.literal("")]),
  }),
  z.strictObject({
    op: z.literal("append"), document: z.enum(["decisions", "sessions"]), text: fragment,
  }),
  z.strictObject({
    op: z.literal("check"), label: fragment.regex(/^[^\r\n]+$/), checked: z.boolean(),
  }),
])).min(1).max(20);

// Only top-level Markdown tasks are eligible. Do not reserialize unrelated Markdown.
function setCheck(source: string, label: string, checked: boolean) {
  let position: number | undefined;
  let fence: string | undefined;
  let htmlEnd: RegExp | undefined;
  let childIndent = 4;
  const target = label.trim();
  // Markdown lines end at CR or LF, not at Unicode separators in the middle of a label.
  for (const { 0: raw, index } of source.matchAll(/[^\r\n]+/g)) {
    const line = index === 0 ? raw.replace(/^\uFEFF/, "") : raw;
    if (htmlEnd) {
      if (htmlEnd.test(line)) htmlEnd = undefined;
      continue;
    }
    const marker = /^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && /^[ \t]*$/.test(marker[2])) fence = undefined;
      continue;
    }
    // An indented continuation belongs to the preceding list item (including its code fences).
    if (/^[ \t]*$/.test(line) || line.startsWith(" ".repeat(childIndent)) || /^ {0,3}\t/.test(line)) continue;
    childIndent = 4;
    if (marker && !(marker[1][0] === "\x60" && marker[2].includes("\x60"))) {
      fence = marker[1];
      continue;
    }
    // HTML comments and raw blocks can contain fenced code or checkbox examples.
    if (/^ {0,3}<!--/.test(line)) {
      if (!line.includes("-->")) htmlEnd = /-->/;
      continue;
    }
    const rawTag = /^ {0,3}<(pre|script|style|textarea)(?=[ \t>]|$)/i.exec(line);
    if (rawTag) {
      const end = new RegExp("</" + rawTag[1] + ">", "i");
      if (!end.test(line)) htmlEnd = end;
      continue;
    }
    const item = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))([ \t]+|$)/.exec(line);
    if (!item) continue;
    const width = item[1].length;
    let column = width;
    for (const char of item[2]) column += char === "\t" ? 4 - column % 4 : 1;
    const padding = column - width;
    childIndent = Math.min(4, width + (padding > 4 ? 1 : padding || 1));
    if (padding > 4 || !/[-*+]$/.test(item[1])) continue;
    const match = /^\[[ xX]\][ \t]+([^\r\n]+)$/.exec(line.slice(item[0].length));
    if (!match || match[1].trim() !== target) continue;
    if (position !== undefined) throw new TeamError("conflict");
    position = index + (raw.length - line.length) + item[0].length + 1;
  }
  if (position === undefined) throw new TeamError("conflict");
  if ((source[position] !== " ") === checked) return source;
  return source.slice(0, position) + (checked ? "x" : " ") + source.slice(position + 1);
}

// KMP keeps repeated Markdown fragments linear and detects overlapping matches (e.g. aa in aaa).
function uniqueOffset(source: string, before: string) {
  const prefix = new Uint32Array(before.length);
  for (let i = 1, n = 0; i < before.length; i++) {
    while (n && before[i] !== before[n]) n = prefix[n - 1];
    if (before[i] === before[n]) n++;
    prefix[i] = n;
  }
  let at = -1;
  for (let i = 0, n = 0; i < source.length; i++) {
    while (n && source[i] !== before[n]) n = prefix[n - 1];
    if (source[i] === before[n]) n++;
    if (n !== before.length) continue;
    if (at !== -1) throw new TeamError("conflict");
    at = i + 1 - n;
    n = prefix[n - 1];
  }
  if (at === -1) throw new TeamError("conflict");
  return at;
}

// Only format the server-supplied member ID. The completed documents still pass the
// normal credential check. A middle dot is outside the member ID alphabet.
function authorLabel(author: string) {
  try {
    checkPrivateText([], author);
    // Avoid joining a trailing Bearer with the first word of the entry.
    return /\bbearer$/i.test(author) ? "[" + author + "]" : author;
  } catch (error) {
    if (!(error instanceof TeamError) || error.code !== "invalid") throw error;
    return "[" + author.match(/.{1,8}/g)!.join("·") + "]";
  }
}

/** Apply to a private copy. A later conflict discards the entire batch before persistence. */
export function editDocuments(previous: TeamArchive["documents"], edits: z.infer<typeof archiveEdits>,
  author: string, createdAt: string) {
  const next = { ...previous };
  for (const edit of edits) {
    if (edit.op === "check") {
      next.checklist = setCheck(next.checklist, edit.label, edit.checked);
      continue;
    }
    const source = next[edit.document];
    if (edit.op === "append") {
      const newline = source.includes("\r\n") ? "\r\n" : "\n";
      const gap = source.endsWith("\n") ? newline : newline + newline;
      next[edit.document] = source + gap + "## " + createdAt + " · " + authorLabel(author) + newline + newline + edit.text + newline;
    } else {
      const at = uniqueOffset(source, edit.before);
      // Literal replacement also preserves dollar signs and backslashes in pasted text.
      next[edit.document] = source.slice(0, at) + edit.after + source.slice(at + edit.before.length);
    }
    if (next[edit.document].length > 32768) throw new TeamError("invalid");
  }
  return next;
}
