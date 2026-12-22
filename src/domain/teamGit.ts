/** 唯一可进入共享进度的 Git 字段。仓库别名由人提供，绝不从 URL 或路径推断。 */
export interface GitSummary {
  provider: "github" | "codeup" | "git";
  repository?: string;
  commit: string;
  added: number;
  modified: number;
  deleted: number;
}
export interface GitPosition {
  branchHash: string;
  commit: string;
}
