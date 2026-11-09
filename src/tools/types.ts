import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolTier } from '../config.js';
import type { ZabbixCredentials } from '../types.js';

export type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export type ToolArgs = Record<string, unknown>;

export interface ToolDef {
  tier: ToolTier;
  /** Opt-in only (ZABBIX_ENABLE_SENSITIVE_TOOLS=1): returns raw metric values or interface details. */
  sensitive: boolean;
  /** The Zabbix API method this tool calls. */
  method: string;
  tool: Tool;
  /** Receives only the arguments declared in `tool.inputSchema.properties`. Returns a JSON-serializable value; output is redacted and truncated by the dispatcher. */
  handler: (args: ToolArgs, creds: ZabbixCredentials) => Promise<unknown>;
}
