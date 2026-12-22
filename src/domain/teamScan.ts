export type ScanKind = "stack" | "rule" | "archive" | "api" | "table" | "impact";

export interface ScanItem {
  kind: ScanKind;
  repo: string;
  source: string;
  title: string;
  summary: string;
}

export interface ScanReport {
  version: 1;
  preview: true;
  repositories: { repo: string; files: number; skipped: number; truncated: boolean }[];
  items: ScanItem[];
}

export interface ScanOptions {
  kind?: string;
  repo?: string;
  query?: string;
}
