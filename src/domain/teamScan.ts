export interface Endpoint {
  repo: string;
  source: string;
  server: boolean;
  method: string;
  path: string;
  symbol?: string;
  downstream?: string;
}

export type ScanKind = "stack" | "rule" | "archive" | "api" | "table" | "impact";

export interface ScanItem {
  kind: ScanKind;
  repo: string;
  source: string;
  title: string;
  summary: string;
}

export interface ScanRepository {
  repo: string;
  files: number;
  skipped: number;
  truncated: boolean;
  limits?: Partial<Record<"bytes" | "knowledge" | "entries" | "depth", number>>;
}

export interface ScanReport {
  version: 1;
  preview: true;
  repositories: ScanRepository[];
  items: ScanItem[];
  scan?: ScanProgress;
}

export interface ScanProgress {
  mode: "full" | "incremental" | "resume";
  complete: boolean;
  batches: number;
  parsed: number;
  reused: number;
}

export interface ScanOptions {
  kind?: string;
  repo?: string;
  query?: string;
  full?: boolean;
  incremental?: boolean;
  resume?: boolean;
  maxBatches?: number;
}
