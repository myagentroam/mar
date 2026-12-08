import type { ModelUsage } from '../../model/contracts.js';
import type { AgentModelConfiguration } from '../../model/configuration.js';
import type { SessionModelMessage } from '../../session/model-request.js';
import type { SessionRecord } from '../../session/record-contract.js';

export type CompactCut = { readonly recordId: string; readonly occurrence: number };

export type CompactModel = Pick<
  AgentModelConfiguration,
  'id' | 'modelId' | 'protocol' | 'contextWindowTokens'
>;

/** A configuration ID may stay unchanged when its actual Provider model changes. */
export function compactModelIdentity(model: CompactModel) {
  return {
    modelId: model.id,
    providerModelId: model.modelId,
    protocol: model.protocol,
    contextWindowTokens: model.contextWindowTokens
  };
}

export interface PreparedCompact extends ReturnType<typeof compactModelIdentity> {
  readonly version: 1;
  readonly id: string;
  readonly generation: string | null;
  readonly cut: CompactCut;
  readonly worldBoundary: readonly string[];
  readonly summary: string;
  readonly usage?: ModelUsage;
}

type Sources = WeakMap<SessionModelMessage, SessionRecord>;

/** A record can project a group of messages (including a prior Compact checkpoint). */
export function compactCut(
  prefix: readonly SessionModelMessage[],
  sources: Sources
): CompactCut | undefined {
  const last = prefix.at(-1);
  const recordId = last && sources.get(last)?.recordId;
  if (!recordId) return undefined;
  let occurrence = 0;
  for (const message of prefix) if (sources.get(message)?.recordId === recordId) occurrence++;
  return { recordId, occurrence };
}

export function prefixAtCompactCut(
  messages: readonly SessionModelMessage[],
  sources: Sources,
  cut: CompactCut
): SessionModelMessage[] | undefined {
  let remaining = cut.occurrence;
  const end = messages.findIndex(
    (message) => sources.get(message)?.recordId === cut.recordId && --remaining === 0
  );
  return end === -1 ? undefined : messages.slice(0, end + 1);
}

/** Read the private candidate from the same committed record suffix used to restore context. */
export function restorePreparedCompact(
  records: readonly SessionRecord[],
  generation: string | undefined,
  model: CompactModel
): PreparedCompact | undefined {
  const identity = compactModelIdentity(model);
  const matchesModel = (value: Partial<PreparedCompact> | null) =>
    value?.modelId === identity.modelId &&
    value.providerModelId === identity.providerModelId &&
    value.protocol === identity.protocol &&
    value.contextWindowTokens === identity.contextWindowTokens;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (record.recordId === generation) return undefined;
    const value = record.payload as Partial<PreparedCompact> | null;
    if (record.type === 'execution.header' && !matchesModel(value)) return undefined;
    if (record.type !== 'compact.prepared') continue;
    if (
      value?.version !== 1 ||
      typeof value.id !== 'string' ||
      value.generation !== (generation ?? null) ||
      !matchesModel(value) ||
      typeof value.summary !== 'string' ||
      !value.summary.trim() ||
      !Array.isArray(value.worldBoundary) ||
      value.worldBoundary.some((id) => typeof id !== 'string') ||
      typeof value.cut?.recordId !== 'string' ||
      !Number.isSafeInteger(value.cut.occurrence) ||
      value.cut.occurrence < 1
    )
      return undefined;
    return value as PreparedCompact;
  }
  return undefined;
}
