import { ExtensionRequestBridge } from '../../src/extensions/model-request.js';
import { projectModelRequest } from '../../src/sdk/model-input-projection.js';
import { executeCapturedTool } from '../../src/tools/runtime.js';
import { it, expect, vi } from 'vitest';
import { ExecutionMedia, viewVideo, viewVideoWithAudio } from '../../src/tools/local/media.js';
import { mediaEnabled } from '../../src/model/tool-declarations.js';
import { openAiInput } from '../../src/model/responses-request.js';
import { anthropicMessages } from '../../src/model/anthropic-messages.js';
import { ResourceInputProjection } from '../../src/sdk/resource-input.js';
import type { ModelMessage } from '../../src/model/contracts.js';
import type { MediaSelection } from '../../src/tools/media-contract.js';

const frame = { mimeType: 'image/jpeg', timestampSeconds: 3.5, dataBase64: 'YWJj', byteSize: 3 };
const audio = {
  mimeType: 'audio/mp4',
  startSeconds: 3,
  durationSeconds: 1,
  sampleRate: 24000,
  channels: 1,
  dataBase64: 'ZGVm',
  byteSize: 3
};
const request = {
  action: 'read',
  path: 'clip.mp4',
  startSeconds: 3,
  endSeconds: 4,
  frames: {
    fps: 2,
    size: { width: 120, height: 80 },
    crop: { width: 240, height: 160, x: 0, y: 0 }
  }
};
const model = {
  protocol: 'OPENAI_RESPONSES',
  inputCapabilities: ['TEXT', 'IMAGE', 'VIDEO', 'AUDIO'],
  responsesNativeVideo: false
} satisfies Parameters<typeof mediaEnabled>[0];
const signal = new AbortController().signal;
it('selects exactly one video tool and hides unavailable audio', () => {
  for (const native of [true, false]) {
    const selected = { ...model, responsesNativeVideo: native };
    expect(mediaEnabled(selected, 'video_read')).toBe(native);
    expect(mediaEnabled(selected, 'view_video')).toBe(!native);
  }
  expect(mediaEnabled({ ...model, inputCapabilities: ['TEXT', 'IMAGE'] }, 'view_video')).toBe(
    false
  );
  expect(viewVideo.inputSchema.properties).toMatchObject({
    modalities: { items: { enum: ['frames', 'spectrogram'] } }
  });
  expect(viewVideoWithAudio.inputSchema.properties).toMatchObject({
    modalities: { items: { enum: ['frames', 'audio', 'spectrogram'] } }
  });
});
it('samples the requested modalities and replays timestamped images without native calls or unsupported audio', async () => {
  const spectrogram = { mimeType: 'image/png', byteSize: 3, dataBase64: 'Z2hp' };
  const read = vi.fn(async (s: MediaSelection) => ({
    ...(s.spectrogram ? { spectrogram } : {}),
    frames: s.frames ? [frame] : [],
    ...(s.audio ? { audio } : {})
  }));
  const open = vi.fn(async () => ({
    durationSeconds: 4,
    width: 320,
    height: 240,
    fps: 8,
    hasAudio: true,
    read
  }));
  const store = {
    persistMedia: async (_id: string, m: NonNullable<ModelMessage['media']>[number]) => m
  };
  const media = new ExecutionMedia({ open }, store, 's', model);
  const visual = new ExecutionMedia({ open }, store, 's', {
    ...model,
    protocol: 'ANTHROPIC_MESSAGES'
  });
  await expect(
    visual.execute('view_video', { ...request, modalities: ['audio'] }, signal)
  ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
  expect(open).not.toHaveBeenCalled();
  const spectrumOnly = {
    action: 'read',
    path: request.path,
    startSeconds: 3,
    endSeconds: 4,
    modalities: ['spectrogram']
  };
  const image = await visual.execute('view_video', spectrumOnly, signal);
  expect(image.media).toEqual([
    { type: 'video_segment', startSeconds: 3, endSeconds: 4, frames: [], spectrogram }
  ]);
  expect(read).toHaveBeenCalledWith(
    { startSeconds: 3, endSeconds: 4, audio: false, spectrogram: true },
    signal
  );
  await expect(
    visual.execute('view_video', { ...spectrumOnly, modalities: ['frames', 'spectrogram'] }, signal)
  ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
  read.mockClear();
  const metadata = await visual.execute(
    'view_video',
    { path: request.path, action: 'metadata' },
    signal
  );
  expect(metadata.media).toBeUndefined();
  expect(metadata.content).toContain('320×240');
  expect(read).not.toHaveBeenCalled();
  await visual.execute('view_video', request, signal);
  expect(read).toHaveBeenLastCalledWith(
    { startSeconds: 3, endSeconds: 4, audio: false, frames: request.frames },
    signal
  );
  const combo = await media.execute(
    'view_video',
    { ...spectrumOnly, modalities: ['audio', 'spectrogram'] },
    signal
  );
  const withoutAudio = new ResourceInputProjection(
    false,
    { readResource: async () => undefined },
    's',
    [],
    { localVideo: true, video: false, audio: false }
  );
  const replayed = await withoutAudio.prepare({
    messages: [
      { role: 'tool', name: 'view_video', callId: 'combo', content: '', media: combo.media! }
    ],
    tools: [],
    system: ''
  });
  expect(replayed.messages[0]?.media).toEqual(image.media);
  const track = await media.execute('view_video', { ...request, modalities: ['audio'] }, signal);
  expect(track.media?.[0]).toMatchObject({ type: 'video_segment', frames: [], audio });
  expect(read).toHaveBeenLastCalledWith({ startSeconds: 3, endSeconds: 4, audio: true }, signal);
  await media.execute('view_video', { ...request, modalities: ['frames', 'audio'] }, signal);
  expect(read).toHaveBeenLastCalledWith(
    { startSeconds: 3, endSeconds: 4, audio: true, frames: request.frames },
    signal
  );
  const args = { ...request, modalities: ['frames', 'audio', 'spectrogram'] };
  const result = await executeCapturedTool(
    'builtin',
    { name: 'view_video', arguments: args, callId: 'c' },
    { media, signal } as Parameters<typeof executeCapturedTool>[2]
  );
  expect(read).toHaveBeenLastCalledWith(
    { startSeconds: 3, endSeconds: 4, audio: true, spectrogram: true, frames: request.frames },
    signal
  );
  const pair = { name: 'view_video', callId: 'c', content: '' };
  const messages: ModelMessage[] = [
    { ...pair, role: 'tool_call', arguments: args },
    { ...pair, role: 'tool', media: result.media! }
  ];
  const wire = JSON.stringify(openAiInput(messages, undefined, 'test', false));
  expect(wire).toContain('Sample at 3.5s');
  expect(wire).toContain('Audio starts at 3s');
  expect(wire).toContain('data:image/jpeg;base64,YWJj');
  expect(wire).toContain('data:audio/mp4;base64,ZGVm');
  expect(wire).not.toContain('video_read_call');
  expect(wire).toContain('data:image/png;base64,Z2hp');
  const projection = new ResourceInputProjection(
    false,
    { readResource: async () => undefined },
    's',
    messages,
    { localVideo: true, video: false, audio: false }
  );
  const plain = await projection.prepare({ messages, tools: [], system: '' });
  const replay = JSON.stringify(anthropicMessages(plain.messages));
  expect(replay).toContain('Sample at 3.5s');
  expect(replay).toContain('YWJj');
  expect(replay).toContain('Z2hp');
  expect(replay).not.toContain('ZGVm');
  expect(plain.messages[1]?.media?.[0]).not.toHaveProperty('audio');
  expect(result.media?.[0]).toHaveProperty('audio');
  const silentSource = { ...(await open()), hasAudio: false };
  open.mockResolvedValue(silentSource);
  await expect(visual.execute('view_video', spectrumOnly, signal)).rejects.toMatchObject({
    code: 'MAR_AGENT_TOOL_INPUT_INVALID'
  });
  const silent = await visual.execute(
    'view_video',
    { ...request, modalities: ['frames', 'spectrogram'] },
    signal
  );
  expect(silent.data).toMatchObject({ frameCount: 1, hasSpectrogram: false });
  expect(silent.content).toContain('no audio track');
  expect(
    JSON.stringify(
      anthropicMessages([
        { ...pair, role: 'tool_call', arguments: args },
        { ...pair, role: 'tool', media: silent.media! }
      ])
    )
  ).toContain('no audio track');
  const native = new ExecutionMedia({ open }, store, 's', { ...model, responsesNativeVideo: true });
  await expect(
    native.execute('video_read', { ...spectrumOnly, videoId: 'local' }, signal)
  ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
});

it('keeps later cell samples aligned when replay omits an earlier recording and strips a soundtrack', async () => {
  const observations = ['first', 'second'].map((id) => ({
    id,
    type: 'tool_result' as const,
    source: { callId: id, toolName: id === 'first' ? 'audio_read' : 'view_video', input: {} },
    outcome: 'completed' as const,
    result: { content: id }
  }));
  const messages = [
    {
      role: 'tool' as const,
      name: 'run_code_wait',
      callId: 'batch',
      content: '[]',
      observations,
      media: [
        { type: 'audio' as const, audio, observationId: 'first' },
        {
          type: 'video_segment' as const,
          startSeconds: 3,
          endSeconds: 4,
          frames: [frame],
          audio,
          observationId: 'second'
        }
      ]
    }
  ];
  const projection = new ResourceInputProjection(
    false,
    { readResource: async () => undefined },
    's',
    messages,
    { localVideo: true, video: false, audio: false }
  );
  const prepared = await projection.prepare({ messages, tools: [], system: '' });
  const wire = JSON.stringify(
    anthropicMessages([
      {
        role: 'tool_call',
        name: 'run_code_wait',
        callId: 'batch',
        arguments: { cellId: 'c_123456789012' },
        content: ''
      },
      ...projectModelRequest(prepared).messages
    ])
  );
  expect(wire).toMatch(/Audio omitted.*second.*Sample at 3.5s.*YWJj/);
  expect(wire).not.toContain('ZGVm');
  expect(messages[0]!.media[1]).toHaveProperty('audio');
  const edited = {
    ...messages[0]!,
    images: [{ mimeType: 'image/png', resourceId: 'a'.repeat(64) }],
    content: 'edited',
    textBlocks: [{ text: 'edited', cache: true as const }]
  };
  const replay = await projection.prepare({ messages: [edited], tools: [], system: '' });
  const result = replay.messages[0]!;
  expect(result.content).toMatch(/^edited\nAudio omitted/);
  expect(result.textBlocks?.map((block) => block.text).join('')).toBe(result.content);
  expect(result.content).toContain('Image unavailable');
  expect(result.content).not.toContain('second');
});

it.each([false, true])(
  'preserves Code Mode samples when middleware edits text (blocks: %s)',
  (blocks) => {
    const pair = { name: 'run_code', callId: 'batch' };
    const bridge = new ExtensionRequestBridge('test', {
      system: '',
      tools: [],
      messages: [
        { ...pair, role: 'tool_call', arguments: 'sample()', content: '' },
        {
          ...pair,
          role: 'tool',
          content: 'private original',
          images: [{ mimeType: 'image/png', dataBase64: 'cG5n' }],
          media: [
            {
              type: 'video_segment',
              observationId: 'clip',
              startSeconds: 3,
              endSeconds: 4,
              frames: [frame]
            },
            {
              type: 'video_segment',
              observationId: 'next',
              startSeconds: 5,
              endSeconds: 6,
              frames: [{ ...frame, timestampSeconds: 5.5, dataBase64: 'eHl6' }]
            }
          ]
        }
      ]
    });
    const edited = bridge.lower({
      ...bridge.view,
      messages: bridge.view.messages.map((m) =>
        m.role !== 'tool'
          ? m
          : {
              ...m,
              content: 'edited',
              ...(blocks ? { textBlocks: [{ text: 'edited', cache: true as const }] } : {})
            }
      )
    });
    const messages = projectModelRequest(edited).messages;
    const anthropic = JSON.stringify(anthropicMessages(messages));
    for (const wire of [
      anthropic,
      JSON.stringify(openAiInput(messages, undefined, 'test', false))
    ]) {
      expect(wire).not.toContain('private original');
      expect(wire).toMatch(
        /edited.*cG5n.*Media 1:.*Sample at 3.5s.*YWJj.*Media 2:.*Sample at 5.5s.*eHl6/
      );
    }
    if (blocks) expect(anthropic).toContain('cache_control');
  }
);
