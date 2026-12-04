import type { McpInstallationConfiguration, McpRuntimeDescriptor } from '@myagentroam/protocol';
import type { McpServerConfiguration } from '@myagentroam/agent/host/mcp';

/** Runtime-ready MCP installation resolved from Node persistence at execution start. */
export interface NodeMcpInstallation {
  readonly targetKind: 'NODE' | 'WORKSPACE';
  readonly targetId: string;
  readonly catalogEntryId: string;
  readonly serverName: string;
  readonly displayName: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly runtime: McpRuntimeDescriptor;
  readonly configuration: McpInstallationConfiguration;
  readonly installedAt: number;
}

export interface ResolvedMcpServer extends McpServerConfiguration {
  /** Node-only provenance used to enforce reserved namespaces. */
  readonly origin?: 'BUILTIN' | 'USER';
}
