import type { ModelRequest } from '../../../src/model/contracts.js';

/** Match a full wire input without relying on the machine's time zone or wall clock. */
export function receivedUserText(text: string): RegExp {
  const literal = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    String.raw`^<mar_message_context received_at="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d" />\n${literal}$`
  );
}

export function latestUserText(request: ModelRequest): string | undefined {
  const latest = request.messages.findLast(
    (message) => message.contextualBlock?.authority !== 'instruction'
  );
  return latest?.role === 'user' && latest.contextKind === undefined ? latest.content : undefined;
}

/** Read the active instruction projection rather than assuming all policy is in system. */
export function effectiveInstructions(request: ModelRequest): string {
  const active = new Map<string, string>();
  for (const message of request.messages) {
    const block = message.contextualBlock;
    if (block?.authority !== 'instruction') continue;
    if (block.operation === 'remove') active.delete(block.id);
    else active.set(block.id, message.content);
  }
  return [request.system, ...active.values()].join('\n\n');
}

export function baseMessages(request: ModelRequest) {
  return request.messages
    .filter((message) => message.contextualBlock?.authority !== 'instruction')
    .map(({ contextualBlock: _block, ...message }) => message);
}
