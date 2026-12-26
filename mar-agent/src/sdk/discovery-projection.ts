import { createHash } from 'node:crypto';
import { stableToolDefinition } from '../model/tool-definition-projection.js';
import { allowsDirectTool, allowsToolCaller } from '../session/tool-callers.js';
import { markupText } from '../prompts/markup.js';
import type { ContextualWorldState } from '../runtime/context/world-state.js';
import type { SessionModelMessage as Message } from '../session/model-request.js';
import type { ClientToolDefinition } from '../tools/contracts.js';
import { projectCodeModeSearchResult } from '../session/code-mode-search-projection.js';
import { toolSearchCallIds } from '../tools/mcp/history.js';
import { projectPermissionTool } from '../tools/permissions.js';

/** Bind text to a delivered receipt, not to a live tool handle. Never use this view for dispatch. */
export function discoveryDeliveries(
  messages: readonly Message[],
  entries: ContextualWorldState['entries'],
  tools: readonly ClientToolDefinition[],
  codeMode: boolean,
  autoPermission: boolean
): ContextualWorldState['entries'] {
  const live = new Map(tools.map((t) => [t.name, t]));
  const calls = toolSearchCallIds(messages);
  const previous = new Map<string, { revision: string; index: number }>();
  for (const entry of entries)
    for (const [name, revision] of entry.discovery?.items ?? [])
      previous.set(name, { revision, index: entry.index });
  const first = new Map<string, { id: string; index: number }>();
  const native = new Map<string, ClientToolDefinition>();
  for (const [index, m] of messages.entries()) {
    if (m.mcpDiscovery)
      for (const name of m.mcpDiscovery.names) {
        // A fresh search after withdrawal starts a new delivery interval. Its
        // receipt, not the historical one, must receive acknowledgement.
        const prior = previous.get(name);
        const anchor = first.get(name);
        if (
          !anchor ||
          (prior?.revision === '' && anchor.index <= prior.index && index >= prior.index)
        )
          first.set(name, { id: m.mcpDiscovery.id, index: index + 1 });
      }
    if (m.role === 'tool' && calls.has(m.callId ?? ''))
      for (const tool of m.toolSearchTools ?? []) native.set(tool.name, tool);
  }
  if (!first.size && !native.size) return [];
  const groups = new Map<
    string | undefined,
    { tools: ClientToolDefinition[]; items: [string, string][] }
  >();
  const removed: string[] = [];
  const render = (definitions: ClientToolDefinition[]) =>
    projectCodeModeSearchResult(
      { role: 'user', content: '', toolSearchTools: definitions },
      codeMode
    );
  for (const name of new Set([...first.keys(), ...native.keys()])) {
    const current = live.get(name);
    const visible = current && render([current]);
    const prior = previous.get(name)?.revision;
    if (!current || !visible?.toolSearchTools?.length) {
      if (prior || (prior === undefined && native.has(name))) removed.push(name);
      continue;
    }
    const revision = fingerprint(visible);
    if (prior === revision) continue;
    const original = native.get(name);
    if (
      prior === undefined &&
      original &&
      !first.has(name) &&
      revision ===
        fingerprint(render([autoPermission ? projectPermissionTool(original) : original]))
    )
      continue;
    const anchor = first.get(name);
    const id = anchor?.id;
    let group = groups.get(id);
    if (!group) {
      group = {
        tools: [],
        items: []
      };
      groups.set(id, group);
    }
    group.tools.push(current);
    group.items.push([name, revision]);
  }

  const added: ContextualWorldState['entries'] = [];
  for (const [id, { tools: definitions, items }] of groups) {
    const projected = render(definitions);
    const body = discoveryText(projected);
    added.push({
      // A receipt can predate several completed requests. Anchor at first
      // delivery rather than splicing a newly visible definition into history.
      index: messages.length,
      kind: 'mcp',
      content: markupText('mcp_discovery', body),
      discovery: { id, items }
    });
  }
  if (removed.length)
    added.push({
      index: messages.length,
      kind: 'mcp',
      content: markupText(
        'mcp_discovery',
        JSON.stringify({ removed, notice: 'These earlier definitions no longer apply.' })
      ),
      discovery: { items: removed.map((name) => [name, '']) }
    });
  return added;
}

function discoveryText(message: Message) {
  return (
    message.content ||
    JSON.stringify({
      tools: message.toolSearchTools?.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema
      }))
    })
  );
}

function fingerprint(message: Message) {
  return createHash('sha256').update(discoveryText(message)).digest('hex');
}

/** Only a paired native result can advertise an executable definition. */
export function projectSearchOutput(
  message: Message,
  paired: ReadonlySet<string>,
  byName: ReadonlyMap<string, ClientToolDefinition>,
  codeMode: boolean,
  autoPermission: boolean
): Message {
  if (!message.toolSearchTools) {
    return message;
  }
  if (!paired.has(message.callId ?? '')) {
    const { toolSearchTools: _unpaired, ...rest } = message;
    return rest;
  }
  // Pair the real call with its historical result. A removed tool must never
  // be advertised as a native executable definition on a later request.
  const definitions = message.toolSearchTools.flatMap((original) => {
    const current = byName.get(original.name);
    if (!current) return [];
    const historical = stableToolDefinition(
      autoPermission ? projectPermissionTool(original) : original
    );
    // Executable schemas and placement must follow the live binding. Ordinary
    // metadata can remain at its original position, with a later text update.
    if (
      allowsDirectTool(current, codeMode) !== allowsDirectTool(historical, codeMode) ||
      allowsToolCaller(current, 'programmatic') !== allowsToolCaller(historical, 'programmatic') ||
      (allowsDirectTool(current, codeMode) &&
        JSON.stringify(current.inputSchema) !== JSON.stringify(historical.inputSchema))
    )
      return [current];
    return [historical];
  });
  return projectCodeModeSearchResult({ ...message, toolSearchTools: definitions }, codeMode);
}
