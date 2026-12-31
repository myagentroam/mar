import type { PersonalAgentCommand } from '@myagentroam/protocol';

// Server projection for both CLI transports. A workspace-only grant is never a terminal grant.
export interface WorkDirectory {
  nodes(
    userId: number
  ): Promise<readonly { id: string; name: string; connected: boolean; canUseNode: boolean }[]>;
  workspaces(
    userId: number,
    nodeId: string
  ): Promise<readonly { id: string; displayName?: string }[]>;
}
export async function listWorkResources(
  directory: WorkDirectory,
  userId: number,
  command: Extract<PersonalAgentCommand, { action: 'nodes' | 'workspaces' }>
) {
  const nodes = await directory.nodes(userId);
  if (command.action === 'nodes') {
    const { query } = command;
    const exact = query === undefined ? undefined : nodes.find((node) => node.id === query);
    if (exact) return { nodes: [exact], truncated: false };
    const matches = query === undefined ? nodes : nodes.filter((node) => node.name === query);
    return { nodes: matches.slice(0, 100), truncated: matches.length > 100 };
  }
  const workspaces = [];
  for (const node of nodes) {
    if (command.nodeId !== undefined && node.id !== command.nodeId) continue;
    for (const item of await directory.workspaces(userId, node.id)) {
      const name = item.displayName ?? item.id;
      if (command.query && !name.toLowerCase().includes(command.query.toLowerCase())) continue;
      if (workspaces.length === 100) return { workspaces, truncated: true };
      workspaces.push({
        nodeId: node.id,
        workspaceId: item.id,
        name,
        connected: node.connected
      });
    }
  }
  return { workspaces, truncated: false };
}
