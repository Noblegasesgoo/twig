import type { ScanItem } from "../domain/teamScan.js";

// Split only top-level commas. Never retain literal values, defaults, or row data.
function columns(definition: string): string[] {
  const fields: string[] = [];
  let depth = 1;
  let start = 0;
  for (let i = 0; i < definition.length; i++) {
    const ch = definition[i];
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if ((depth === 1 && ch === ",") || !depth) {
      const part = definition.slice(start, i).trim();
      const col = /^["`]?([a-z_]\w{0,62})["`]?\s+([a-z][a-z0-9_]{0,30})(\(\d{1,5}(?:,\s*\d{1,5})?\))?/i.exec(part);
      if (col && !/^(?:primary|key|foreign|constraint|unique|check|index|fulltext)\b/i.test(part)) {
        fields.push(col[1] + " " + col[2] + (col[3] || "") + (/\bprimary\s+key\b/i.test(part) ? " PK" : ""));
      }
      if (!depth) return fields;
      start = i + 1;
    }
  }
  return [];
}

export function* tableFacts(repo: string, file: string, lines: string[]): Generator<ScanItem> {
  const java = /\.java$/i.test(file);
  const sql = /\.sql$/i.test(file);
  const references = new Set<string>();
  for (const [i, line] of lines.entries()) {
    const source = file + ":" + (i + 1);
    if (java) {
      const entity = /@(?:TableName|Table)\(\s*(?:(?:name|value)\s*=\s*)?"([a-z_][\w.]{0,94})"/i.exec(line);
      if (entity) yield { kind: "impact", repo, source, title: entity[1], summary: "实体映射 → " + entity[1] };
      continue;
    }
    if (sql) {
      if (!/\bcreate\s+table\b/i.test(line)) continue;
      const ddl = lines.slice(i, i + 256).join("\n").slice(0, 32_768);
      const create = /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?["`]?([a-z_][\w.]{0,94})["`]?\s*\(/i.exec(ddl);
      if (!create || create.index >= line.length) continue;
      const fields = columns(ddl.slice(create.index + create[0].length));
      if (!fields.length) continue;
      let summary = fields.length + " 列 · ";
      for (const field of fields) {
        if (summary.length + field.length > 1600) { summary += "…"; break; }
        summary += field + ", ";
      }
      yield { kind: "table", repo, source, title: create[1], summary: summary.replace(/, $/, "") };
      continue;
    }
    for (const ref of line.matchAll(/\b(from|join|update|insert\s+into)\s+["`]?([a-z_][\w.]{0,94})/ig)) {
      const title = ref[2];
      if (references.has(title) || ["id", "refid"].includes(title.toLowerCase())) continue;
      references.add(title);
      yield { kind: "impact", repo, source, title, summary: "Mapper " + ref[1].toUpperCase() + " → " + title };
    }
  }
}
