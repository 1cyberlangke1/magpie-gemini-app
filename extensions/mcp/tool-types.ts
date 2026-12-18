// 输入/输出：MCP 工具凭据视图；预期：保留扩展字段，兼容 Magpie 认证适配器。
export interface McpCredential {
  type: string;
  refresh: string;
  access: string;
  expires: number;
  subscriptionTier: string;
  subscriptionRpc?: string | undefined;
  accountKey?: string | undefined;
  accountId?: string | undefined;
  accountEmail?: string | undefined;
  readOnlyExternal: boolean;
  diskRefresh: string;
  accountEpoch: number;
  [key: string]: unknown;
}
