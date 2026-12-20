import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpeg from 'ffmpeg-static';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { spectrogram } from '../../src/host/spectrogram.js';
import { LocalAgentHost } from '../../src/host.js';
import { analyzeSpectrum, sampleRate, fftSize } from '../../src/host/spectrum-analysis.js';
import { mediaCost, inlineMediaBytes } from '../../src/model/inline-media-budget.js';

it('reports a stable image error if native rendering is unavailable', async () => {
  vi.doMock('sharp', () => {
    throw new Error('native library loading failed');
  });
  try {
    await expect(spectrogram(0, 1, 1).render(new AbortController().signal)).rejects.toMatchObject({
      code: 'MAR_AGENT_IMAGE_PROCESSING_UNAVAILABLE'
    });
  } finally {
    vi.doUnmock('sharp');
  }
});

it('keeps the waveform continuous when one PCM sample spans several pixels', () => {
  const plot = analyzeSpectrum(0.0125, 1320, 1);
  const samples = Buffer.alloc(300 * 2);
  for (let i = 0; i < 300; i++) samples.writeInt16LE(i < 150 ? 16384 : -16384, i * 2);
  plot.write(samples);
  const { low, high } = plot.finish();
  expect(high.slice(0, 660).every((v) => v === 0.5)).toBe(true);
  expect(low.slice(660).every((v) => v === -0.5)).toBe(true);
});

it('keeps short anti-phase tones in long intervals across odd PCM boundaries', () => {
  const plot = analyzeSpectrum(1200, 1320, 2);
  const samples = Buffer.alloc(sampleRate * 4);
  for (let i = 0; i < sampleRate; i++) {
    const n = Math.round(16384 * Math.sin((2 * Math.PI * 4000 * i) / sampleRate));
    samples.writeInt16LE(n, 4 * i);
    samples.writeInt16LE(-n, 4 * i + 2);
  }
  plot.write(samples.subarray(0, 513));
  plot.write(samples.subarray(513, 4800));
  const { power, low, high } = plot.finish();
  const bins = power.slice(0, fftSize / 2);
  expect((bins.indexOf(Math.max(...bins)) * sampleRate) / fftSize).toBeCloseTo(4000, -2);
  expect(Math.max(...bins)).toBeGreaterThan(0.2);
  expect(low[0]).toBeLessThan(-0.4);
  expect(high[0]).toBeGreaterThan(0.4);
  expect(power.slice(fftSize / 2).some(Boolean)).toBe(false);
});

it('renders a delayed tone on the frame clock, including after seeking, without consuming frame slots', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-spectrum-'));
  const host = new LocalAgentHost({ workspace: home, homeDirectory: home });
  const signal = new AbortController().signal;
  try {
    if (typeof ffmpeg !== 'string') throw new Error('Missing bundled FFmpeg');
    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=black:s=96x64:r=10:d=3',
      '-itsoffset',
      '1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=4000:sample_rate=48000:duration=1',
      '-c:v',
      'mpeg4',
      '-c:a',
      'pcm_s16le',
      join(home, 'tone.mov')
    ]);
    const source = await host.media.open({ path: 'tone.mov' }, signal);
    const spec = { spectrogram: true, audio: false, startSeconds: 0, endSeconds: 3 };
    await expect(
      source.read({ ...spec, startSeconds: 1, endSeconds: 1.01249 }, signal)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    for (const [startSeconds, endSeconds] of [
      [1, 1.0125],
      [0.001, 0.0135]
    ] as const) {
      const minimum = await source.read({ ...spec, startSeconds, endSeconds }, signal);
      expect(minimum.spectrogram?.mimeType).toBe('image/png');
    }
    const first = await source.read(spec, signal);
    expect(first.frames).toEqual([]);
    expect(first.audio).toBeUndefined();
    expect(first.spectrogram?.mimeType).toBe('image/png');
    expect(
      mediaCost({ type: 'video_segment', startSeconds: 0, endSeconds: 3, ...first }).encoded
    ).toBe(inlineMediaBytes(first.spectrogram!));
    const mixed = await source.read(
      { ...spec, audio: true, startSeconds: 0.5, endSeconds: 2.5, frames: { fps: 2 } },
      signal
    );
    expect(mixed.frames.map((f) => f.timestampSeconds)).toEqual([0.5, 1, 1.5, 2]);
    expect(mixed.audio?.mimeType).toBe('audio/mp4');
    const ordinary = await source.read(
      { startSeconds: 0.5, endSeconds: 2.5, audio: true, frames: { fps: 2 } },
      signal
    );
    expect(ordinary).toEqual({ frames: mixed.frames, audio: mixed.audio });
    for (const [part, begin, end] of [
      [first, 0, 3],
      [mixed, 0.5, 2.5]
    ] as const) {
      const { data, info } = await sharp(Buffer.from(part.spectrogram!.dataBase64!, 'base64'))
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([1536, 768]);
      // Inspect the 4 kHz row, not the waveform or a numeric side channel.
      const bright = (time: number) => {
        const x = 100 + Math.round((1320 * (time - begin)) / (end - begin));
        return Math.max(...[308, 309, 310, 311, 312].map((y) => data[(y * info.width + x) * 3]!));
      };
      expect(bright(0.95)).toBeLessThan(150);
      expect(bright(1.05)).toBeGreaterThan(190);
      expect(bright(1.95)).toBeGreaterThan(190);
      expect(bright(2.05)).toBeLessThan(150);
    }
    await expect(source.read({ ...spec, startSeconds: 3 }, signal)).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    await expect(
      source.read(
        { ...spec, frames: { fps: 2, size: { width: 4096, height: 4096 } }, endSeconds: 2 },
        signal
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT' });
    const abort = AbortSignal.abort();
    await expect(source.read(spec, abort)).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    await host.dispose();
    await rm(home, { recursive: true, force: true });
  }
});
