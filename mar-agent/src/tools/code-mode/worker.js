import { jsonLines } from '../../shared/streams/json-lines.js';
import { loadQuickJS } from './quickjs-engine.js';

// Only QuickJS evaluates model source. Dependency URLs come from the Host at process launch.
const [, , coreModuleUrl, variantModuleUrl] = process.argv;
let module;
let active;

// Each lease owns its reply map. A late callback cannot address another cell.
async function execute(frame) {
  const { lease } = frame;
  let sequence = 0;
  const pending = new Map();
  const controller = new AbortController();
  const send = (message) => process.stdout.write(JSON.stringify({ ...message, lease }) + '\n');
  let engine;
  active = { pending, lease };
  try {
    module ??= await loadQuickJS({ coreModuleUrl, variantModuleUrl });
    engine = module.create();
    const result = await engine.execute({
      code: frame.code,
      hasHeredocs: frame.hasHeredocs,
      tools: frame.tools,
      listedTools: frame.listedTools,
      parameterlessTools: frame.parameterlessTools,
      state: frame.state,
      stateRecency: frame.stateRecency,
      limits: frame.limits,
      signal: controller.signal,
      onYield: () => send({ kind: 'yield' }),
      onObserve: (value) => send({ kind: 'observe', observation: value }),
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
    await engine.dispose();
    engine = undefined;
    controller.abort();
    active = undefined;
    send({
      kind: 'done',
      stateMutations: result.stateMutations,
      stateTouches: result.stateTouches,
      // WASM pages and Node allocator arenas can stay resident after disposal.
      reusable:
        !!lease &&
        module.heapBytes() <= frame.limits.memoryBytes &&
        process.memoryUsage.rss() <= frame.limits.idleRssBytes
    });
  } catch (error) {
    controller.abort(error);
    for (const deferred of pending.values()) deferred.reject(error);
    pending.clear();
    try {
      await engine?.dispose();
    } catch {
      // Report the original engine failure even if disposal also fails.
    }
    send({
      kind: 'error',
      code: typeof error?.code === 'string' ? error.code : 'MAR_AGENT_CODE_ENGINE_FAILED',
      message: String(error?.message ?? error).slice(0, 4096)
    });
  }
}

// Nested replies must remain readable while execute awaits a tool.
for await (const line of jsonLines(process.stdin)) {
  const frame = JSON.parse(line);
  if (!active && typeof frame.code === 'string') {
    void execute(frame);
    continue;
  }
  if (!active || frame.lease !== active.lease) throw Error('Invalid cell lease.');
  const deferred = active.pending.get(frame.id);
  if (!deferred) throw Error('Unexpected tool reply.');
  if (frame.kind === 'data') deferred.stream?.push(frame.data);
  else {
    active.pending.delete(frame.id);
    if (frame.ok) deferred.resolve(frame.output);
    else deferred.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
  }
}
