import { detectImageMime } from '../local/view-image.js';
import { isModelImageUrl } from '../../model/image.js';
import { AgentError } from '../../error.js';
import { assertInlineCost, mediaCost, inlineMediaBytes } from '../../model/inline-media-budget.js';
import type { ModelMedia } from '../../model/media.js';
import { observationImages } from '../../session/code-observation-projection.js';
import type { CodeObservation } from '../../session/code-observation-contract.js';
import type { ToolExecutionResult } from '../contracts.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';

/** The worker sees only the public program envelope. Originals stay in the cell's call table. */
export function guestResult({ content, data, images, truncated, artifacts }: ToolExecutionResult) {
  return {
    ...(data !== undefined && content === JSON.stringify(data) ? {} : { content }),
    ...(data === undefined ? {} : { data }),
    ...(images ? { images: images.map(({ mimeType, byteSize }) => ({ mimeType, byteSize })) } : {}),
    ...(artifacts ? { artifacts } : {}),
    ...(truncated === undefined ? {} : { truncated })
  };
}

/** Account for retained bytes outside worker IPC, and separately for repeated observations. */
export class CellAttachments {
  readonly media: ModelMedia[] = [];
  #retained = 0;
  #observed = { encoded: 0, decoded: 0, mixed: false };
  retain(result: ToolExecutionResult) {
    const size =
      result.images?.reduce((n, i) => n + (i.dataBase64?.length ?? 0) + (i.url?.length ?? 0), 0) ??
      0;
    if (this.#retained + size > limits.codeMaxTransportBytes)
      throw new AgentError(
        'MAR_AGENT_TOOL_OUTPUT_LIMIT',
        'Code Mode retained too much image data. Resize images or split the batch.'
      );
    this.#retained += size;
  }
  observe(result: ToolExecutionResult, observationId: string, supportsImages: boolean) {
    if (result.images?.length && !supportsImages)
      throw new AgentError(
        'MAR_AGENT_INPUT_CAPABILITY_UNSUPPORTED',
        'The current model cannot receive image observations.'
      );
    const pictures = result.images?.map(parseImage) ?? [];
    const parts = (result.media ?? []).map((part) => ({ ...part, observationId }));
    const cost = { ...this.#observed };
    for (const image of pictures)
      if (!image.url && image.dataBase64) cost.encoded += inlineMediaBytes(image);
    for (const part of parts) {
      const { encoded, decoded } = mediaCost(part);
      cost.encoded += encoded;
      cost.decoded += decoded;
      cost.mixed = true;
    }
    assertInlineCost(cost);
    this.#observed = cost;
    this.media.push(...parts);
    return { media: parts, pictures };
  }
}

/** Binding by observation ID survives incremental drains and removal of earlier media by GC. */
export function retainedMedia(
  media: readonly ModelMedia[] | undefined,
  observations: readonly CodeObservation[]
) {
  if (!media?.length) return {};
  // Rebuild the unified GC slot order after each drain; image indices are batch-local.
  const byId = Map.groupBy(media, (m) => m.observationId);
  const selected: ModelMedia[] = [];
  let pictures = 0;
  for (const observation of observations) {
    pictures += observationImages(observation).length;
    for (const item of byId.get(observation.id) ?? []) {
      selected.push({ ...item, position: pictures + selected.length });
    }
  }
  return { media: selected };
}

function parseImage(value: unknown): NonNullable<ToolExecutionResult['images']>[number] {
  const invalid = () =>
    new AgentError(
      'MAR_AGENT_IMAGE_FORMAT_UNSUPPORTED',
      'Code Mode image must contain valid PNG, JPEG or WebP base64 with matching MIME.'
    );
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const image = value as Record<string, unknown>;
  if (
    Object.keys(image).some(
      (key) =>
        !['mimeType', 'dataBase64', 'url', 'urlExpiresAt', 'resourceId', 'byteSize'].includes(key)
    ) ||
    typeof image.mimeType !== 'string' ||
    (image.resourceId !== undefined &&
      (typeof image.resourceId !== 'string' || !/^[a-f0-9]{64}$/u.test(image.resourceId))) ||
    (image.byteSize !== undefined &&
      (!Number.isSafeInteger(image.byteSize) || (image.byteSize as number) <= 0)) ||
    (image.url !== undefined && !isModelImageUrl(image.url)) ||
    (image.urlExpiresAt !== undefined &&
      (typeof image.urlExpiresAt !== 'number' ||
        !Number.isSafeInteger(image.urlExpiresAt) ||
        image.urlExpiresAt <= 0))
  )
    throw invalid();
  if (image.dataBase64 === undefined && isModelImageUrl(image.url))
    return {
      mimeType: image.mimeType,
      url: image.url,
      ...(image.urlExpiresAt === undefined ? {} : { urlExpiresAt: image.urlExpiresAt as number }),
      ...(typeof image.resourceId === 'string' ? { resourceId: image.resourceId } : {}),
      ...(typeof image.byteSize === 'number' ? { byteSize: image.byteSize } : {})
    };
  if (
    typeof image.dataBase64 !== 'string' ||
    image.dataBase64.length === 0 ||
    image.dataBase64.length > Math.ceil(limits.viewImageMaxBytes / 3) * 4 ||
    image.dataBase64.length % 4 !== 0
  )
    throw invalid();
  const bytes = Buffer.from(image.dataBase64, 'base64');
  if (
    bytes.length > limits.viewImageMaxBytes ||
    bytes.toString('base64') !== image.dataBase64 ||
    detectImageMime(bytes) !== image.mimeType
  )
    throw invalid();
  return {
    mimeType: image.mimeType,
    dataBase64: image.dataBase64,
    ...(typeof image.resourceId === 'string' ? { resourceId: image.resourceId } : {}),
    ...(typeof image.byteSize === 'number' ? { byteSize: image.byteSize } : {}),
    ...(image.url === undefined ? {} : { url: image.url }),
    ...(image.urlExpiresAt === undefined ? {} : { urlExpiresAt: image.urlExpiresAt })
  };
}
