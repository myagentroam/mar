import { AgentError } from '../error.js';
import { isModelImageUrl, type ModelImage } from './image.js';
import type { ModelRequest } from './contracts.js';
import { isRealUserMessage, userInputImages } from './input-images.js';

export const REQUEST_INLINE_MEDIA_HARD_LIMIT = 15 * 1_048_576;

export function inlineMediaBytes(image: ModelImage): number {
  const bytes =
    image.dataBase64 !== undefined
      ? image.dataBase64.length
      : image.byteSize !== undefined
        ? 4 * Math.ceil(image.byteSize / 3)
        : undefined;
  if (bytes === undefined)
    throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Resource size is unavailable.');
  return bytes + Buffer.byteLength(`data:${image.mimeType};base64,`);
}

export const MiB = 1048576;
export const INLINE_MEDIA_POLICY = Object.freeze({
  historicalInlineMediaTrigger: 7 * MiB,
  historicalInlineMediaTarget: 5 * MiB,
  requestInlineMediaHardLimit: REQUEST_INLINE_MEDIA_HARD_LIMIT
});
export const mediaLimits = {
  trigger: 16 * MiB,
  target: 12 * MiB,
  hard: 32 * MiB,
  decodeTrigger: 24 * MiB,
  decodeTarget: 16 * MiB,
  decodeHard: 48 * MiB
};
export function mediaCost(item: import('./media.js').ModelMedia) {
  const frames = item.type === 'video_segment' ? item.frames : [];
  const audio = item.type === 'audio' || item.type === 'video_segment' ? item.audio : undefined;
  const encoded = frames.reduce(
    (n, f) => n + inlineMediaBytes(f),
    (audio ? inlineMediaBytes(audio) : 0) +
      (item.type === 'video_segment' && item.spectrogram ? inlineMediaBytes(item.spectrogram) : 0)
  );
  const decoded = audio
    ? Math.ceil(audio.durationSeconds * Math.max(48000, audio.sampleRate * audio.channels * 2))
    : 0;
  return { encoded, decoded };
}
export function inlineMediaLimit(mixed = false): never {
  if (mixed)
    throw new AgentError(
      'MAR_AGENT_INLINE_MEDIA_LIMIT',
      'Media exceeds the request budget. Use shorter intervals or fewer frames.'
    );
  throw new AgentError(
    'MAR_AGENT_INLINE_MEDIA_LIMIT',
    `Inline images exceed the ${REQUEST_INLINE_MEDIA_HARD_LIMIT / 1_048_576} MiB request limit. Reduce this image batch or use view_image with resize or region before retrying.`
  );
}

/** Measure the logical request once, including non-mirrored top-level images. */
export function inlineRequestCost(request: Pick<ModelRequest, 'messages' | 'images'>) {
  let total = 0,
    decoded = 0,
    mixed = false;
  const lastUser = request.messages.findLastIndex(isRealUserMessage);
  for (const [index, message] of request.messages.entries()) {
    for (const m of message.role === 'tool' ? (message.media ?? []) : []) {
      const c = mediaCost(m);
      total += c.encoded;
      decoded += c.decoded;
      mixed ||= c.encoded > 0;
    }
    const images =
      message.role === 'tool'
        ? message.textBlocks === undefined && message.contentParts !== undefined
          ? message.contentParts.flatMap((part) => (part.type === 'image' ? [part.image] : []))
          : (message.images ?? [])
        : message.role === 'user'
          ? userInputImages(message, index === lastUser ? request.images : undefined)
          : [];
    for (const image of images)
      if (!isModelImageUrl(image.url) && image.dataBase64 !== undefined)
        total += inlineMediaBytes(image);
  }
  return { encoded: total, decoded, mixed };
}

export function assertInlineMediaBudget(request: Pick<ModelRequest, 'messages' | 'images'>): void {
  assertInlineCost(inlineRequestCost(request));
}

export function assertInlineCost({
  encoded,
  decoded,
  mixed
}: ReturnType<typeof inlineRequestCost>) {
  if (
    encoded > (mixed ? mediaLimits.hard : REQUEST_INLINE_MEDIA_HARD_LIMIT) ||
    decoded > mediaLimits.decodeHard
  )
    inlineMediaLimit(mixed);
}
