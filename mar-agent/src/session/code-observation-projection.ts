import { toolModelText, permissionModelResult } from './tool-result-projection.js';
import type { ModelContentPart } from '../model/contracts.js';
import type { ModelImage } from '../model/image.js';
import type { CodeToolCallRecord, CodeObservation } from './code-observation-contract.js';
export type { CodeToolCallRecord, CodeObservation } from './code-observation-contract.js';

export function parseCodeCalls(value: unknown): CodeToolCallRecord[] | undefined {
  if (!Array.isArray(value) || value.length > 128) return undefined;
  const ids = new Set<string>();
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.callId !== 'string' ||
      !item.callId ||
      ids.has(item.callId) ||
      typeof item.toolName !== 'string' ||
      !['running', 'completed', 'failed'].includes(item.status)
    )
      return undefined;
    if (item.result !== undefined && (!item.result || typeof item.result.content !== 'string'))
      return undefined;
    ids.add(item.callId);
  }
  return value as CodeToolCallRecord[];
}

export function observationContent(value: CodeObservation): string {
  return value.type === 'tool_result' ? value.result.content : value.value;
}

export function observationImages(value: CodeObservation): readonly number[] {
  return value.type === 'tool_result'
    ? (value.result.imageIndices ?? [])
    : (value.imageIndices ?? []);
}

export function selectObservationImages(
  values: readonly CodeObservation[],
  images: readonly ModelImage[],
  offset = 0
) {
  const selected: ModelImage[] = [];
  const indices = new Map<number, number>();
  const observations = values.map((value) => {
    const remap = observationImages(value).flatMap((index) => {
      const image = images[index - offset];
      if (!image) return [];
      let next = indices.get(index);
      if (next === undefined) {
        next = selected.length;
        indices.set(index, next);
        selected.push(image);
      }
      return [next];
    });
    return value.type === 'tool_result'
      ? { ...value, result: { ...value.result, imageIndices: remap } }
      : { ...value, imageIndices: remap };
  });
  return { observations, images: selected };
}

/** Replayable observation envelope. Only visibleObservationText renders its model body. */
export function visibleObservation(value: CodeObservation): Record<string, unknown> {
  return value.type === 'tool_result'
    ? {
        type: value.type,
        toolName: value.source.toolName,
        outcome: value.outcome,
        content: value.result.content,
        ...(value.result.truncated ? { truncated: true } : {})
      }
    : {
        type: value.type,
        format: value.format,
        value: value.value,
        ...(value.truncated ? { truncated: true } : {})
      };
}

export function renderObservations(values: readonly CodeObservation[]): string {
  return JSON.stringify(values.map(visibleObservation));
}

export function visibleObservationText(value: CodeObservation, single = false): string {
  if (value.type === 'value') {
    if (single && value.format !== 'image' && !value.truncated && value.value.trim())
      return value.value;
    const header = JSON.stringify({
      type: 'value',
      format: value.format,
      truncated: value.truncated || undefined
    });
    return header + (value.value ? '\n' + value.value : '');
  }
  const toolName = value.source.toolName;
  const rendered = toolModelText(toolName, value.result.content, value.outcome === 'failed');
  const body = rendered ?? value.result.content;
  const header = JSON.stringify({
    toolName,
    outcome: value.outcome === 'failed' ? 'failed' : undefined,
    truncated: rendered === undefined && value.result.truncated ? true : undefined
  });
  return header + (body ? '\n' + body : '');
}

export function renderObservationResult(
  values: readonly CodeObservation[],
  original: string
): string {
  try {
    const envelope = JSON.parse(original);
    if (envelope && !Array.isArray(envelope) && typeof envelope === 'object')
      return JSON.stringify({ ...envelope, observations: values.map(visibleObservation) });
  } catch {
    // A non-JSON envelope falls back to the bounded observation rendering.
  }
  return renderObservations(values);
}

export function observationModelParts(message: {
  name?: string;
  isError?: boolean;
  content?: string;
  textBlocks?: readonly { readonly text: string }[];
  observations?: readonly CodeObservation[];
  media?: readonly import('../model/media.js').ModelMedia[];
  images?: readonly import('../model/image.js').ModelImage[];
}): ModelContentPart[] | undefined {
  if (
    message.textBlocks !== undefined &&
    message.textBlocks.map((b) => b.text).join('') !== message.content
  )
    return undefined;
  if (message.observations === undefined) {
    const text =
      message.content !== undefined
        ? toolModelText(message.name, message.content, message.isError)
        : undefined;
    return text === undefined ? undefined : [{ type: 'text', text }];
  }
  const prefix: ModelContentPart[] = [];
  let envelope = false;
  const attached = new Set(message.media?.map((m) => m.observationId));
  try {
    const cell = JSON.parse(message.content ?? '');
    if (
      typeof cell?.cellId === 'string' &&
      typeof cell.status === 'string' &&
      Array.isArray(cell.observations)
    ) {
      envelope = true;
      // A cell's cumulative truncation includes pagination and previously delivered observations.
      // Only report missing observations here; individual results own their loss indications.
      const completed = cell.status === 'completed';
      const empty = message.observations.length === 0;
      const metadata = {
        cellId: completed ? undefined : cell.cellId,
        status: completed && !empty ? undefined : cell.status,
        waitOutcome: cell.waitOutcome === 'completion' ? undefined : cell.waitOutcome,
        reason: cell.reason,
        cached: cell.cached === true || undefined,
        observationsOmitted: cell.observationsOmitted === true || undefined,
        truncated:
          cell.observationsOmitted === undefined &&
          cell.truncated &&
          !message.observations.some((o) => (o.type === 'value' ? o.truncated : o.result.truncated))
            ? true
            : undefined,
        error: cell.error && { code: cell.error.code, message: cell.error.message },
        permissionStop: cell.permissionStop && permissionModelResult(cell.permissionStop)
      };
      const text = JSON.stringify(metadata);
      if (text !== '{}') prefix.push({ type: 'text', text });
    }
  } catch {
    // Malformed envelope metadata must not hide structured observations.
  }
  if (message.textBlocks !== undefined && !envelope) return undefined;
  if (!message.observations.length && !prefix.length) return undefined;
  return [
    ...prefix,
    ...message.observations.flatMap((value) => {
      const parts: ModelContentPart[] = [
        {
          type: 'text',
          text: visibleObservationText(
            value,
            message.observations!.length === 1 && !attached.size && !message.images?.length
          ),
          ...(attached.has(value.id) ? { observationId: value.id } : {})
        }
      ];
      for (const index of observationImages(value)) {
        const image = message.images?.[index];
        if (image) parts.push({ type: 'image', image });
      }
      return parts;
    })
  ];
}

/** Keep ordinary direct results on the protocol's string path. Only observations need ordered parts. */
export function modelResultBody<
  T extends Parameters<typeof observationModelParts>[0] & { role: string }
>(message: T) {
  if (message.role !== 'tool') return message;
  const parts = observationModelParts(message);
  if (!parts) return message;
  const content = parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
  const { textBlocks: _blocks, ...rest } = message;
  return { ...rest, content, ...(message.observations ? { contentParts: parts } : {}) };
}

/** Uses the same visible text as both adapters, without pixels or private observation data. */
export function observationModelText(
  message: Parameters<typeof observationModelParts>[0]
): string | undefined {
  return observationModelParts(message)
    ?.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n');
}

export function parseObservations(value: unknown): CodeObservation[] | undefined {
  if (!Array.isArray(value) || value.length > 4096) return undefined;
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || ids.has(item.id))
      return undefined;
    ids.add(item.id);
    if (item.type === 'tool_result') {
      if (
        !item.source ||
        typeof item.source.callId !== 'string' ||
        typeof item.source.toolName !== 'string' ||
        !['completed', 'failed'].includes(item.outcome) ||
        !item.result ||
        typeof item.result.content !== 'string'
      )
        return undefined;
    } else if (
      item.type !== 'value' ||
      !['text', 'json', 'image'].includes(item.format) ||
      typeof item.value !== 'string'
    )
      return undefined;
    const indices = item.type === 'tool_result' ? item.result.imageIndices : item.imageIndices;
    if (
      indices !== undefined &&
      (!Array.isArray(indices) ||
        indices.some((i: unknown) => !Number.isSafeInteger(i) || Number(i) < 0))
    )
      return undefined;
  }
  return value as CodeObservation[];
}
