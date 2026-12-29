import type { Endpoint } from "./teamScan.js";

export type WebRequest = Pick<Endpoint, "method" | "path" | "server" | "symbol"> & { line: number };

// Per-file facts only. Cross-file links are resolved against the current scan.
export interface GraphFacts {
  facts: GraphUnit;
  routes: Endpoint[];
  complete: boolean;
}

// Local static analysis facts. Never retain source bodies or absolute paths.
export interface GraphSymbol {
  name: string;
  line: number;
  end: number;
  exported?: string[];
  owner?: string;
  nonVirtual?: boolean;
}
export interface GraphCall {
  from: GraphSymbol;
  target?: GraphSymbol;
  line: number;
  name: string;
  module?: string;
  owner?: string;
}
export interface GraphUnit {
  symbols: GraphSymbol[];
  calls: GraphCall[];
  imports: { module: string; line: number }[];
  // Java class names, and classes/interfaces implemented by them.
  types?: { name: string; bases: string[] }[];
  // Spring client contracts may use the same mappings as controllers.
  interfaceRanges?: { start: number; end: number }[];
  // Mapping line → class annotation line (self for the class, zero for no prefix).
  mappingBases?: Map<number, number>;
  // Enclosing function or route handler. null means ambiguous.
  httpSites?: Map<number, { from?: GraphSymbol; handler?: GraphSymbol } | null>;
  truncated?: boolean;
  skipped?: boolean;
}

export interface GraphNode {
  id: string;
  kind: "file" | "symbol" | "endpoint";
  repo: string;
  source: string;
  line: number;
  name: string;
}
export interface GraphEdge {
  from: string;
  to: string;
  kind: "imports" | "depends" | "calls" | "requests" | "handles";
  evidence: "relative" | "local" | "type" | "implementation" | "route" | "gateway";
  line: number;
}
export interface GraphOptions {
  repo?: string;
  kind?: GraphNode["kind"];
  cross_repo?: boolean;
  query?: string;
  focus?: string;
  direction?: "upstream" | "downstream" | "both";
  depth?: number;
  limit?: number;
}
