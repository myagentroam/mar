import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { jsonLines } from '../../storage/streams/json-lines.js';
import { loadQuickJS } from './quickjs-engine.js';

// The transport thread stays interruptible during synchronous guest loops.
// The flag is private to one lease and is never exposed to QuickJS.
if (isMainThread) {
  const flags = new Map();
  const worker = new Worker(new URL(import.meta.url), { workerData: process.argv.slice(2) });
  worker.on('message', (message) => {
    if (message.kind === 'done' || message.kind === 'error') flags.delete(message.lease);
    process.stdout.write(JSON.stringify(message) + '\n');
  });
  worker.on('exit', (code) => process.exit(code));
  for await (const line of jsonLines(process.stdin)) {
    const frame = JSON.parse(line);
    if (typeof frame.code === 'string') {
      if (flags.has(frame.lease)) throw Error('Duplicate cell lease.');
      const flag = new Int32Array(new SharedArrayBuffer(4));
      flags.set(frame.lease, flag);
      worker.postMessage({ frame, flag });
    } else if (flags.has(frame.lease)) {
      if (frame.kind === 'cancel') Atomics.store(flags.get(frame.lease), 0, 1);
      worker.postMessage({ frame });
    }
  }
  await worker.terminate();
} else {
  const [coreModuleUrl, variantModuleUrl] = workerData;
  let module;
  try {
    module = await loadQuickJS({ coreModuleUrl, variantModuleUrl });
  } catch {
    /* Report startup failure against the requesting lease below. */
  }
  const active = new Map();
  let session;
  parentPort.on('message', ({ frame, flag }) => {
    if (flag) {
      if (!module) {
        parentPort.postMessage({
          lease: frame.lease,
          kind: 'error',
          code: 'MAR_AGENT_CODE_ENGINE_FAILED',
          message: 'QuickJS initialization failed.'
        });
        return;
      }
      if (!active.size && frame.reload) {
        session?.dispose();
        session = undefined;
      }
      session ??= module.session();
      void execute(frame, flag);
      return;
    }
    const cell = active.get(frame.lease);
    if (!cell) return;
    if (frame.kind === 'cancel') {
      cell.controller.abort();
      return;
    }
    const deferred = cell.pending.get(frame.id);
    if (!deferred) throw Error('Unexpected tool reply.');
    if (frame.kind === 'data') deferred.stream?.push(frame.data);
    else {
      cell.pending.delete(frame.id);
      if (frame.ok) deferred.resolve(frame.output);
      else
        deferred.reject(
          Object.assign(new Error(frame.error.message), {
            code: frame.error.code,
            data: frame.error.data
          })
        );
    }
  });

  async function execute(frame, flag) {
    const { lease } = frame;
    const send = (message) => parentPort.postMessage({ ...message, lease });
    let sequence = 0;
    const pending = new Map();
    const controller = new AbortController();
    active.set(lease, { pending, controller });
    const engine = session.create();
    let state, failure;
    try {
      state = await engine.execute({
        ...frame,
        signal: controller.signal,
        interrupted: () => Atomics.load(flag, 0) !== 0,
        onFailureState: (checkpoint) => {
          state = checkpoint;
        },
        onYield: () => send({ kind: 'yield' }),
        onObserve: (observation) => send({ kind: 'observe', observation }),
        onToolCall: (call, stream) =>
          new Promise((resolve, reject) => {
            const id = ++sequence;
            pending.set(id, { resolve, reject, stream });
            if (stream) stream.close = () => send({ kind: 'stream.close', id });
            send({
              kind: 'call',
              ...(stream ? { stream: true } : {}),
              id,
              operationId: call.callId,
              name: call.name,
              arguments: call.arguments
            });
          })
      });
      if (pending.size)
        throw Object.assign(new Error('Unawaited tool calls remain.'), {
          code: 'MAR_AGENT_CODE_INCOMPLETE'
        });
    } catch (error) {
      failure = error;
    } finally {
      controller.abort();
      for (const deferred of pending.values()) deferred.reject(controller.signal.reason);
      pending.clear();
      await engine.dispose();
      active.delete(lease);
    }
    const reusable =
      !!state &&
      !!lease &&
      module.heapBytes() <= frame.limits.memoryBytes &&
      process.memoryUsage.rss() <= frame.limits.idleRssBytes;
    send({
      ...(failure
        ? {
            kind: 'error',
            code: typeof failure.code === 'string' ? failure.code : 'MAR_AGENT_CODE_ENGINE_FAILED',
            message: String(failure.message ?? failure).slice(0, 4096)
          }
        : { kind: 'done' }),
      ...state,
      reusable
    });
  }
}
