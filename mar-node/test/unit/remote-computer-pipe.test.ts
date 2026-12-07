import { decodeByteFrame } from '@myagentroam/protocol';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { RemoteComputerPipe } from '../../src/computer-use/remote-pipe.js';
import type { ComputerUseBinding } from '../../src/computer-use/provider.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPp8AAAAASUVORK5CYII=',
  'base64'
);

function fixture(call: ComputerUseBinding['call']) {
  const release = vi.fn(async () => undefined);
  const bind = vi.fn(async () => ({ call, wait: vi.fn(), close: vi.fn() }));
  const pipe = new RemoteComputerPipe(bind, release);
  const output: ReturnType<typeof decodeByteFrame>[] = [];
  pipe.onData((bytes) => {
    expect(bytes.readUInt32BE()).toBe(bytes.length - 4);
    output.push(decodeByteFrame(bytes.subarray(4)));
  });
  const exit = new Promise<number>((resolve) => pipe.onExit(resolve));
  return { bind, release, pipe, output, exit };
}

describe('remote Computer Use pipe', () => {
  it.each([1_000, 0, null])(
    'rejects CLI yieldMs=%s before binding or dispatching',
    async (yieldMs) => {
      const call = vi.fn<ComputerUseBinding['call']>();
      const f = fixture(call);
      f.pipe.write(Buffer.from(`${JSON.stringify({ code: 'return 1;', yieldMs })}\n`));
      f.pipe.end();
      await f.exit;
      expect(f.output.map(({ metadata }) => metadata)).toEqual([
        expect.objectContaining({
          type: 'error',
          code: 'COMPUTER_REQUEST_INVALID',
          message: expect.stringContaining('`yieldMs`')
        })
      ]);
      expect(f.bind).not.toHaveBeenCalled();
      expect(call).not.toHaveBeenCalled();
    }
  );

  it('serializes coalesced and split JSONL and returns PNGs as opaque bytes before EOF', async () => {
    const call = vi.fn<ComputerUseBinding['call']>().mockImplementation(async ({ code }) => ({
      status: 'COMPLETED',
      taskId: 'task',
      outcome: 'SUCCEEDED',
      runtimeGeneration: 1,
      script: {
        ok: true,
        value: code,
        calls: [],
        console: [],
        consoleTruncated: false,
        driverCalls: 0,
        maxCalls: 100,
        elapsedMs: 1
      },
      images: [{ mimeType: 'image/png', dataBase64: png.toString('base64'), width: 1, height: 1 }]
    }));
    const f = fixture(call);
    f.pipe.write(Buffer.from('{"code":"first"}\n{"co'));
    f.pipe.write(Buffer.from('de\":\"second\"}\n'));
    f.pipe.end();
    await expect(f.exit).resolves.toBe(0);
    expect(f.bind).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
    expect(call.mock.calls.map(([input]) => input)).toEqual([
      { code: 'first', timeoutMs: 30_000 },
      { code: 'second', timeoutMs: 30_000 }
    ]);
    expect(f.output.map(({ metadata }) => metadata.type)).toEqual([
      'result',
      'report',
      'image',
      'png',
      'complete',
      'result',
      'report',
      'image',
      'png',
      'complete'
    ]);
    for (const frame of f.output.filter(({ metadata }) => metadata.type === 'png'))
      expect(Buffer.from(frame.payload)).toEqual(png);
  });

  it('normalizes a native zoom JPEG for the PNG-only CLI without changing capture order', async () => {
    const jpeg = await sharp({ create: { width: 3, height: 2, channels: 3, background: 'red' } })
      .jpeg()
      .toBuffer();
    const call = vi.fn<ComputerUseBinding['call']>().mockResolvedValue({
      status: 'COMPLETED',
      taskId: 'task',
      outcome: 'SUCCEEDED',
      runtimeGeneration: 1,
      images: [
        { mimeType: 'image/png', dataBase64: png.toString('base64'), width: 1, height: 1 },
        { mimeType: 'image/jpeg', dataBase64: jpeg.toString('base64'), width: 3, height: 2 }
      ]
    });
    const f = fixture(call);
    f.pipe.write(Buffer.from('{"code":"capture"}\n'));
    f.pipe.end();
    await expect(f.exit).resolves.toBe(0);
    const payloads = f.output
      .filter(({ metadata }) => metadata.type === 'png')
      .map(({ payload }) => Buffer.from(payload));
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toEqual(png);
    await expect(sharp(payloads[1]).metadata()).resolves.toMatchObject({
      format: 'png',
      width: 3,
      height: 2
    });
  });

  it('cancels pending work, discards queued requests and releases the binding after disconnect', async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const call = vi.fn<ComputerUseBinding['call']>().mockImplementation(async (_input, signal) => {
      entered();
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true })
      );
      throw signal.reason;
    });
    const f = fixture(call);
    f.pipe.write(Buffer.from('{"code":"active"}\n{"code":"queued"}\n'));
    await started;
    await f.pipe.close();
    expect(call).toHaveBeenCalledOnce();
    expect(f.output).toEqual([]);
    expect(f.release).toHaveBeenCalledOnce();
  });

  it.each([
    { outcome: 'OUTCOME_UNKNOWN', cleanupFailed: undefined },
    { outcome: 'SUCCEEDED', cleanupFailed: true }
  ] as const)('ends the pipe after an unusable desktop result: %j', async (result) => {
    const call = vi.fn<ComputerUseBinding['call']>().mockResolvedValue({
      status: 'COMPLETED',
      taskId: 'task',
      outcome: result.outcome,
      ...(result.cleanupFailed ? { cleanupFailed: true } : {}),
      runtimeGeneration: 2,
      script: {
        ok: result.outcome === 'SUCCEEDED',
        calls: [],
        console: [],
        consoleTruncated: false,
        driverCalls: 0,
        maxCalls: 100,
        elapsedMs: 1
      }
    });
    const f = fixture(call);
    f.pipe.write(Buffer.from('{"code":"first"}\n{"code":"queued"}\n'));
    f.pipe.end();
    const code = await f.exit;
    expect(call).toHaveBeenCalledOnce();
    expect(code).toBe(1);
    expect(f.output.map(({ metadata }) => metadata.type)).toEqual(['result', 'report', 'complete']);
    expect(f.output[0]!.metadata.outcome).toBe(result.outcome);
    // `cleanupFailed` travels in the single report payload, not the header.
    const report = JSON.parse(
      new TextDecoder().decode(f.output.find(({ metadata }) => metadata.type === 'report')!.payload)
    ) as Record<string, unknown>;
    expect(report['cleanupFailed']).toBe(result.cleanupFailed);
    expect(f.release).toHaveBeenCalledOnce();
  });

  it('does not dispatch a truncated record at EOF', async () => {
    const call = vi.fn<ComputerUseBinding['call']>();
    const f = fixture(call);
    f.pipe.write(Buffer.from('{"code":"uncommitted"}'));
    expect(() => f.pipe.end()).toThrow('COMPUTER_REQUEST_INVALID');
    await f.pipe.close();
    expect(f.bind).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });
});
