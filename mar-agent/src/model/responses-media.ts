import { mediaLabel, type ModelMedia, type MediaBytes } from './media.js';
import type { ModelMessage } from './contracts.js';
import { record } from './sse.js';
import { AgentError } from '../error.js';

// Only the Responses boundary knows the wire alias and native video families.
export type VideoCallType = 'video_metadata_call' | 'video_read_call';
export function videoCall(type: unknown): type is VideoCallType {
  return type === 'video_metadata_call' || type === 'video_read_call';
}
export function videoArguments(item: Record<string, unknown>) {
  const videoId = item.video_id;
  if (item.type === 'video_metadata_call') return { action: 'metadata', videoId };
  const { start_seconds, end_seconds, modalities, frames } = item;
  return {
    action: 'read',
    videoId,
    startSeconds: start_seconds,
    endSeconds: end_seconds,
    modalities,
    ...(frames ? { frames } : {})
  };
}
/** Rebuild from the SDK call when the originating model's private item is unavailable. */
export function replayVideoCall(message: ModelMessage) {
  const { action, path, permission, videoId, startSeconds, endSeconds, modalities, frames } =
    record(message.arguments);
  const call_id = message.callId;
  if (action === 'bind')
    return {
      type: 'function_call',
      call_id,
      name: 'video_open',
      arguments: JSON.stringify({ path, permission })
    };
  const source = { call_id, execution: 'client', video_id: videoId };
  if (action === 'metadata') return { type: 'video_metadata_call', ...source };
  if (action === 'read')
    return {
      type: 'video_read_call',
      ...source,
      start_seconds: startSeconds,
      end_seconds: endSeconds,
      modalities,
      ...(frames ? { frames } : {})
    };
}
function dataUrl(part: MediaBytes) {
  if (!part.dataBase64)
    throw new AgentError('MAR_AGENT_MODEL_PROTOCOL_ERROR', 'Missing media payload.');
  return `data:${part.mimeType};base64,${part.dataBase64}`;
}
export function mediaParts(items: readonly ModelMedia[], images: unknown[] = []) {
  const parts = [...images];
  for (const [index, m] of items.entries()) {
    if (m.observationId && (m.type === 'audio' || m.type === 'video_segment')) {
      if (m.audio)
        parts.push(
          { type: 'input_text', text: mediaLabel(index) },
          { type: 'input_audio', audio_url: dataUrl(m.audio) }
        );
      continue;
    }
    const part =
      m.type === 'audio'
        ? { type: 'input_audio', audio_url: dataUrl(m.audio) }
        : m.type === 'video_reference'
          ? { type: 'input_video_reference', video_id: m.videoId, execution: 'client' }
          : undefined;
    if (part) parts.splice(m.position ?? parts.length, 0, part);
  }
  return parts;
}
export function videoResult(type: VideoCallType, message: ModelMessage) {
  const m = message.media?.[0];
  let output: unknown =
    message.content || 'Video observation is unavailable. Request the segment again.';
  if (type === 'video_metadata_call' && m?.type === 'video_metadata')
    output = {
      duration_seconds: m.durationSeconds,
      width: m.width,
      height: m.height,
      source_fps: m.fps,
      has_audio: m.hasAudio
    };
  if (type === 'video_read_call' && m?.type === 'video_segment')
    output = {
      ...(m.frames.length
        ? {
            frames: m.frames.map((frame) => ({
              timestamp_seconds: frame.timestampSeconds,
              image_url: dataUrl(frame)
            }))
          }
        : {}),
      ...(m.audio
        ? { audio: { start_seconds: m.audio.startSeconds, audio_url: dataUrl(m.audio) } }
        : {})
    };
  return {
    type: `${type}_output`,
    call_id: message.callId,
    execution: 'client',
    ...(type === 'video_read_call' ? { status: 'completed' } : {}),
    output
  };
}
