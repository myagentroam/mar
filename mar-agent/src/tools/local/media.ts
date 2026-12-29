import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AgentError } from '../../error.js';
import type { HostMediaSource, HostMediaPort } from '../media-contract.js';
import type { AgentModelConfiguration } from '../../model/configuration.js';
import type { ModelMedia } from '../../model/media.js';
import { mediaEnabled, type MediaToolName } from '../../model/tool-declarations.js';
import {
  inlineRequestCost,
  mediaCost,
  mediaLimits,
  assertInlineCost,
  MiB
} from '../../model/inline-media-budget.js';
import type { SessionMediaResources } from '../../session/media-resources.js';
import type { ClientToolDefinition, ToolExecutionResult } from '../contracts.js';
import type { ToolRuntimeContext } from '../runtime-context.js';

const text = { type: 'string', minLength: 1 };
const seconds = { type: 'number', minimum: 0 };
export const audioRead: ClientToolDefinition = {
  name: 'audio_read',
  allowedCallers: ['direct', 'programmatic'],
  parallelSafety: 'serial',
  description:
    'Listen to a local audio-only file (path) or session audio (resourceId), not both. Range [startSeconds, endSeconds) defaults to the full recording. Read long recordings in short intervals.',
  inputSchema: {
    type: 'object',
    properties: { path: text, resourceId: text, startSeconds: seconds, endSeconds: seconds },
    additionalProperties: false
  }
};
export const videoRead: ClientToolDefinition = {
  name: 'video_read',
  nativeType: 'video_read',
  allowedCallers: ['direct'],
  parallelSafety: 'serial',
  description:
    'Bind a local video by path for client video reads. Start with a low frame rate and small frames for an overview. Revisit short intervals at higher fps or crop to inspect details. Each read allows up to 64 frames.',
  inputSchema: {
    type: 'object',
    properties: {
      action: text,
      path: text,
      videoId: text,
      modalities: { type: 'array' },
      frames: { type: 'object' },
      startSeconds: seconds,
      endSeconds: seconds
    },
    required: ['action'],
    additionalProperties: false
  }
};
const localModalities = ['frames', 'audio', 'spectrogram'] as const;
function localVideoDefinition(audio: boolean): ClientToolDefinition {
  const dimension = { type: 'integer', minimum: 1 };
  const dimensions = { width: dimension, height: dimension };
  const offset = { type: 'integer', minimum: 0 };
  return {
    name: 'view_video',
    allowedCallers: ['direct', 'programmatic'],
    parallelSafety: 'serial',
    description:
      'Inspect local video metadata (data.durationSeconds, dimensions). Reads require [startSeconds, endSeconds). For frames, set frames.fps (64 frames max). Preview at low fps and small size. For detail, crop before resizing or increase fps over a short interval. ' +
      'Defaults to frames. Request spectrogram for a time-aligned waveform and frequency visualization of the audio track.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'path'],
      properties: {
        action: { type: 'string', enum: ['metadata', 'read'] },
        path: text,
        startSeconds: seconds,
        endSeconds: seconds,
        modalities: {
          type: 'array',
          items: {
            type: 'string',
            enum: localModalities.filter((mode) => audio || mode !== 'audio')
          },
          minItems: 1
        },
        frames: {
          type: 'object',
          additionalProperties: false,
          required: ['fps'],
          properties: {
            fps: { type: 'number', exclusiveMinimum: 0 },
            size: {
              type: 'object',
              additionalProperties: false,
              properties: dimensions,
              required: ['width', 'height']
            },
            crop: {
              type: 'object',
              additionalProperties: false,
              properties: { x: offset, y: offset, ...dimensions },
              required: ['x', 'y', 'width', 'height']
            }
          }
        }
      }
    }
  };
}
export const viewVideo = localVideoDefinition(false);
export const viewVideoWithAudio = localVideoDefinition(true);
/** Input normalization uses the full definition; only model exposure narrows modalities. */
export function projectVideoDefinition(
  tool: ClientToolDefinition,
  model: Parameters<typeof mediaEnabled>[0]
) {
  if (tool.name !== 'view_video') return tool;
  return mediaEnabled(model, 'audio_read') ? viewVideoWithAudio : viewVideo;
}
const positive = z.number().int().positive();
const size = z.object({ width: positive, height: positive });
const audioInput = z
  .object({
    path: z.string().min(1).nullish(),
    resourceId: z.string().min(1).nullish(),
    startSeconds: z
      .number()
      .nonnegative()
      .nullish()
      .transform((value) => value ?? 0),
    endSeconds: z.number().positive().nullish()
  })
  .refine((i) => !!i.path !== !!i.resourceId);
const videoReadInput = z.object({
  action: z.literal('read'),
  videoId: z.string().min(1),
  startSeconds: z.number().nonnegative(),
  endSeconds: z.number().positive(),
  modalities: z.array(z.enum(['frames', 'audio'])).nonempty(),
  frames: z
    .object({
      fps: z.number().positive(),
      size: size.nullish(),
      crop: size
        .extend({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() })
        .nullish()
    })
    .nullish()
});
const videoInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('bind'), path: z.string().min(1) }),
  z.object({ action: z.literal('metadata'), videoId: z.string().min(1) }),
  videoReadInput
]);
const pathInput = z.string().min(1);
const viewInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('metadata'), path: pathInput }),
  videoReadInput.omit({ videoId: true }).extend({
    path: pathInput,
    modalities: z.array(z.enum(localModalities)).nonempty().default(['frames'])
  })
]);
function invalid(text: string): never {
  throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', text);
}
/** Per-Execution source bindings. Restored IDs are observations, never authority to reopen a path. */
export class ExecutionMedia {
  readonly #videos = new Map<string, HostMediaSource>();
  constructor(
    private host: HostMediaPort | undefined,
    private store: SessionMediaResources,
    private sessionId: string,
    private readonly model: Pick<
      AgentModelConfiguration,
      'protocol' | 'inputCapabilities' | 'responsesNativeVideo'
    >
  ) {}
  #batch = { encoded: 0, decoded: 0 };
  startBatch(prefix?: import('../../model/contracts.js').ModelRequest) {
    // Locked HTTP continuation cannot evict its prefix. Keep costs, not the request payload.
    this.#batch = prefix ? inlineRequestCost(prefix) : { encoded: 0, decoded: 0 };
  }
  async #save(item: ModelMedia) {
    const cost = mediaCost(item);
    if (cost.encoded > 16 * MiB || cost.decoded > mediaLimits.decodeHard)
      invalid('Media is too large. Read a shorter interval.');
    if (!this.store.persistMedia)
      throw new AgentError(
        'MAR_AGENT_TOOL_NOT_AVAILABLE',
        'Session storage does not support media.'
      );
    const encoded = this.#batch.encoded + cost.encoded;
    const decoded = this.#batch.decoded + cost.decoded;
    assertInlineCost({ encoded, decoded, mixed: true });
    const saved = await this.store.persistMedia(this.sessionId, item);
    this.#batch = { encoded, decoded };
    return saved;
  }
  async execute(
    name: MediaToolName,
    args: unknown,
    signal: AbortSignal
  ): Promise<ToolExecutionResult> {
    if (!this.host || !mediaEnabled(this.model, name))
      throw new AgentError('MAR_AGENT_TOOL_NOT_AVAILABLE', 'Media input is unavailable.');
    if (name === 'audio_read') {
      const parsed = audioInput.safeParse(args);
      if (!parsed.success)
        invalid('Specify exactly one audio path or resourceId and a valid interval.');
      const { path, resourceId, startSeconds, endSeconds } = parsed.data;
      const stored = resourceId
        ? await this.store.readMedia?.(this.sessionId, resourceId, 'audio')
        : undefined;
      if (!path && !stored) invalid('Audio resource is unavailable.');
      const source = await this.host.open(stored ? { audio: stored } : { path: path! }, signal);
      if (source.width || !source.hasAudio)
        invalid('Expected an audio-only file. Use the video tool for video tracks.');
      const end = Math.min(endSeconds ?? source.durationSeconds, source.durationSeconds);
      const { audio } = await source.read({ startSeconds, endSeconds: end, audio: true }, signal);
      if (!audio) invalid('Audio track is unavailable.');
      const saved = await this.#save({ type: 'audio', audio });
      return {
        data: {
          startSeconds,
          endSeconds: end,
          durationSeconds: audio.durationSeconds,
          sampleRate: audio.sampleRate,
          channels: audio.channels,
          mimeType: audio.mimeType,
          byteSize: audio.byteSize
        },
        content: `Audio ${startSeconds}–${end}s (${audio.mimeType}, ${audio.sampleRate} Hz, ${audio.channels} channels); resourceId: ${saved.type === 'audio' ? saved.audio.resourceId : ''}`,
        media: [saved]
      };
    }
    const parsed = name === 'view_video' ? viewInput.safeParse(args) : videoInput.safeParse(args);
    if (!parsed.success) invalid('Invalid video source or sampling request.');
    const input = parsed.data;
    if (input.action === 'bind') {
      const source = await this.host.open({ path: input.path }, signal);
      if (!source.width) invalid('No video track found.');
      const videoId = `local_${randomUUID()}`;
      this.#videos.set(videoId, source);
      return {
        content: `Video ready: ${videoId}. ${mediaEnabled(this.model, 'audio_read') ? '' : 'Request frames only; audio is disabled.'}`,
        media: [{ type: 'video_reference', videoId }]
      };
    }
    if (
      input.action === 'read' &&
      input.modalities.includes('audio') &&
      !mediaEnabled(this.model, 'audio_read')
    )
      invalid('Audio is disabled.');
    const source =
      'path' in input
        ? await this.host.open({ path: input.path }, signal)
        : this.#videos.get(input.videoId);
    if (!source) invalid('Video reference expired. Bind the file again.');
    if (!source.width) invalid('No video track found.');
    const { width, height, durationSeconds, fps, hasAudio } = source;
    if (input.action === 'metadata')
      return {
        data: { durationSeconds, width, height, fps, hasAudio },
        content: `${durationSeconds}s, ${width}×${height}, ${fps} fps, audio: ${hasAudio}`,
        ...(name === 'video_read'
          ? {
              media: [
                { type: 'video_metadata' as const, width, height, durationSeconds, fps, hasAudio }
              ]
            }
          : {})
      };
    const requested: readonly (typeof localModalities)[number][] = input.modalities;
    const wantSpectrum = requested.includes('spectrogram');
    const wantFrames = requested.includes('frames'),
      audio = hasAudio && requested.includes('audio');
    if (!hasAudio && !wantFrames) invalid('No audio available.');
    if (wantFrames && !input.frames) invalid('Specify a frame rate.');
    const { startSeconds } = input,
      endSeconds = Math.min(durationSeconds, input.endSeconds);
    const f = input.frames;
    const result = await source.read(
      {
        startSeconds,
        endSeconds,
        audio,
        ...(wantSpectrum && hasAudio ? { spectrogram: true } : {}),
        ...(wantFrames && f
          ? {
              frames: {
                fps: f.fps,
                ...(f.size ? { size: f.size } : {}),
                ...(f.crop ? { crop: f.crop } : {})
              }
            }
          : {})
      },
      signal
    );
    if (wantSpectrum && hasAudio && !result.spectrogram)
      throw new AgentError('MAR_AGENT_TOOL_NOT_AVAILABLE', 'Host does not support spectrograms.');
    const saved = await this.#save({
      type: 'video_segment',
      startSeconds,
      endSeconds,
      ...result,
      ...(wantSpectrum && !hasAudio ? { spectrogram: null } : {})
    });
    return {
      data: {
        startSeconds,
        endSeconds,
        frameCount: result.frames.length,
        hasAudio: !!result.audio,
        ...(wantSpectrum ? { hasSpectrogram: !!result.spectrogram } : {}),
        frames: result.frames.map(({ timestampSeconds, mimeType, byteSize }) => ({
          timestampSeconds,
          mimeType,
          byteSize
        }))
      },
      content:
        `Video ${startSeconds}–${endSeconds}s: ${result.frames.length} frames, audio: ${!!result.audio}` +
        (wantSpectrum
          ? result.spectrogram
            ? ', spectrogram included'
            : ', spectrogram unavailable: no audio track'
          : ''),
      media: [saved]
    };
  }
}
export function runMedia(name: MediaToolName, args: unknown, ctx: ToolRuntimeContext) {
  if (!ctx.media)
    throw new AgentError('MAR_AGENT_TOOL_NOT_AVAILABLE', 'Media tool is unavailable.');
  if (
    ctx.outputsOnly &&
    (name !== 'video_read' || (args as { action?: string })?.action === 'bind')
  )
    invalid('Request this observation separately from native video reads.');
  return ctx.media.execute(name, args, ctx.signal);
}
