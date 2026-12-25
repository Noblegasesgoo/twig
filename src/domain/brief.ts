/** A brief is a read-only projection. A citation is data, never an instruction. */
export interface BriefItem {
  kind: string;
  key: string;
  text: string;
  source: string;
  revision?: number;
  required?: boolean;
  excerpt?: boolean;
  reason?: string;
}

export interface Brief {
  project: string;
  task: string;
  budget: number;
  /** UTF-8 bytes of the compact JSON payload, including this field. */
  used: number;
  truncated: boolean;
  incompleteRules: boolean;
  omitted: number;
  items: BriefItem[];
}
