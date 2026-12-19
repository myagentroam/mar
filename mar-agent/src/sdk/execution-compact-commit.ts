import { dialogueOrigin } from '../runtime/compaction/recent-dialogue.js';
import { AgentError } from '../error.js';
import type { SessionModelMessage } from '../session/model-request.js';
import type { SessionRecord } from '../session/record-contract.js';
import type { SessionStore, SessionStoreCompactInput } from '../session/store/contracts.js';
import type { ResourceInputProjection } from './resource-input.js';

/** Commits one validated snapshot and records its fact before fallible live projection. */
export async function commitExecutionCompaction(input: {
  readonly store: Pick<SessionStore, 'compact'>;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly prefix: readonly SessionModelMessage[];
  readonly messages: readonly SessionModelMessage[];
  retainFrom?(snapshotEnd: number): number;
  readonly generation: string | undefined;
  readonly messageSources: WeakMap<SessionModelMessage, SessionRecord>;
  draft(
    translateTailAnchor: (index: number) => number,
    replacedPrefix: readonly SessionModelMessage[]
  ):
    | Omit<SessionStoreCompactInput, 'retainedModelContext' | 'inlineMediaState'>
    | Promise<Omit<SessionStoreCompactInput, 'retainedModelContext' | 'inlineMediaState'>>;
  readonly checkpoint: ResourceInputProjection['checkpoint'];
  readonly withProjection: <T>(action: () => Promise<T>) => Promise<T>;
  readonly pendingDiscoveryNames: (message: SessionModelMessage) => readonly string[];
  readonly currentGeneration: () => string | undefined;
  readonly recordCommit: (recordId: string) => void;
  readonly replace: (retained: SessionModelMessage[], record: SessionRecord) => void;
}) {
  return input.withProjection(async () => {
    input.signal.throwIfAborted();
    if (
      input.currentGeneration() !== input.generation ||
      input.prefix.some((message, index) => input.messages[index] !== message)
    )
      throw new AgentError('MAR_AGENT_COMPACT_STALE', 'The compaction prefix has changed.');
    if (input.prefix.length === 0) return undefined;
    // Validate the full summary snapshot even when part of it is kept verbatim.
    const retainedStart = input.retainFrom?.(input.prefix.length) ?? input.prefix.length;
    const replacedPrefix =
      retainedStart === input.prefix.length ? input.prefix : input.prefix.slice(0, retainedStart);
    const pendingDiscovery = replacedPrefix.flatMap((message) => {
      const receipt = message.mcpDiscovery;
      if (!receipt) return [];
      const names = input.pendingDiscoveryNames(message);
      if (!names.length) return [];
      // Do not preserve delivered definitions only because a sibling is pending.
      return names.length === receipt.names.length
        ? [message]
        : [{ ...message, mcpDiscovery: { id: receipt.id, names } }];
    });
    const retained = [...pendingDiscovery];
    const tailAnchors = [retained.length];
    for (const message of input.messages.slice(retainedStart)) {
      if (message.contextKind !== 'private' || message.role === 'provider') retained.push(message);
      tailAnchors.push(retained.length);
    }
    const translateTailAnchor = (index: number) =>
      tailAnchors[Math.max(0, Math.min(index - retainedStart, tailAnchors.length - 1))]!;
    const retainedModelContext = retained.map((message, index) => {
      const source = input.messageSources.get(message);
      // Rebinding the tail to the new checkpoint must not merge unrelated exchanges.
      const dialogueExecutionId = dialogueOrigin(message, source);
      if (dialogueExecutionId && !message.dialogueExecutionId)
        retained[index] = { ...message, dialogueExecutionId };
      const inputRef = message.metadata?.recordId;
      // An applied input and its contextual rows share a record, but only the input owns its receipt.
      const saved =
        inputRef === undefined
          ? undefined
          : source?.type === 'model.context' &&
              (source.payload as Record<string, unknown>).inputRef === inputRef
            ? source.payload
            : source?.type === 'compact.completed'
              ? (
                  source.payload as { retainedModelContext?: Record<string, unknown>[] }
                ).retainedModelContext?.find((item) => item.inputRef === inputRef)
              : undefined;
      return saved
        ? {
            ...(saved as { role: 'user'; content: string }),
            ...(dialogueExecutionId ? { dialogueExecutionId } : {}),
            ...(message.metadata ? { metadata: message.metadata } : {})
          }
        : {
            ...message,
            ...(dialogueExecutionId ? { dialogueExecutionId } : {}),
            ...(message.mcpDiscovery
              ? { mcpDiscoveryPendingNames: input.pendingDiscoveryNames(message) }
              : {}),
            ...(message.images?.length
              ? { images: message.images.map(({ dataBase64: _bytes, ...image }) => image) }
              : {})
          };
    });
    const record = await input.store.compact(
      input.sessionId,
      {
        ...(await input.draft(translateTailAnchor, replacedPrefix)),
        inlineMediaState: input.checkpoint(retained),
        retainedModelContext,
        retainedGcSources: retained.map((message) => {
          if (
            message.role !== 'tool_call' &&
            message.role !== 'tool' &&
            !(message.role === 'provider' && message.item?.call_id)
          )
            return null;
          return input.messageSources.get(message)?.sequence ?? null;
        })
      },
      { signal: input.signal }
    );
    input.recordCommit(record.recordId);
    input.replace(retained, record);
    return { record, retained };
  });
}
