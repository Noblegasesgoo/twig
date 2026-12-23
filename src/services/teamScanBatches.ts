import { createHash, hash } from "node:crypto";
import { z } from "zod";
import type { ScanItem, ScanKind, ScanOptions, ScanProgress } from "../domain/teamScan.js";
import { openScanJoins } from "../storage/repositories.js";
import { openScanCache } from "./teamScanCache.js";
import { IndexBudget, scanLimits } from "./teamScanBudget.js";
import { apiKey, KnowledgeIndex, type FileLinks, type LinkSource } from "./teamScanKnowledge.js";

const location = z.strictObject({ repo: z.string(), source: z.string() });
const fileResult = z.strictObject({
  items: z.array(location.extend({
    kind: z.enum(["api", "table", "rule", "impact", "archive", "stack"]),
    title: z.string(), summary: z.string(),
  })),
  links: z.strictObject({
    routes: z.array(location.extend({
      server: z.boolean(), method: z.string(), path: z.string(),
      symbol: z.string().optional(), downstream: z.string().optional(),
    })),
    uses: z.array(z.tuple([z.string().regex(/^[a-f0-9]{64}$/), z.array(location).max(3)])),
  }).optional(),
});

type Result = { items: ScanItem[]; links?: FileLinks };
type Root = { repo: string; root: string };
interface Selection {
  wants(kind: ScanKind): boolean;
  safe(value: string): boolean;
  matches(item: ScanItem): boolean;
  add(item: ScanItem): void;
}

function restore(json: string, repo: string, source: string): Result {
  try {
    const data = fileResult.parse(JSON.parse(json));
    function valid(loc: { repo: string; source: string }) {
      return loc.repo === repo && loc.source.replace(/:\d+$/, "") === source;
    }
    if (data.items.every(valid) && (!data.links ||
      (data.links.routes.every(valid) && data.links.uses.every(([, refs]) => refs.every(valid))))) return data;
  } catch { /* Never include cached fields in errors. */ }
  throw new Error("本地扫描缓存内容无效，请移走缓存后重新扫描");
}

export const paused = Symbol("scan paused");

// Batches bound parsing work, not the size of the final preview. Cache entries
// contain only file-local facts. All cross-file joins are rebuilt every run.
export class ScanBatches {
  readonly progress: ScanProgress;
  readonly bytes = { remaining: scanLimits.bytes };
  private slots = new IndexBudget();
  private entries = 0;
  private files = 0;
  private pending = false;
  private crossed = 0;
  private saved = 0;
  private readonly cache?: ReturnType<typeof openScanCache>;
  private readonly joins?: ReturnType<typeof openScanJoins>;

  constructor(roots: Root[], private readonly options: ScanOptions,
    private readonly selection: Selection) {
    const mode = options.resume ? "resume" : options.incremental ? "incremental" : "full";
    this.progress = { mode, complete: false, batches: 1, parsed: 0, reused: 0 };
    this.slots.remaining = scanLimits.knowledge;
    if (mode !== "full") {
      // Bump the format on parser, safety-filter or serialization changes.
      const identity = hash("sha256", JSON.stringify(["twig-scan-v3", roots, options.kind, options.repo, options.query]));
      this.cache = openScanCache(roots.map(r => r.root), identity, mode === "resume");
    }
    try {
      if (selection.wants("impact")) this.joins = openScanJoins();
    } catch (error) {
      this.cache?.close();
      throw error;
    }
  }

  private advance() {
    if (this.pending) {
      this.cache?.checkpoint();
      this.pending = false;
      this.saved += 1 + this.crossed;
      this.crossed = 0;
      if (this.options.maxBatches && this.saved >= this.options.maxBatches) throw paused;
    }
    this.progress.batches++;
    this.entries = this.files = 0;
    this.bytes.remaining = scanLimits.bytes;
    this.slots.remaining = scanLimits.knowledge;
  }

  entry() {
    if (this.crossed || this.entries >= 50_000) this.advance();
    this.entries++;
  }

  // Called only for eligible files, before reading any bytes. Stop between
  // files, never publish a partial set of facts from a single file.
  beforeRead(size: number) {
    if (size > this.bytes.remaining || this.files >= 1024 || !this.slots.remaining) this.advance();
    this.files++;
  }

  file(repo: string, source: string, { body, bytes }: { body: string; bytes: Buffer },
    selected: boolean, technical: boolean, nonTechnical: () => ScanItem[]) {
    // Hash the raw bytes before the shared read buffer is reused. Decoding strips a leading BOM.
    const key = this.cache ? createHash("sha256").update(JSON.stringify([repo, source]))
      .update(bytes).digest("hex") : "";
    const cached = this.cache?.get(key);
    let result: Result;
    if (cached !== undefined) {
      result = restore(cached, repo, source);
      this.progress.reused++;
    } else {
      result = { items: [] };
      if (technical) {
        const index = new KnowledgeIndex(this.slots, item => result.items.push(item),
          this.selection.safe, this.selection.wants);
        const work = index.inspect(repo, source, body, selected);
        // A dense file can span more than one 30k window. Resume the same
        // parser and checkpoint only after the file has finished.
        while (!work.next().done) {
          this.crossed++;
          this.progress.batches++;
          this.slots.remaining = scanLimits.knowledge;
        }
        if (this.joins) result.links = index.fileLinks();
      } else result.items = nonTechnical();
      if (this.cache) {
        result.items = result.items.filter(this.selection.matches);
        this.cache.put(key, JSON.stringify(result));
      }
      this.pending = true;
      this.progress.parsed++;
    }
    result.items.forEach(this.selection.add);
    if (this.joins && result.links) {
      for (const route of result.links.routes) {
        this.joins.add(route.server ? "server" : "client", apiKey(route.method, route.path), JSON.stringify(route));
      }
      for (const [key, refs] of result.links.uses) {
        for (const ref of refs) this.joins.add("use", key, JSON.stringify(ref));
      }
    }
  }

  finish(index: KnowledgeIndex) {
    const db = this.joins;
    if (db) {
      const graph: LinkSource = {
        clients: (function* () { for (const value of db.clients()) yield JSON.parse(value); })(),
        serversFor: key => {
          const rows = db.find("server", key, 4);
          return rows.length ? rows.map(value => JSON.parse(value)) : undefined;
        },
        usesFor: key => db.find("use", key, 3).map(value => JSON.parse(value)),
      };
      index.link(graph);
    }
    this.cache?.finish();
    this.progress.complete = true;
  }

  close() {
    try { this.joins?.close(); }
    finally { this.cache?.close(); }
  }
}
