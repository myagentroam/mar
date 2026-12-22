import { conversationBrowserKey, type BrowserCapability } from '@myagentroam/protocol';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserNodeService } from '../browser/browser-node-service.js';
import {
  sandboxBrowserAccessPath,
  type BrowserToolAction
} from '../browser/browser-agent-access.js';
import type { BrowserSessionKey } from '../browser/browser-session-service.js';
import { sandboxCommands } from '../bundled-commands.js';

export interface ConversationBrowserAccess {
  capability(): BrowserCapability | undefined;
  close(id?: string): Promise<void>;
  allowed(scope: BrowserSessionKey, signal: AbortSignal): Promise<boolean>;
  execute: BrowserNodeService['agentAction'];
}

export function conversationBrowserCapability(
  owner: ConversationBrowserAccess | undefined,
  network: 'UNRESTRICTED' | 'NONE'
) {
  return network === 'UNRESTRICTED' ? owner?.capability() : undefined;
}

/** Select commands, mounts and the Host tool together. A preference change alters
 * the SDK sandbox profile, so the old CLI namespace cannot be reused. */
export async function prepareConversationBrowser(input: {
  owner: ConversationBrowserAccess | undefined;
  network: 'UNRESTRICTED' | 'NONE';
  enabled: boolean;
  interactive: boolean;
  userId: number;
  conversation: { id: string; templateId: string };
  root: string;
  sourceWorkspacePath: string;
  signal: AbortSignal;
}): Promise<{
  bundled: ReturnType<typeof sandboxCommands>;
  browserUse?: BrowserToolAction;
}> {
  const { owner, conversation, signal, sourceWorkspacePath } = input;
  if (input.network === 'NONE') {
    return { bundled: sandboxCommands(sourceWorkspacePath, 'none') };
  }
  if (!input.enabled) return { bundled: sandboxCommands(sourceWorkspacePath, 'cli') };
  const bundled = sandboxCommands(sourceWorkspacePath, 'shared');
  if (
    !input.interactive ||
    !owner ||
    !conversationBrowserCapability(owner, input.network) ||
    !bundled.mounts.length
  )
    return { bundled };
  const directory = join(input.root, 'browser-access');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  bundled.mounts.push({ source: directory, destination: sandboxBrowserAccessPath });
  const scope = {
    userId: input.userId,
    workspaceId: conversationBrowserKey(conversation.id, conversation.templateId)
  };
  const execution = {
    signal,
    sandboxDirectory: directory,
    allowed: (check: AbortSignal) => owner.allowed(scope, check)
  };
  return {
    bundled,
    browserUse: async (action, call) => {
      const result = await owner.execute(scope, action, execution, call);
      return { content: JSON.stringify(result) };
    }
  };
}
