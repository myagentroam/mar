import { jsonLines } from '../../shared/streams/json-lines.js';
import { createQuickJSEngine } from './quickjs-engine.js';

// Only QuickJS evaluates model source. Dependency URLs come from the Host at process launch.
const [, , coreModuleUrl, variantModuleUrl] = process.argv;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const pending = new Map();
const controller = new AbortController();
let sequence = 0;
let started = false;
async function receive(line) {
  let engine;
  try {
    const frame = JSON.parse(line);
    if (started) {
      const deferred = pending.get(frame.id);
      if (!deferred) return;
      if (frame.kind === 'data') {
        deferred.stream?.push(frame.data);
        return;
      }
      pending.delete(frame.id);
      if (frame.ok) deferred.resolve(frame.output);
      else
        deferred.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
      return;
    }
    started = true;
    engine = await createQuickJSEngine({ coreModuleUrl, variantModuleUrl });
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
    await new Promise((resolve) =>
      process.stdout.write(
        JSON.stringify({
          kind: 'done',
          stateMutations: result.stateMutations,
          stateTouches: result.stateTouches
        }) + '\n',
        resolve
      )
    );
  } catch (error) {
    controller.abort(error);
    for (const deferred of pending.values()) deferred.reject(error);
    pending.clear();
    try {
      await engine?.dispose();
    } catch {
      // Report the original engine failure even if disposal also fails.
    }
    await new Promise((resolve) =>
      process.stdout.write(
        JSON.stringify({
          kind: 'error',
          code: typeof error?.code === 'string' ? error.code : 'MAR_AGENT_CODE_ENGINE_FAILED',
          message: String(error?.message ?? error).slice(0, 4096)
        }) + '\n',
        resolve
      )
    );
  }
}

// The initial frame awaits nested replies from this same stream. Do not serialize them behind it.
for await (const line of jsonLines(process.stdin)) void receive(line);
