/** 业务数据源的授权粒度为项目内的表与列。连接凭据不进入返回类型。 */
export interface SourceTable { table: string; columns: string[] }
export interface SourceConfig {
  engine: "postgresql" | "mysql";
  host: string;
  port: number;
  database: string;
  schema: string;
  user: string;
  tls: "verify-full" | "disable";
}
export interface IntegrationBase {
  id: string;
  name: string;
  revision: number;
  updatedAt: string;
  status: "active" | "revoked";
}
export interface SourceItem extends IntegrationBase, SourceConfig {
  kind: "source";
  project: string;
  tables: SourceTable[];
}
export interface PlatformItem extends IntegrationBase {
  kind: "secret";
  platform: string;
  type: "secret_key" | "token";
}
export type Integration = PlatformItem | SourceItem;
