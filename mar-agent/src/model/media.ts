import { resolveModelTextBlocks } from './text-blocks.js';
import type { ModelMessage, ModelContentPart } from './contracts.js';
/** Media is attached to the original input/result, never duplicated as a user turn. */
export interface MediaBytes {
  resourceInputVersion?: 1;
  mimeType: string;
  byteSize: number;
  resourceId?: string;
  dataBase64?: string;
}
export interface MediaAudio extends MediaBytes {
  durationSeconds: number;
  sampleRate: number;
  channels: number;
}
export interface MediaFrame extends MediaBytes {
  /** Sampling instant on the playback timeline, not the original frame PTS. */
  timestampSeconds: number;
}
export type ModelMedia = (
  | { type: 'audio'; audio: MediaAudio }
  | { type: 'video_reference'; videoId: string }
  | {
      type: 'video_metadata';
      durationSeconds: number;
      width: number;
      height: number;
      fps: number;
      hasAudio: boolean;
    }
  | {
      type: 'video_segment';
      startSeconds: number;
      endSeconds: number;
      frames: readonly MediaFrame[];
      /** Undefined unless requested; null records a missing track alongside usable frames. */
      spectrogram?: MediaBytes | null;
      audio?: MediaAudio & { startSeconds: number };
    }
) & { position?: number; observationId?: string };

/** A sampled segment is one observation, including its soundtrack. */
export async function mapMediaBytes(
  item: ModelMedia,
  map: (part: MediaBytes, internal: boolean) => Promise<MediaBytes>
): Promise<ModelMedia> {
  if (item.type === 'audio') return { ...item, audio: await project(item.audio, false) };
  if (item.type !== 'video_segment') return item;
  const frames: MediaFrame[] = [];
  for (const frame of item.frames) frames.push(await project(frame, true));
  return {
    ...item,
    frames,
    ...(item.spectrogram ? { spectrogram: await project(item.spectrogram, true) } : {}),
    ...(item.audio ? { audio: await project(item.audio, true) } : {})
  };
  async function project<T extends MediaBytes>(part: T, internal: boolean) {
    const { dataBase64: _discard, ...ref } = part;
    return { ...ref, ...(await map(part, internal)) } as T;
  }
}

export function mediaLabel(index: number) {
  return `Media ${index + 1}:`;
}

function videoParts(clip: Extract<ModelMedia, { type: 'video_segment' }>) {
  const timing = clip.frames.length
    ? ' Sample times are playback positions, not frame onset times.'
    : '';
  let sound = 'No audio included.';
  if (clip.audio) sound = `Audio starts at ${clip.audio.startSeconds}s.`;
  else if (clip.spectrogram === null) sound = 'Spectrogram unavailable: no audio track.';
  else if (clip.spectrogram) sound = 'No separate audio attachment.';
  const content = `Video [${clip.startSeconds}, ${clip.endSeconds})s.${timing} ${sound}`;
  const contentParts: ModelContentPart[] = [{ type: 'text', text: content }];
  for (const frame of clip.frames) {
    contentParts.push(
      { type: 'text', text: `Sample at ${frame.timestampSeconds}s:` },
      { type: 'image', image: frame }
    );
  }
  if (clip.spectrogram)
    contentParts.push(
      { type: 'text', text: 'Waveform and spectrogram (playback time in seconds):' },
      { type: 'image', image: clip.spectrogram }
    );
  return { content, contentParts };
}

/** Expand only at the wire boundary. Keep each sampled segment atomic for storage and GC. */
export function localVideoResult(message: ModelMessage): ModelMessage {
  if (message.role !== 'tool' || !message.media?.length) return message;
  if (message.media.some((m) => m.observationId)) {
    const { textBlocks, ...rest } = message;
    const contentParts: ModelContentPart[] = [];
    const append = (index: number, item: ModelMedia) => {
      contentParts.push({ type: 'text', text: mediaLabel(index) });
      if (item.type === 'video_segment') contentParts.push(...videoParts(item).contentParts);
    };
    if (!textBlocks && message.contentParts) {
      const byObservation = Map.groupBy(message.media.entries(), ([, m]) => m.observationId);
      for (const part of message.contentParts) {
        contentParts.push(part);
        if (part.type !== 'text' || !part.observationId) continue;
        for (const [index, item] of byObservation.get(part.observationId) ?? [])
          append(index, item);
      }
    } else {
      // Edited tool text replaces observation anchors, not the retained attachments.
      for (const block of resolveModelTextBlocks(message.content, textBlocks ?? []))
        contentParts.push({ type: 'text', ...block });
      for (const image of message.images ?? []) contentParts.push({ type: 'image', image });
      for (const [index, item] of message.media.entries()) append(index, item);
    }
    return { ...rest, contentParts };
  }
  if (message.name !== 'view_video') return message;
  const clip = message.media[0];
  if (clip?.type !== 'video_segment') return message;
  const { content, contentParts } = videoParts(clip);
  const { textBlocks: _blocks, ...rest } = message;
  return {
    ...rest,
    content,
    contentParts,
    media: clip.audio ? [{ type: 'audio', audio: clip.audio }] : []
  };
}
