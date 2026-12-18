import { ExecutionMedia } from '../../src/tools/local/media.js';
import { prepareSessionModelRequest } from '../../src/sdk/request-preparation.js';
import { openAiInput } from '../../src/model/responses-request.js';
import { assertInlineMediaBudget, MiB } from '../../src/model/inline-media-budget.js';
import { mediaParts } from '../../src/model/responses-media.js';
import { ffmpegInput } from '../../src/host/ffmpeg-input.js';
import { planMedia, emptyCost } from '../../src/session/media-window.js';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { startResponsesWebSocketServer } from './support/responses-transport-servers.js';
import { LocalAgentHost } from '../../src/host.js';
import { createAgent, SecretValue } from '../../src/index.js';
import { ResourceInputProjection } from '../../src/sdk/resource-input.js';
import type { ModelMessage } from '../../src/model/contracts.js';
import { parseInlineMediaGc } from '../../src/session/inline-media.js';

it.each([
  'http-full',
  'http-continue',
  'http-expired',
  'http-broken',
  'http-hook',
  'http-mixed',
  'http-steer',
  'ws',
  'ws-reconnect'
])(
  'round trips audio and native reads over %s',
  async (mode) => {
    const websocket = mode.startsWith('ws');
    const responsesPreviousResponseId = !websocket && mode !== 'http-full';
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const home = await mkdtemp(join(tmpdir(), 'mar-av-'));
    const requests: Record<string, unknown>[] = [];
    let id = '';
    const respond = (request: unknown) => {
      const data = JSON.stringify(request);
      const n = requests.push(request as Record<string, unknown>);
      id = /"video_id":"(local_[^"]+)"/.exec(data)?.[1] ?? id;
      const item =
        n === 1
          ? {
              type: 'function_call',
              name: 'audio_read',
              arguments: JSON.stringify({ path: 'clip.wav', startSeconds: 0.12, endSeconds: 0.85 })
            }
          : n === 2
            ? {
                type: 'function_call',
                name: 'video_open',
                arguments: JSON.stringify({ path: 'clip.mp4' })
              }
            : n === 3
              ? { type: 'video_metadata_call', execution: 'client', video_id: id }
              : n === 4
                ? {
                    type: 'video_read_call',
                    execution: 'client',
                    video_id: id,
                    modalities: ['frames', 'audio'],
                    start_seconds: 1,
                    end_seconds: 3,
                    frames: { fps: 2, size: { width: 64, height: 48 } }
                  }
                : {
                    type: 'message',
                    role: 'assistant',
                    phase: 'final_answer',
                    content: [{ type: 'output_text', text: 'done' }]
                  };
      const output = {
        id: `item-${n}`,
        status: 'completed',
        ...(n < 5 ? { call_id: `call-${n}` } : {}),
        ...item
      };
      const batch =
        n === 3 && mode === 'http-mixed'
          ? [
              output,
              {
                id: 'skill',
                call_id: 'load',
                type: 'function_call',
                name: 'skill_load',
                arguments: JSON.stringify({ name: 'sample' })
              },
              {
                id: 'search',
                call_id: 'discover',
                type: 'function_call',
                name: 'run_code',
                arguments: JSON.stringify({
                  code: "await tools.tool_search({query:'mcp__external__lookup'});"
                })
              }
            ]
          : [output];
      const events = [
        { type: 'response.created', response: { id: `r${n}` } },
        ...(n === 3 && !mixed
          ? []
          : batch.map((item, output_index) => ({
              type: 'response.output_item.done',
              item,
              output_index
            }))),
        { type: 'response.completed', response: { id: `r${n}`, output: batch, usage: {} } }
      ];
      return events;
    };
    const ws = websocket
      ? await startResponsesWebSocketServer([], {
          respond,
          ...(mode === 'ws-reconnect' ? { closeAfterRequestIndexes: [3] } : {})
        })
      : undefined;
    const server =
      ws?.server ??
      createServer(async (req, res) => {
        let data = '';
        for await (const piece of req) data += piece;
        const events = respond(JSON.parse(data));
        if (mode === 'http-expired' && requests.length === 4) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { code: 'previous_response_not_found', message: 'Response expired.' }
            })
          );
          return;
        }
        if (mode === 'http-steer' && requests.length === 4) {
          reading.resolve();
          await resume.promise;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (mode === 'http-broken' && requests.length === 4) events.splice(1);
        res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
      });
    if (!ws) await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error();
    const mixed = mode === 'http-mixed';
    if (mixed) {
      const dir = join(home, '.agents', 'skills', 'sample');
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'SKILL.md'),
        '---\nname: sample\ndescription: Example\n---\nDeferredSkillBody'
      );
    }
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace: home,
      ...(mixed
        ? {
            mcpTools: [
              {
                name: 'mcp__external__lookup',
                description: 'Lookup records',
                inputSchema: { type: 'object', properties: {} }
              }
            ]
          }
        : {})
    });
    let candidates = 0;
    const model = {
      id: 'test',
      name: 'Test',
      modelId: 'test',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: `http://127.0.0.1:${addr.port}`,
      apiKey: new SecretValue('test'),
      inputCapabilities: ['TEXT', 'AUDIO', 'VIDEO'],
      outputCapabilities: ['TEXT'],
      contextWindowTokens: 100000,
      maxOutputTokens: 1024,
      hostedWebSearch: false,
      reasoningEfforts: [],
      enabled: true
    } as const;
    const agent = await createAgent({
      mode: 'normal',
      host,
      extensions: [
        {
          id: 'inspect-native',
          apiVersion: '1.0',
          attachSession(context) {
            if (mixed)
              context.hooks.intercept('prompt.sections', (input, _call, next) =>
                next({
                  ...input,
                  sections: [
                    ...input.sections,
                    {
                      id: 'inspect-native:dynamic',
                      text: requests.length >= 3 ? 'DeferredPromptUpdate' : 'InitialPrompt'
                    }
                  ]
                })
              );
            context.hooks.intercept('model.request', (request, _call, next) => {
              if (++candidates > 10) throw Error('Repeated candidate');
              if (mode === 'http-hook' && requests.length === 3)
                return next({
                  ...request,
                  messages: request.messages.map((m) =>
                    m.role === 'user' ? { ...m, content: 'changed prefix' } : m
                  )
                });
              return next(request);
            });
          }
        }
      ],
      models: [
        {
          ...model,
          ...(mixed ? { codeMode: true } : {}),
          ...(websocket ? { responsesTransport: { transport: 'WEBSOCKET' as const } } : {}),
          responsesPreviousResponseId: websocket || responsesPreviousResponseId,
          inputCapabilities: [...model.inputCapabilities],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: []
        }
      ]
    });
    try {
      const ffmpeg = createRequire(import.meta.url)('ffmpeg-static');
      execFileSync(ffmpeg, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=800:duration=4',
        '-ar',
        '24000',
        join(home, 'clip.wav')
      ]);
      execFileSync(ffmpeg, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=red:s=160x120:d=4',
        '-i',
        join(home, 'clip.wav'),
        '-c:v',
        'libx264',
        join(home, 'clip.mp4')
      ]);
      const session = await agent.createSession({ workspace: home });
      const execution = session.run({
        prompt: 'inspect clip.wav and clip.mp4'
      });
      if (mode === 'http-steer') {
        await Promise.race([
          reading.promise,
          execution.result().then(() => {
            throw Error('Stopped before native read');
          })
        ]);
        try {
          expect(
            (
              await session.steer({
                expectedExecutionId: execution.executionId,
                prompt: 'follow-up-guidance',
                clientMessageId: 'native-steer'
              })
            ).status
          ).toBe('accepted');
        } finally {
          resume.resolve();
        }
      }
      const result = await execution.result();
      expect(JSON.stringify(requests[0]?.input)).not.toMatch(
        /input_audio|input_video_reference|data:/
      );
      if (mode === 'http-hook') {
        expect(result.status).toBe('failed');
        expect(requests).toHaveLength(3);
        return;
      }
      if (mixed) {
        expect(result).toMatchObject({ status: 'completed' });
        expect(requests[3]?.previous_response_id).toBe('r3');
        expect((requests[3]?.input as { call_id: string }[]).map((x) => x.call_id)).toEqual([
          'call-3',
          'load',
          'discover'
        ]);
        expect(requests).toHaveLength(5);
        expect(requests[4]).toMatchObject({
          previous_response_id: 'r4',
          input: [{ call_id: 'call-4', type: 'video_read_call_output' }]
        });
        expect(JSON.stringify(requests.slice(3))).not.toMatch(
          /DeferredSkillBody|mcp_discovery|DeferredPromptUpdate/
        );
        expect((await session.run({ prompt: 'next' }).result()).status).toBe('completed');
        const next = JSON.stringify(requests.at(-1)?.input);
        expect(next.match(/DeferredSkillBody/g)).toHaveLength(1);
        expect(next).toContain('mcp_discovery');
        expect(next.match(/DeferredPromptUpdate/g)).toHaveLength(1);
        return;
      }
      if (mode === 'http-expired' || mode === 'http-broken') {
        expect(result.status).toBe('failed');
        expect(requests).toHaveLength(4);
        expect(requests[3]).toMatchObject({
          previous_response_id: 'r3',
          input: [{ type: 'video_metadata_call_output', call_id: 'call-3' }]
        });
        return;
      }
      expect(result).toMatchObject({ status: 'completed' });
      expect(requests).toHaveLength(mode === 'http-steer' ? 6 : 5);
      if (mode === 'http-steer') {
        expect(JSON.stringify(requests.slice(0, 5)).includes('follow-up-guidance')).toBe(false);
        expect(JSON.stringify(requests[5]?.input).match(/follow-up-guidance/g)?.length).toBe(1);
      }
      if (ws) expect(ws.connections()).toBe(mode === 'ws-reconnect' ? 2 : 1);
      if (responsesPreviousResponseId || websocket) {
        for (const n of mode === 'ws-reconnect' ? [3] : [3, 4]) {
          expect(requests[n]?.previous_response_id).toBe(`r${n}`);
          expect(requests[n]?.input).toEqual([
            expect.objectContaining({
              call_id: `call-${n}`,
              type: n === 3 ? 'video_metadata_call_output' : 'video_read_call_output'
            })
          ]);
        }
      }
      const nativeOutputs = requests.flatMap(
        (request) => request.input as Record<string, unknown>[]
      );
      expect(
        nativeOutputs.find((item) => item.type === 'video_metadata_call_output')
      ).not.toHaveProperty('status');
      expect(nativeOutputs.find((item) => item.type === 'video_read_call_output')).toHaveProperty(
        'status',
        'completed'
      );
      const body = JSON.stringify(
        responsesPreviousResponseId || mode === 'ws'
          ? requests.flatMap((request) => request.input)
          : requests[4]!.input
      );
      if (!responsesPreviousResponseId && mode !== 'ws')
        expect(body.match(/"type":"input_audio"/g)).toHaveLength(1);
      expect(id).toMatch(/^local_/);
      expect(body).toContain('video_metadata_call_output');
      expect(body).toContain('video_read_call_output');
      expect(body.match(/data:image\/jpeg/g)).toHaveLength(4);
      expect(body).toContain('"timestamp_seconds":2.5');
      expect(body).not.toContain('data:audio/wav');
      const clips = [...body.matchAll(/data:audio\/mp4;base64,([A-Za-z0-9+/=]+)/g)];
      // Binding the first video changes the tool catalog and can resend the audio observation.
      expect(new Set(clips.map(([, encoded]) => encoded)).size).toBe(2);
      expect(clips.length).toBe(responsesPreviousResponseId || mode === 'ws' ? 3 : 2);
      for (const [, encoded] of clips) {
        const buffer = Buffer.from(encoded!, 'base64');
        expect(buffer.toString('ascii', 4, 8)).toBe('ftyp');
        expect(buffer.length).toBeLessThan(32000);
      }

      const again = await agent.openSession(session.id);
      expect((await again.run({ prompt: 'continue' }).result()).status).toBe('completed');
      if (websocket) {
        expect(JSON.stringify(requests.at(-1)?.input)).toContain('continue');
      } else if (responsesPreviousResponseId) {
        expect(requests.at(-1)?.previous_response_id).toBe(mode === 'http-steer' ? 'r6' : 'r5');
        expect(JSON.stringify(requests.at(-1)?.input)).not.toContain('data:');
      } else
        expect(JSON.stringify(requests.at(-1)?.input).match(/data:image\/jpeg/g)).toHaveLength(4);
      const journals = (await readdir(home, { recursive: true })).filter((x) =>
        x.endsWith('.jsonl')
      );
      expect(journals.length).toBeGreaterThan(0);
      for (const journal of journals)
        expect(await readFile(join(home, journal), 'utf8')).not.toContain('dataBase64');
    } finally {
      await agent.dispose();
      server.close();
      await rm(home, { recursive: true, force: true });
    }
  },
  20000
);

it('collects whole observations even in image URL mode under decoded audio pressure', async () => {
  const m = (id: string): ModelMessage => ({
    role: 'tool',
    callId: id,
    content: 'ok',
    media: [
      {
        type: 'audio',
        audio: {
          mimeType: 'audio/mpeg',
          durationSeconds: 600,
          sampleRate: 24000,
          channels: 1,
          byteSize: 10,
          resourceId: id
        }
      }
    ]
  });
  const history = [m('one')];
  const proj = new ResourceInputProjection(
    true,
    { readResource: async () => undefined },
    's',
    history
  );
  const request = { messages: [...history, m('two')], tools: [], system: '' };
  proj.observe(request.messages);
  const candidate = await proj.gcCandidate(request, [], true);
  expect(candidate?.reason).toBe('HARD_LIMIT');
  expect(candidate?.state).toMatchObject({
    version: 2,
    evictedThrough: { sourceId: 'tool:one', mediaIndex: 0 }
  });
  expect(
    parseInlineMediaGc({ ...candidate, state: { ...candidate?.state, version: 1 } })
  ).toBeUndefined();
  expect(parseInlineMediaGc(candidate)).toBeDefined();
  expect(parseInlineMediaGc({ ...candidate, budget: undefined })).toBeUndefined();
  expect(candidate?.project(request.messages).map((m) => m.media?.length)).toEqual([0, 1]);
});

it('returns to the image target immediately when the last audio is evicted', () => {
  const MiB = 1048576;
  const entries = [{ rollout: 0 }, { rollout: 0 }, { rollout: 0 }];
  const costs = new Map([
    [0, { encoded: 9 * MiB, decoded: 10 * MiB, mixed: 1 }],
    [1, { encoded: 5 * MiB, decoded: 0, mixed: 0 }],
    [2, { encoded: 4 * MiB, decoded: 0, mixed: 0 }]
  ]);
  expect(planMedia(entries, 1, costs, emptyCost(), false)).toBeUndefined();
  expect(planMedia(entries, 2, costs, emptyCost(), false)).toMatchObject({
    index: 1,
    reason: 'SOFT_LIMIT',
    afterBytes: 4 * MiB
  });
  expect(() =>
    planMedia(entries, 2, costs, { encoded: 33 * MiB, decoded: 1, mixed: 1 }, true)
  ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_INLINE_MEDIA_LIMIT' }));
});
it('omits an entire audiovisual segment when switching to a video-only model', async () => {
  const message: ModelMessage = {
    role: 'tool',
    callId: 'segment',
    content: 'clip',
    media: [
      {
        type: 'video_segment',
        startSeconds: 0,
        endSeconds: 1,
        frames: [{ mimeType: 'image/jpeg', timestampSeconds: 0, byteSize: 2, resourceId: 'frame' }],
        audio: {
          mimeType: 'audio/wav',
          durationSeconds: 1,
          startSeconds: 0,
          sampleRate: 24000,
          channels: 1,
          byteSize: 10,
          resourceId: 'sound'
        }
      }
    ]
  };
  const projection = new ResourceInputProjection(
    false,
    {
      readResource: async () => undefined,
      readMedia: async () => {
        throw Error('unexpected read');
      }
    },
    's',
    [message],
    { audio: false, video: true }
  );
  const request = await projection.prepare({ messages: [message], tools: [], system: '' });
  expect(request.messages[0]?.media).toEqual([]);
  expect(request.messages[0]?.content).toContain('omitted');
  expect(message.media).toHaveLength(1);
});

it('isolates input tracks, prefers defaults, skips cover art and reports display rotation', () => {
  const header = `Input #0, mov, from 'recording':
  Duration: 01:02:03.45, start: 0.0
  Stream #0:0: Video: mjpeg, yuv420p, 800x800, 90k tbr (attached pic)
  Stream #0:1: Audio: aac, 48000 Hz, mono, fltp
  Stream #0:2[0x3](eng): Audio: aac, 48000 Hz, stereo, fltp (default)
  Stream #0:3[0x4](und): Video: h264, yuv420p, 1920x1080, 29.97 fps, 30 tbr
      Side data:
        displaymatrix: rotation of -90.00 degrees
Stream mapping:
  Stream #0:0: Video: h264, yuv420p, 320x240, 60 fps (default)`;
  expect(ffmpegInput(header)).toMatchObject({
    durationSeconds: 3723.45,
    width: 1080,
    height: 1920,
    fps: 29.97,
    video: { index: 3 },
    audio: { index: 2, channels: 2 }
  });
  expect(() => ffmpegInput('  Duration: N/A')).toThrowError(
    expect.objectContaining({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' })
  );
});
it('samples compressed audio again by resource, handles cancellation and rejects invalid containers', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-sound-'));
  const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
  try {
    const signal = new AbortController().signal;
    const ffmpeg = createRequire(import.meta.url)('ffmpeg-static');
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=duration=3',
      '-ac',
      '2',
      join(home, 'sample.mp3')
    ]);
    const file = await host.media.open({ path: 'sample.mp3' }, signal);
    const { audio } = await file.read({ startSeconds: 0, endSeconds: 2, audio: true }, signal);
    expect(audio).toMatchObject({ mimeType: 'audio/mp4', sampleRate: 24000, channels: 2 });
    const saved = await host.media.open({ audio: audio! }, signal);
    expect(
      (await saved.read({ startSeconds: 0, endSeconds: 2, audio: true }, signal)).audio
    ).toEqual(audio);
    expect(
      (await saved.read({ startSeconds: 0.5, endSeconds: 1.5, audio: true }, signal)).audio
        ?.durationSeconds
    ).toBe(1);
    await expect(
      file.read({ startSeconds: 0, endSeconds: 1, audio: true }, AbortSignal.abort())
    ).rejects.toMatchObject({ name: 'AbortError' });
    await writeFile(join(home, 'bad.mp4'), 'not a movie');
    await expect(host.media.open({ path: 'bad.mp4' }, signal)).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
  } finally {
    await host.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

it('preserves attachment order after losing an earlier recording and image, including compact replay', async () => {
  const message: ModelMessage = {
    role: 'user',
    content: 'check',
    metadata: { source: 'user', recordId: 'entry' },
    images: [
      { resourceId: 'gone', mimeType: 'image/png', byteSize: 1 },
      { mimeType: 'image/png', dataBase64: 'Yg==' }
    ],
    media: [
      {
        type: 'audio',
        position: 0,
        audio: {
          resourceId: 'unavailable',
          mimeType: 'audio/mp4',
          byteSize: 3,
          sampleRate: 24000,
          channels: 1,
          durationSeconds: 1
        }
      },
      { type: 'video_reference', position: 2, videoId: 'local_1' },
      {
        type: 'audio',
        position: 3,
        audio: {
          dataBase64: 'YQ==',
          mimeType: 'audio/mp4',
          byteSize: 1,
          sampleRate: 24000,
          channels: 1,
          durationSeconds: 1
        }
      }
    ]
  };
  const projection = new ResourceInputProjection(
    false,
    { readResource: async () => undefined, readMedia: async () => undefined },
    's',
    [message]
  );
  const request = { messages: [message], tools: [], system: '' };
  const replay = projection.captureReplay(request.messages);
  for (const prepared of [await projection.prepare(request), await replay.prepare(request)]) {
    const row = prepared.messages[0]!;
    expect(row.images).toHaveLength(1);
    expect(mediaParts(row.media!, ['image'])).toEqual([
      expect.objectContaining({ type: 'input_video_reference' }),
      expect.objectContaining({ type: 'input_audio' }),
      'image'
    ]);
  }
  expect(message.media?.[2]?.position).toBe(3);
});

it('gates namespaced video_open before any host probe and rejects forged binding routes over WS', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-video-gate-'));
  const calls = [
    {
      name: 'video_open',
      arguments: JSON.stringify({
        path: 'private.mp4',
        permission: { action: 'ask', reason: 'Read recording?' }
      })
    },
    { name: 'video_read', arguments: JSON.stringify({ action: 'bind', path: 'private.mp4' }) },
    {
      name: 'video_open',
      arguments: JSON.stringify({ action: 'metadata', path: 'private.mp4', permission: null })
    }
  ];
  const rounds = Array.from({ length: 4 }, (_, i) => {
    const item = {
      id: `it-${i}`,
      status: 'completed',
      ...(calls[i]
        ? { type: 'function_call', namespace: 'mar', call_id: `c-${i}`, ...calls[i] }
        : {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: 'done' }]
          })
    };
    return [
      { type: 'response.created', response: { id: `r-${i}` } },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: `r-${i}`, output: [item], usage: {} } }
    ];
  });
  const fixture = await startResponsesWebSocketServer([], { responsesByRequest: rounds });
  const approval = vi.fn(async () => 'REJECTED' as const);
  const host = new LocalAgentHost({ workspace: home, homeDirectory: home, approval });
  const open = vi.spyOn(host.media, 'open').mockRejectedValue(new Error('Unexpected file probe'));
  const agent = await createAgent({
    mode: 'normal',
    host,
    models: [
      {
        id: 'test',
        name: 'Test',
        modelId: 'test',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: fixture.baseUrl,
        apiKey: new SecretValue('test'),
        inputCapabilities: ['TEXT', 'VIDEO'],
        outputCapabilities: ['TEXT'],
        contextWindowTokens: 100000,
        maxOutputTokens: 1024,
        hostedWebSearch: false,
        reasoningEfforts: [],
        enabled: true,
        titleGeneration: false,
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesToolNamespace: 'mar'
      }
    ]
  });
  try {
    const session = await agent.createSession({ workspace: home, title: 'Gate' });
    expect(await session.run({ prompt: 'inspect', permissionMode: 'auto' }).result()).toMatchObject(
      { status: 'completed', finalAnswer: 'done' }
    );
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ toolName: 'video_read', callId: 'c-0' }),
        input: { action: 'bind', path: 'private.mp4' }
      }),
      expect.anything()
    );
    expect(fixture.requests).toHaveLength(4);
    expect(JSON.stringify(fixture.requests[1])).toContain('MAR_AGENT_APPROVAL_REJECTED');
    expect(open).not.toHaveBeenCalled();
  } finally {
    await agent.dispose();
    fixture.server.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('never forwards audio or video references embedded in a user row', () => {
  const image = { mimeType: 'image/png', dataBase64: 'YWJj' };
  const audio = {
    type: 'audio' as const,
    position: 1,
    audio: {
      mimeType: 'audio/mp4',
      durationSeconds: 1,
      channels: 1,
      sampleRate: 24000,
      byteSize: 3,
      dataBase64: 'ZGVm'
    }
  };
  const user: ModelMessage = {
    role: 'user',
    content: 'inspect',
    images: [image, { ...image }],
    media: [audio, { type: 'video_reference', videoId: 'local_injected' }]
  };
  const input = openAiInput([user], [image], 'test', true);
  expect(input).toMatchObject([
    {
      role: 'user',
      content: [{ type: 'input_text' }, { type: 'input_image' }, { type: 'input_image' }]
    }
  ]);
  const large = { ...image, dataBase64: 'A'.repeat(16 * MiB) };
  expect(() => assertInlineMediaBudget({ messages: [{ ...user, images: [large] }] })).toThrowError(
    expect.objectContaining({ code: 'MAR_AGENT_INLINE_MEDIA_LIMIT' })
  );
  expect(() =>
    assertInlineMediaBudget({ messages: [{ ...user, images: [large, large] }], images: [large] })
  ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_INLINE_MEDIA_LIMIT' }));
});

it.each([
  ['encoded', 12, 16, 32],
  ['decoded', 16, 24, 48]
] as const)(
  'distinguishes exact and over-limit %s watermarks',
  (dimension, target, trigger, hard) => {
    const cost = (n: number) => ({ encoded: 1, decoded: 0, mixed: 1, [dimension]: n });
    const plan = (n: number, emergency = false) =>
      planMedia([{ rollout: 0 }], 2, new Map([[0, cost(n)]]), emptyCost(), emergency);
    expect(plan(target * MiB)).toBeUndefined();
    expect(plan(target * MiB + 1)?.reason).toBe('TEXT_GC');
    expect(plan(trigger * MiB)?.reason).toBe('TEXT_GC');
    expect(plan(trigger * MiB + 1)?.reason).toBe('SOFT_LIMIT');
    expect(plan(hard * MiB, true)).toBeUndefined();
    expect(plan(hard * MiB + 1, true)?.reason).toBe('HARD_LIMIT');
  }
);

it('validates a v2 receipt at image thresholds after mixed media has left the window', () => {
  const state = {
    version: 2,
    consideredThrough: { sourceId: 'input:i', mediaIndex: 0 },
    evictedThrough: { sourceId: 'input:i', mediaIndex: 0 }
  };
  const history = new Map([[0, { ...emptyCost(), encoded: 16 * MiB }]]);
  const plan = planMedia([{ rollout: 0 }], 0, history, emptyCost(), true, true);
  expect(parseInlineMediaGc({ ...plan, state })?.reason).toBe('HARD_LIMIT');
  expect(parseInlineMediaGc({ ...plan, state, budget: undefined })).toBeUndefined();
});

it('rejects fresh images above the image ceiling after removing the last historic video', () => {
  const video = { encoded: 9 * MiB, mixed: 1, decoded: 0 };
  const images = { encoded: 16 * MiB, mixed: 0, decoded: 0 };
  expect(() =>
    planMedia(
      [{ rollout: 0 }, { rollout: 0 }],
      0,
      new Map([
        [0, video],
        [1, video]
      ]),
      images,
      true
    )
  ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_INLINE_MEDIA_LIMIT' }));
});

it('keeps original cursor slots when the selected model hides images before an audio attachment', async () => {
  const user: ModelMessage = {
    role: 'user',
    metadata: { source: 'user', recordId: 'mixed' },
    content: 'mixed',
    images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }],
    media: [
      {
        type: 'audio',
        position: 1,
        audio: {
          mimeType: 'audio/mp4',
          durationSeconds: 1,
          channels: 1,
          sampleRate: 24000,
          byteSize: 3,
          dataBase64: 'ZGVm'
        }
      }
    ]
  };
  const window = new ResourceInputProjection(false, { readResource: async () => undefined }, 's', [
    user
  ]);
  window.adoptGc({ version: 2, evictedThrough: { sourceId: 'input:mixed', mediaIndex: 0 } });
  const repeated = { ...user, images: [user.images![0]!, user.images![0]!] };
  window.observe([repeated]);
  const replay = await window.prepare({ messages: [repeated], tools: [], system: '' });
  expect(replay.messages[0]?.images).toEqual(user.images);
  expect(replay.messages[0]?.media?.[0]?.position).toBe(0);
  const candidate = prepareSessionModelRequest(
    { messages: [user], tools: [], system: '' },
    { protocol: 'OPENAI_RESPONSES', inputCapabilities: ['TEXT', 'AUDIO'] },
    [],
    [],
    false
  );
  const prepared = await window.prepare(candidate);
  expect(prepared.messages[0]?.images).toBeUndefined();
  expect(prepared.messages[0]?.media).toEqual(user.media);
  expect(window.historyView([user])[0]?.media).toEqual([{ ...user.media![0], position: 0 }]);
  expect(user.media![0]?.position).toBe(1);
  expect(
    (await window.captureReplay(candidate.messages).prepare(candidate)).messages[0]?.media
  ).toEqual(user.media);
});

it.each(['ANTHROPIC_MESSAGES', 'OPENAI_RESPONSES'] as const)(
  'downgrades unavailable video calls and their aliases together for %s',
  (protocol) => {
    const messages: ModelMessage[] = [];
    for (const [id, type] of [
      ['open', 'function_call'],
      ['read', 'video_read_call']
    ] as const) {
      messages.push(
        {
          role: 'provider',
          provider: 'OPENAI_RESPONSES',
          content: '',
          item: {
            type,
            call_id: id,
            ...(id === 'open' ? { name: 'video_open' } : { video_id: 'local_1' })
          }
        },
        {
          role: 'tool_call',
          name: 'video_read',
          callId: id,
          content: '',
          arguments: { action: id === 'open' ? 'bind' : 'read' }
        },
        {
          role: 'tool',
          name: 'video_read',
          callId: id,
          content: 'old video',
          media: [{ type: 'video_reference', videoId: 'local_1' }]
        }
      );
    }
    const request = prepareSessionModelRequest(
      { messages, system: '', tools: [] },
      {
        protocol,
        inputCapabilities: protocol === 'ANTHROPIC_MESSAGES' ? ['TEXT', 'VIDEO'] : ['TEXT']
      },
      [],
      [],
      false
    );
    expect(request.messages.map((m) => m.role)).toEqual(['user', 'user']);
    expect(
      request.messages.every((m) => m.contextKind === 'contextual' && !m.media && !m.callId)
    ).toBe(true);
    expect(messages).toHaveLength(6);
  }
);

it('samples a silent variable-rate MOV on the requested timeline through the final partial interval', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-vfr-'));
  const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
  const signal = new AbortController().signal;
  try {
    const ffmpeg = createRequire(import.meta.url)('ffmpeg-static');
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:size=80x60:rate=10:duration=2',
      '-f',
      'lavfi',
      '-i',
      'color=blue:size=80x60:rate=4:duration=2',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0[out]',
      '-map',
      '[out]',
      '-fps_mode',
      'vfr',
      '-c:v',
      'libx264',
      join(home, 'scene.mov')
    ]);
    const source = await host.media.open({ path: 'scene.mov' }, signal);
    expect(source).toMatchObject({ width: 80, height: 60, hasAudio: false });
    const request = { startSeconds: 1, endSeconds: 3, frames: { fps: 2 }, audio: false };
    const { frames } = await source.read(request, signal);
    expect(frames.map((f) => f.timestampSeconds)).toEqual([1, 1.5, 2, 2.5]);
    const sharp = (await import('sharp')).default;
    const colors = await Promise.all(
      frames.map(async (frame) => {
        const [r, , b] = await sharp(Buffer.from(frame.dataBase64!, 'base64'))
          .resize(1, 1)
          .raw()
          .toBuffer();
        return r! > b! ? 'red' : 'blue';
      })
    );
    expect(colors).toEqual(['red', 'red', 'blue', 'blue']);
    const end = source.durationSeconds;
    const tail = await source.read(
      { ...request, startSeconds: end - 0.65, endSeconds: end },
      signal
    );
    expect(tail.frames.map((f) => f.timestampSeconds)).toEqual([end - 0.65, end - 0.65 + 0.5]);
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-i',
      join(home, 'scene.mov'),
      '-f',
      'lavfi',
      '-i',
      'sine=duration=1',
      '-c:v',
      'copy',
      join(home, 'short.mov')
    ]);
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-itsoffset',
      '0.5',
      '-i',
      join(home, 'scene.mov'),
      '-f',
      'lavfi',
      '-i',
      'sine=duration=5',
      '-c:v',
      'copy',
      join(home, 'delayed.mov')
    ]);
    const delayed = await host.media.open({ path: 'delayed.mov' }, signal);
    const before = { ...request, startSeconds: 0, endSeconds: 0.5, frames: { fps: 4 } };
    await expect(delayed.read(before, signal)).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    const visible = await delayed.read({ ...before, endSeconds: 1 }, signal);
    expect(visible.frames.map((frame) => frame.timestampSeconds)).toEqual([0.5, 0.75]);
    const short = await host.media.open({ path: 'short.mov' }, signal);
    await expect(
      short.read({ startSeconds: 2, endSeconds: 3, audio: true }, signal)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    for (const content of [
      '#EXTM3U\n#EXTINF:2,\nscene.mov\n',
      'ffconcat version 1.0\nfile scene.mov\n'
    ]) {
      await writeFile(join(home, 'list.mov'), content);
      await expect(host.media.open({ path: 'list.mov' }, signal)).rejects.toMatchObject({
        code: 'MAR_AGENT_TOOL_INPUT_INVALID'
      });
    }
  } finally {
    await host.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

it('reopens after hard audio GC and keeps both video observations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-media-reopen-'));
  const requests: string[] = [];
  let videoId = '';
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const n = requests.push(body);
    videoId = /"video_id":"(local_[^"]+)"/.exec(body)?.[1] ?? videoId;
    const item = {
      id: `item-${n}`,
      status: 'completed',
      ...(n === 1 || n === 6
        ? {
            type: 'function_call',
            call_id: 'audio-' + n,
            name: 'audio_read',
            arguments: JSON.stringify({ path: 'voice.wav' })
          }
        : n === 2
          ? {
              type: 'function_call',
              call_id: 'bind',
              name: 'video_open',
              arguments: JSON.stringify({ path: 'screen.mp4' })
            }
          : n === 3 || n === 4
            ? {
                type: 'video_read_call',
                execution: 'client',
                call_id: `read-${n}`,
                video_id: videoId,
                modalities: ['frames'],
                start_seconds: n === 3 ? 0 : 1,
                end_seconds: n === 3 ? 4 : 2,
                frames:
                  n === 3 ? { fps: 1 } : { fps: 2, crop: { x: 0, y: 0, width: 48, height: 32 } }
              }
            : {
                type: 'message',
                role: 'assistant',
                phase: 'final_answer',
                content: [{ type: 'output_text', text: 'done' }]
              })
    };
    const events = [
      { type: 'response.created', response: { id: `r${n}` } },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: `r${n}`, output: [item], usage: {} } }
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  const boot = () =>
    createAgent({
      mode: 'normal',
      host: new LocalAgentHost({ workspace: home, homeDirectory: home }),
      models: [
        {
          id: 'test',
          name: 'test',
          protocol: 'OPENAI_RESPONSES',
          modelId: 'test',
          baseUrl: `http://127.0.0.1:${address.port}`,
          apiKey: new SecretValue('test'),
          inputCapabilities: ['TEXT', 'VIDEO', 'AUDIO'],
          outputCapabilities: ['TEXT'],
          contextGcMode: 'off',
          contextWindowTokens: 1000000,
          maxOutputTokens: 1024,
          hostedWebSearch: false,
          reasoningEfforts: [],
          enabled: true
        }
      ]
    });
  let agent = await boot();
  try {
    const ff = createRequire(import.meta.url)('ffmpeg-static');
    execFileSync(ff, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=80x60:d=4',
      '-c:v',
      'libx264',
      join(home, 'screen.mp4')
    ]);
    execFileSync(ff, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=8000:cl=mono:d=530',
      join(home, 'voice.wav')
    ]);
    const session = await agent.createSession({ workspace: home });
    expect(
      (await session.run({ prompt: 'look twice at screen.mp4 and listen to voice.wav' }).result())
        .status
    ).toBe('completed');
    expect(requests).toHaveLength(5);
    expect(requests[4]!.match(/data:image\/jpeg/g)?.length).toBe(6);
    // Identical inputs cost separate decoded slots. Two 530 s clips exceed 48 MiB.
    expect((await session.run({ prompt: 'listen again to voice.wav' }).result()).status).toBe(
      'completed'
    );
    await agent.dispose();
    agent = await boot();
    const reopened = await agent.openSession(session.id);
    expect((await reopened.run({ prompt: 'continue' }).result()).status).toBe('completed');
    expect(requests).toHaveLength(8);
    for (const text of requests.slice(6)) {
      expect(text.match(/data:audio\/mp4/g)?.length).toBe(1);
      expect(text.match(/Audio omitted/g)?.length).toBe(1);
      expect(text.match(/data:image\/jpeg/g)?.length).toBe(6);
      expect(text.match(/"type":"video_read_call_output"/g)?.length).toBe(2);
    }
    const journals = (await readdir(home, { recursive: true })).filter((path) =>
      path.endsWith('.jsonl')
    );
    const history = (
      await Promise.all(journals.map((path) => readFile(join(home, path), 'utf8')))
    ).join('\n');
    expect(history).toContain('context.gc.completed');
    expect(history).toContain('HARD_LIMIT');
    expect(history).not.toContain('dataBase64');
  } finally {
    await agent.dispose();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
it('replays the surviving occurrence of repeated audio after prefix eviction', async () => {
  const item = {
    type: 'audio' as const,
    audio: {
      mimeType: 'audio/mp4',
      dataBase64: 'YQ==',
      byteSize: 1,
      durationSeconds: 1,
      sampleRate: 24000,
      channels: 1
    }
  };
  const message: ModelMessage = {
    role: 'tool',
    callId: 'twice',
    content: 'heard',
    media: [item, item]
  };
  const window = new ResourceInputProjection(false, { readResource: async () => undefined }, 's', [
    message
  ]);
  window.adoptGc({ version: 2, evictedThrough: { sourceId: 'tool:twice', mediaIndex: 0 } });
  const request = { messages: [message], system: '', tools: [] };
  for (const result of [
    window.historyView([message]),
    (await window.prepare(request)).messages,
    (await window.captureReplay([message]).prepare(request)).messages
  ]) {
    expect(result[0]?.media).toEqual([item]);
    expect(result[0]?.content.match(/Audio omitted/g)).toHaveLength(1);
  }
});

it('counts request-level images in a locked video prefix before saving a new read', async () => {
  const persistMedia = vi.fn(
    async (_id: string, m: NonNullable<ModelMessage['media']>[number]) => m
  );
  const media = new ExecutionMedia(
    {
      open: async () => ({
        width: 1,
        height: 1,
        durationSeconds: 1,
        fps: 1,
        hasAudio: false,
        read: async () => ({
          frames: [{ mimeType: 'image/jpeg', timestampSeconds: 0, byteSize: 8 * MiB }]
        })
      })
    },
    { persistMedia },
    's',
    {
      protocol: 'OPENAI_RESPONSES',
      responsesNativeVideo: true,
      inputCapabilities: ['TEXT', 'IMAGE', 'VIDEO']
    }
  );
  const signal = new AbortController().signal;
  const binding = await media.execute('video_read', { action: 'bind', path: 'clip' }, signal);
  const reference = binding.media![0]!;
  if (reference.type !== 'video_reference') throw Error('missing reference');
  media.startBatch({
    messages: [{ role: 'user', content: 'look' }],
    images: [{ mimeType: 'image/png', dataBase64: 'A'.repeat(12 * MiB) }],
    system: '',
    tools: []
  });
  const read = () =>
    media.execute(
      'video_read',
      {
        action: 'read',
        videoId: reference.videoId,
        startSeconds: 0,
        endSeconds: 1,
        modalities: ['frames'],
        frames: { fps: 1 }
      },
      signal
    );
  await read();
  await expect(read()).rejects.toMatchObject({ code: 'MAR_AGENT_INLINE_MEDIA_LIMIT' });
  expect(persistMedia).toHaveBeenCalledTimes(1);
});

it('rebuilds video pairs from generic history when switching Responses models', () => {
  const messages: ModelMessage[] = [];
  const videoId = 'local_old';
  for (const action of ['bind', 'metadata', 'read'] as const) {
    const args =
      action === 'bind'
        ? { action, path: 'a.mp4', permission: { action: 'allow' } }
        : action === 'metadata'
          ? { action, videoId }
          : {
              action,
              videoId,
              startSeconds: 1,
              endSeconds: 2,
              modalities: ['frames'],
              frames: { fps: 1 }
            };
    messages.push(
      {
        role: 'provider',
        provider: 'OPENAI_RESPONSES',
        providerModelId: 'old',
        content: '',
        item: {
          type: action === 'bind' ? 'function_call' : 'video_' + action + '_call',
          call_id: action,
          id: 'private-item'
        }
      },
      { role: 'tool_call', name: 'video_read', callId: action, arguments: args, content: '' },
      {
        role: 'tool',
        name: 'video_read',
        callId: action,
        content: 'ok',
        media: [
          action === 'bind'
            ? { type: 'video_reference', videoId }
            : action === 'metadata'
              ? {
                  type: 'video_metadata',
                  width: 1,
                  height: 1,
                  fps: 1,
                  hasAudio: false,
                  durationSeconds: 2
                }
              : {
                  type: 'video_segment',
                  startSeconds: 1,
                  endSeconds: 2,
                  frames: [
                    { mimeType: 'image/jpeg', timestampSeconds: 1, byteSize: 1, dataBase64: 'YQ==' }
                  ]
                }
        ]
      }
    );
  }
  const input = openAiInput(messages, undefined, 'new', true);
  expect(input).toMatchObject([
    {
      type: 'function_call',
      name: 'video_open',
      call_id: 'bind',
      arguments: JSON.stringify({ path: 'a.mp4', permission: { action: 'allow' } })
    },
    { type: 'function_call_output', call_id: 'bind' },
    {
      role: 'user',
      content: expect.arrayContaining([
        expect.objectContaining({ type: 'input_video_reference', video_id: videoId })
      ])
    },
    { type: 'video_metadata_call', call_id: 'metadata', video_id: videoId, execution: 'client' },
    { type: 'video_metadata_call_output', call_id: 'metadata', output: { duration_seconds: 2 } },
    {
      type: 'video_read_call',
      call_id: 'read',
      video_id: videoId,
      start_seconds: 1,
      end_seconds: 2,
      modalities: ['frames'],
      frames: { fps: 1 },
      execution: 'client'
    },
    {
      type: 'video_read_call_output',
      call_id: 'read',
      output: { frames: [{ image_url: 'data:image/jpeg;base64,YQ==' }] }
    }
  ]);
  expect(JSON.stringify(input)).not.toContain('private-item');
});

it.each([
  [2, 0.5, 16384],
  [30, 0.5, 15360],
  [30, 0.7, 90000]
] as const)(
  'samples the displayed frame at %i fps across a cut at %s s with timescale %i',
  async (rate, cut, timescale) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-frame-boundary-'));
    const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
    const signal = new AbortController().signal;
    try {
      const ffmpeg = createRequire(import.meta.url)('ffmpeg-static');
      execFileSync(ffmpeg, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `color=red:s=64x64:r=${rate}:d=2,drawbox=color=blue:t=fill:enable=gte(n\\,${cut * rate})`,
        '-c:v',
        'libx264',
        '-video_track_timescale',
        String(timescale),
        '-g',
        String(rate / 2),
        join(home, 'cut.mp4')
      ]);
      const source = await host.media.open({ path: 'cut.mp4' }, signal);
      const sharp = (await import('sharp')).default;
      const sample = async (startSeconds: number, endSeconds: number, fps = 1) => {
        const { frames } = await source.read(
          { startSeconds, endSeconds, frames: { fps }, audio: false },
          signal
        );
        return Promise.all(
          frames.map(async (frame) => {
            const [red, , blue] = await sharp(Buffer.from(frame.dataBase64!, 'base64'))
              .resize(1, 1)
              .raw()
              .toBuffer();
            return [frame.timestampSeconds, red! > blue! ? 'red' : 'blue'];
          })
        );
      };
      for (const [start, end] of [
        [0, 0.2],
        [0.1, 0.2],
        [0.46, 0.49],
        [0.48, 0.49],
        [0.499999, 0.5],
        [0.499999999, 0.5],
        [0.5, 0.6],
        [1.0000001, 1.01],
        [1.99, 2]
      ] as const) {
        expect
          .soft(await sample(start, end), `${start}–${end}`)
          .toEqual([[start, start < cut ? 'red' : 'blue']]);
      }
      // Put a later grid point on either side of the cut as well as exactly on it.
      for (const fps of [7, 9, 11, 13, 15, 24, 25, 30, 50, 29.97]) {
        for (const delta of [-1e-10, 0, 1e-10]) {
          const start = cut - 1 / fps + delta;
          const second = start + 1 / fps;
          expect
            .soft(await sample(start, cut + 0.01, fps), `${rate} -> ${fps} fps, delta ${delta}`)
            .toEqual([
              [start, 'red'],
              [second, second < cut ? 'red' : 'blue']
            ]);
        }
      }
      // The next representable end can still multiply back to an integer slot count.
      expect(await sample(0, 0.7, 50)).toHaveLength(35);
      expect((await sample(0, 0.7000000000000001, 50)).at(-1)).toEqual([0.7, 'blue']);
      await expect(sample(0, 1.777777777777778, 36)).rejects.toMatchObject({
        code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT'
      });
      const batch = await sample(0, 0.8, 80);
      expect(batch).toEqual(
        Array.from({ length: 64 }, (_, i) => [i / 80, i / 80 < cut ? 'red' : 'blue'])
      );
      expect(await sample(0.25, 0.75, 4)).toEqual([
        [0.25, 'red'],
        [0.5, cut > 0.5 ? 'red' : 'blue']
      ]);
    } finally {
      await host.dispose();
      await rm(home, { recursive: true, force: true });
    }
  }
);
