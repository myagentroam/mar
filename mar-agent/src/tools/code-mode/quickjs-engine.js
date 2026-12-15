import { BoundedTextOutput } from './text-output.js';
import { sourcePreview } from '../input-diagnostics/source-preview.js';

// This trusted module runs only in the Host-managed worker, never in the model's JS context.
/** @returns {Promise<import('./quickjs-contract.js').QuickJSEngine>} */
export async function createQuickJSEngine({ coreModuleUrl, variantModuleUrl }) {
  const { newQuickJSWASMModuleFromVariant, Scope } = await import(coreModuleUrl);
  const variant = (await import(variantModuleUrl)).default;
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  let runtime;
  let context;
  let disposed = false;
  return {
    async execute(input) {
      if (disposed || runtime) throw diagnostic('MAR_AGENT_CODE_FAILED', 'Engine is not reusable.');
      runtime = quickjs.newRuntime();
      // QuickJS 0.32.0 caches the job's context-pointer view across WASM memory growth
      // (upstream #240). A detached view creates an unowned Context and breaks disposal.
      // Keep this dependency-specific correction inside the worker engine; preserve its
      // pointer allocation/free lifecycle and always read from the current heap.
      const newMutablePointerArray = runtime.memory.newMutablePointerArray.bind(runtime.memory);
      runtime.memory.newMutablePointerArray = (length) => {
        const pointer = newMutablePointerArray(length);
        Object.defineProperty(pointer.value, 'typedArray', {
          get: () => new Int32Array(runtime.module.HEAP8.buffer, pointer.value.ptr, length)
        });
        return pointer;
      };
      runtime.setMemoryLimit(input.limits.memoryBytes);
      runtime.setMaxStackSize(input.limits.stackBytes);
      let executionMs = 0;
      let executionStarted;
      const budgetExceeded = () =>
        executionMs + (executionStarted === undefined ? 0 : performance.now() - executionStarted) >=
        input.limits.timeoutMs;
      const executionTimeout = () =>
        diagnostic('MAR_AGENT_CODE_TIMEOUT', 'JavaScript execution exceeded its execution budget.');
      // Charge only synchronous guest work, including reentrant bridge calls, not async waiting.
      const runGuest = (run) => {
        input.signal.throwIfAborted();
        if (budgetExceeded()) throw executionTimeout();
        const outermost = executionStarted === undefined;
        if (outermost) executionStarted = performance.now();
        try {
          return run();
        } finally {
          if (outermost) {
            executionMs += performance.now() - executionStarted;
            executionStarted = undefined;
          }
        }
      };
      runtime.setInterruptHandler(() => input.signal.aborted || budgetExceeded());
      context = runtime.newContext();
      const vm = context;
      let wake;
      let bridgeFailure;
      const deferreds = new Set();
      const unconsumedToolCalls = new Set();
      const closingStreams = new Set();
      const sleepTimers = new Set();
      const state = new Map(input.state.map((entry) => [entry.key, entry]));
      // Enumeration and eviction share one LRU order. Only the final touch of each live key
      // crosses the worker boundary, even for a cell that reads in a tight loop.
      const recency = new Set(input.stateRecency ?? state.keys());
      const touches = new Set();
      const touch = (key) => {
        recency.delete(key);
        recency.add(key);
        touches.delete(key);
        touches.add(key);
      };
      const stateMutations = [];
      let outputBytes = 0;
      let textCalls = 0;
      const origins = [];
      const notify = () => {
        wake?.();
        wake = undefined;
      };
      // Another reply can wake the guest before a chained Promise.finally runs.
      // Publish settlement and retire the operation in the same host microtask.
      const settle = (deferred, deliver) => {
        if (disposed || input.signal.aborted) return;
        try {
          deliver();
        } catch (error) {
          bridgeFailure =
            error?.code === 'MAR_AGENT_CODE_TIMEOUT'
              ? error
              : diagnostic(
                  'MAR_AGENT_CODE_ENGINE_FAILED',
                  String(error?.message ?? error).slice(0, 4096)
                );
        } finally {
          deferreds.delete(deferred);
          closingStreams.delete(deferred);
          if (deferred.alive) deferred.dispose();
          notify();
        }
      };
      const fail = (handle, locateSource = false) => {
        let error;
        try {
          error = runGuest(() => vm.dump(handle));
        } finally {
          handle.dispose();
        }
        if (budgetExceeded()) throw executionTimeout();
        let message = String(error?.message ?? error).slice(0, 4096);
        const syntaxError = locateSource && error?.name === 'SyntaxError';
        if (syntaxError) {
          const reason =
            message === 'unexpected end of string' ? 'Unterminated string literal.' : message;
          const location = compilerSourceLocation(error, input.code);
          message = `${reason.slice(0, 256)}\n${location ? `Line ${location.line}${location.column === undefined ? '' : `, column ${location.column}`}. ` : ''}No tools were executed.`;
          // Generated literals may contain the entire private body on a single line.
          if (!input.hasHeredocs && location?.column !== undefined) {
            const source = input.code.split(/\r\n|[\r\n\u2028\u2029]/u)[location.line - 1];
            const preview = sourcePreview(source, location.column);
            const gutter = String(location.line);
            message += `\n\n${gutter} | ${preview.text}\n${' '.repeat(gutter.length)} | ${' '.repeat(preview.caret)}^`;
          }
        }
        if (
          error?.name === 'ReferenceError' &&
          ["'text' is not defined", "'console' is not defined"].includes(message)
        )
          message =
            `${message} Code Mode has no console or standalone text/image helpers; use observe.text(value) or observe.image(value).`.slice(
              0,
              4096
            );
        const code = syntaxError
          ? 'MAR_AGENT_CODE_SYNTAX_ERROR'
          : message.includes('out of memory')
            ? 'MAR_AGENT_CODE_MEMORY_LIMIT'
            : typeof error?.code === 'string'
              ? error.code
              : 'MAR_AGENT_CODE_FAILED';
        throw diagnostic(code, message);
      };
      const guestError = (code, message) => {
        const handle = vm.newError({ name: 'Error', message });
        const value = vm.newString(code);
        vm.setProp(handle, 'code', value);
        value.dispose();
        return handle;
      };
      const evalGuest = (...args) => runGuest(() => vm.evalCode(...args));
      const callGuest = (...args) => runGuest(() => vm.callFunction(...args));
      runtime.setModuleLoader(() => ({
        error: guestError('MAR_AGENT_CODE_IMPORT_DENIED', 'Module imports are unavailable.')
      }));
      const setup = evalGuest(`
        for (const name of ['console', 'process', 'require', 'module', 'Buffer', 'fetch',
          'WebSocket', 'WebAssembly', 'SharedArrayBuffer', 'Atomics', 'text', 'image'])
          delete globalThis[name];
        globalThis.__parseJson = JSON.parse;
        globalThis.__serialize = (value, toolInput = false) => {
          let root = true;
          return JSON.stringify(value, function (_key, item) {
            const first = root;
            root = false;
            if (toolInput && !first && !Array.isArray(this) && typeof item === 'undefined')
              return undefined;
            if (['bigint', 'function', 'symbol', 'undefined'].includes(typeof item))
              throw Object.assign(new TypeError('Only JSON values may cross the tool bridge.'),
                { code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
            return item;
          });
        };
        globalThis.__text = ${streamText.toString()};
        globalThis.__snapshot = (() => {
          const keys = Reflect.ownKeys, descriptor = Object.getOwnPropertyDescriptor;
          const create = Object.create, stringify = JSON.stringify;
          return (value, errorSnapshot) => {
            const seen = create(null); let depth = 0;
            function walk(item) {
              if (item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') return stringify(item);
              if (typeof item !== 'object') throw new Error('Not an original JSON object.');
              for (let i = 0; i < depth; i++) if (seen[i] === item) throw new Error('Cyclic object.');
              seen[depth++] = item;
              const names = keys(item); let text = '{';
              for (let i = 0; i < names.length; i++) {
                const name = names[i], field = descriptor(item, name);
                if (errorSnapshot && depth === 1 && name !== 'code' && name !== 'message' && name !== 'name') continue;
                if (typeof name !== 'string' || !field || !('value' in field)) throw new Error('Accessor object.');
                text += stringify(name) + ':' + Number(field.enumerable) + Number(field.writable) + Number(field.configurable) + walk(field.value) + ';';
              }
              depth--; return text + '}';
            }
            try { return walk(value); } catch { return ''; }
          };
        })();
      `);
      if (setup.error) fail(setup.error);
      setup.value.dispose();
      const parseJson = vm.getProp(vm.global, '__parseJson');
      // getString reads a NUL-terminated buffer. Quote state keys and function source in
      // QuickJS before crossing the bridge, using intrinsics captured before cell code runs.
      const quoteStateString = vm.unwrapResult(
        evalGuest(`((quote, source) => value => quote(typeof value === 'function' ? source(value) : value))(
          JSON.stringify, Function.prototype.call.bind(Function.prototype.toString))`)
      );
      // A freshly evaluated class has a non-writable prototype, unlike a function expression.
      const isClass = vm.unwrapResult(
        evalGuest(`((descriptor) =>
        fn => descriptor(fn, 'prototype')?.writable === false)(Object.getOwnPropertyDescriptor)`)
      );
      const serialize = vm.getProp(vm.global, '__serialize');
      const formatText = vm.getProp(vm.global, '__text');
      const snapshotFunction = vm.getProp(vm.global, '__snapshot');
      const snapshot = (handle, errorSnapshot = false) => {
        const value = callGuest(
          snapshotFunction,
          vm.undefined,
          handle,
          errorSnapshot ? vm.true : vm.false
        );
        if (value.error) {
          value.error.dispose();
          return '';
        }
        try {
          return vm.getString(value.value);
        } finally {
          value.value.dispose();
        }
      };
      const parse = (value) => {
        const handle = vm.newString(JSON.stringify(value));
        try {
          const parsed = callGuest(parseJson, vm.undefined, handle);
          if (parsed.error) fail(parsed.error);
          return parsed.value;
        } finally {
          handle.dispose();
        }
      };
      const decodeJson = (result) => {
        if (result.error) return { error: result.error };
        try {
          return { value: JSON.parse(vm.getString(result.value)) };
        } finally {
          result.value.dispose();
        }
      };
      const jsonValue = (handle, toolInput = false) =>
        decodeJson(callGuest(serialize, vm.undefined, handle, toolInput ? vm.true : vm.false));
      const stateString = (handle) => decodeJson(callGuest(quoteStateString, vm.undefined, handle));
      const method = (object, name, callback) => {
        const handle = vm.newFunction(name, callback);
        vm.setProp(object, name, handle);
        handle.dispose();
      };
      const key = (handle) => {
        if (!handle || vm.typeof(handle) !== 'string')
          return {
            error: guestError('MAR_AGENT_TOOL_INPUT_INVALID', 'State key must be a string.')
          };
        const parsed = stateString(handle);
        if (parsed.error) return parsed;
        const { value } = parsed;
        if (!value || Buffer.byteLength(value) > input.limits.stateKeyBytes)
          return {
            error: guestError('MAR_AGENT_TOOL_INPUT_INVALID', 'State key is invalid or too large.')
          };
        return { value };
      };
      const mutationLimit = () =>
        guestError(
          'MAR_AGENT_TOOL_OUTPUT_LIMIT',
          `Code Mode allows ${input.limits.stateMutations} mutations per cell. Split the writes across cells.`
        );
      // Match the persisted JSON array exactly. Count the initial snapshot only on the first
      // write, then charge just the changed entry and its separating comma.
      const encodedBytes = (value) => Buffer.byteLength(JSON.stringify(value));
      let stateBytes;

      // Buffer bounded Host frames outside the VM and materialize only the requested item.
      // Final results/errors still use the original Promise and provenance checks.
      const createStream = (operation, deferred) => {
        const queue = [];
        let waiting;
        let ended = false;
        const deliver = (item) => {
          const next = waiting;
          waiting = undefined;
          settle(next, () => {
            if (!item) return next.resolve(vm.undefined);
            const handle = parse(item);
            try {
              next.resolve(handle);
            } finally {
              handle.dispose();
            }
          });
        };
        const stream = {
          get ended() {
            return ended;
          },
          push(data) {
            if (ended) return;
            const item = { type: 'data', data };
            if (waiting) deliver(item);
            else queue.push(item);
          },
          end() {
            ended = true;
            if (waiting) deliver();
          }
        };
        method(operation, 'pull', () => {
          if (queue.length) return parse(queue.shift());
          if (ended) return vm.undefined;
          waiting = vm.newPromise();
          deferreds.add(waiting);
          return waiting.handle;
        });
        method(operation, 'close', () => {
          queue.length = 0;
          if (!ended) {
            // AsyncIteratorClose awaits detachment, not the producer. Join it at cell
            // completion so the next statement can still unblock the physical call.
            closingStreams.add(deferred);
            stream.close?.();
          }
          stream.end();
          return vm.undefined;
        });
        return stream;
      };
      const tools = vm.newObject();
      const parameterlessTools = new Set(input.parameterlessTools);
      let toolCallSequence = 0;
      for (const name of input.tools) {
        method(tools, name, (streaming, args = vm.undefined) => {
          const parsed =
            vm.typeof(args) === 'undefined' && parameterlessTools.has(name)
              ? { value: {} }
              : jsonValue(args, true);
          if (parsed.error) return parsed;
          const operation = vm.newObject();
          const operationId = ++toolCallSequence;
          unconsumedToolCalls.add(operationId);
          const deferred = vm.newPromise();
          const stream = vm.eq(streaming, vm.true) ? createStream(operation, deferred) : undefined;
          deferreds.add(deferred);
          void Promise.resolve()
            .then(() =>
              input.onToolCall(
                { name, arguments: parsed.value, callId: String(operationId) },
                // return() may have detached the iterator before this microtask ran.
                stream?.ended ? undefined : stream
              )
            )
            .then(
              (output) => {
                stream?.end();
                settle(deferred, () =>
                  runGuest(() => {
                    const handle = parse(output);
                    try {
                      const fingerprint = snapshot(handle);
                      origins.push({
                        handle: handle.dup(),
                        snapshot: fingerprint,
                        errorSnapshot: false,
                        operationId: String(operationId)
                      });
                      deferred.resolve(handle);
                    } finally {
                      handle.dispose();
                    }
                  })
                );
              },
              (error) => {
                stream?.end();
                settle(deferred, () =>
                  runGuest(() => {
                    const handle = vm.newError({
                      name: 'Error',
                      message: String(error?.message ?? error).slice(0, 4096)
                    });
                    try {
                      const code = vm.newString(
                        String(error?.code ?? 'MAR_AGENT_HOST_OPERATION_FAILED')
                      );
                      try {
                        vm.setProp(handle, 'code', code);
                      } finally {
                        code.dispose();
                      }
                      const fingerprint = snapshot(handle, true);
                      origins.push({
                        handle: handle.dup(),
                        snapshot: fingerprint,
                        errorSnapshot: true,
                        operationId: String(operationId)
                      });
                      deferred.reject(handle);
                    } finally {
                      handle.dispose();
                    }
                  })
                );
              }
            );
          const id = vm.newNumber(operationId);
          vm.setProp(operation, 'id', id);
          vm.setProp(operation, 'promise', deferred.handle);
          id.dispose();
          return operation;
        });
      }
      vm.setProp(vm.global, 'tools', tools);
      tools.dispose();
      const consumeToolCall = vm.newFunction('__consumeToolCall', (idHandle) => {
        if (idHandle && vm.typeof(idHandle) === 'number')
          unconsumedToolCalls.delete(vm.getNumber(idHandle));
        return vm.undefined;
      });
      vm.setProp(vm.global, '__consumeToolCall', consumeToolCall);
      consumeToolCall.dispose();

      const observeValue = (handle, kind) => {
        for (const origin of origins) {
          if (
            handle &&
            vm.eq(handle, origin.handle) &&
            origin.snapshot &&
            snapshot(handle, origin.errorSnapshot) === origin.snapshot
          ) {
            input.onObserve({ type: 'tool_result', operationId: origin.operationId });
            return vm.undefined;
          }
        }
        if (kind === 'result')
          return {
            error: guestError(
              'MAR_AGENT_TOOL_INPUT_INVALID',
              `observe.result requires an unmodified original tool result or error; received ${handle ? vm.typeof(handle) : 'undefined'}. Pass the awaited tools.NAME(...) result; use observe.text(value) for derived values.`
            )
          };
        // A standalone image is a value, never an original tool-result observation.
        if (kind === 'image') {
          const parsed = jsonValue(handle);
          if (parsed.error) return parsed;
          input.onObserve({ type: 'image', value: parsed.value });
          return vm.undefined;
        }
        const separatorBytes = textCalls ? 1 : 0;
        const capture = new BoundedTextOutput(
          Math.max(0, input.limits.outputBytes - outputBytes - separatorBytes),
          ''
        );
        const display = new BoundedTextOutput(10_000, '', 'tail');
        const emit = vm.newFunction('textChunk', (chunk) => {
          if (!chunk || vm.typeof(chunk) !== 'string')
            return {
              error: guestError(
                'MAR_AGENT_TOOL_INPUT_INVALID',
                'Text output chunks must be strings.'
              )
            };
          const length = vm.getProp(chunk, 'length');
          const oversized = vm.getNumber(length) > 4096 * 6;
          length.dispose();
          if (oversized)
            return {
              error: guestError(
                'MAR_AGENT_TOOL_OUTPUT_LIMIT',
                'Text serialization chunk limit exceeded.'
              )
            };
          const text = vm.getString(chunk);
          capture.append(text);
          display.append(text);
          return vm.undefined;
        });
        const result = callGuest(formatText, vm.undefined, handle ?? vm.undefined, emit);
        emit.dispose();
        if (result.error) return { error: result.error };
        try {
          const captured = capture.snapshot();
          outputBytes += captured.retainedBytes + separatorBytes;
          textCalls++;
          input.onObserve({
            type: 'value',
            format: handle && vm.typeof(handle) === 'object' ? 'json' : 'text',
            value: captured.text,
            displayValue: display.snapshot().text,
            originalBytes: captured.originalBytes
          });
        } finally {
          result.value.dispose();
        }
        return vm.undefined;
      };
      const observe = vm.newObject();
      for (const kind of ['result', 'text', 'image'])
        method(observe, kind, (handle) => observeValue(handle, kind));
      vm.setProp(vm.global, 'observe', observe);
      observe.dispose();

      // Handles belong to this cell only. Each state write replaces the cached identity.
      const functions = new Map();
      const forgetFunction = (key) => {
        functions.get(key)?.dispose();
        functions.delete(key);
      };
      // Check persisted expressions in a realm without cell bindings. QuickJS, not a source
      // parser in the bridge, determines whether they round-trip as standalone functions.
      const matchesFunctionSource = (expression, source) =>
        runGuest(() =>
          Scope.withScope((scope) => {
            const probe = scope.manage(runtime.newContext());
            const result = scope.manage(
              probe.evalCode(expression, 'state-function.js', { type: 'global' })
            );
            if (result.error || probe.typeof(result.value) !== 'function') return false;
            const cls = scope.manage(probe.callFunction(isClass, probe.undefined, result.value));
            if (cls.error || probe.eq(cls.value, probe.true)) return false;
            const actual = scope.manage(
              probe.callFunction(quoteStateString, probe.undefined, result.value)
            );
            return !actual.error && JSON.parse(probe.getString(actual.value)) === source;
          })
        );
      const restoreFunction = (entry, original) => {
        const expression = `(${entry.value}\n)`;
        // Source from the intrinsic needs no round trip unless it might be a class.
        let needsProbe = !original;
        if (original) {
          const check = callGuest(isClass, vm.undefined, original);
          if (check.error) return { error: check.error };
          needsProbe = vm.eq(check.value, vm.true);
          check.dispose();
        }
        if (!needsProbe || matchesFunctionSource(expression, entry.value)) {
          const result = evalGuest(expression, 'state-function.js', { type: 'global' });
          if (!result.error && vm.typeof(result.value) === 'function') return result.value;
          result.dispose();
        }
        return {
          error: guestError(
            'MAR_AGENT_TOOL_INPUT_INVALID',
            'State requires a standalone JavaScript function.'
          )
        };
      };
      const removeEntry = (key) => {
        forgetFunction(key);
        state.delete(key);
        recency.delete(key);
        touches.delete(key);
      };
      const stateObject = vm.newObject();
      method(stateObject, 'keys', () => parse([...recency]));
      method(stateObject, 'get', (keyHandle) => {
        const parsed = key(keyHandle);
        if (parsed.error) return parsed;
        const entry = state.get(parsed.value);
        if (!entry) return vm.undefined;
        if (entry.kind !== 'function') {
          const value = parse(entry.value);
          touch(entry.key);
          return value;
        }
        let fn = functions.get(entry.key);
        if (!fn) {
          fn = restoreFunction(entry);
          if (fn.error) return fn;
          functions.set(entry.key, fn);
        }
        touch(entry.key);
        return fn.dup();
      });
      method(stateObject, 'has', (keyHandle) => {
        const parsed = key(keyHandle);
        if (parsed.error) return parsed;
        return state.has(parsed.value) ? vm.true : vm.false;
      });
      method(stateObject, 'set', (keyHandle, valueHandle = vm.undefined) => {
        const parsedKey = key(keyHandle);
        if (parsedKey.error) return parsedKey;
        let entry;
        if (vm.typeof(valueHandle) === 'function') {
          const source = stateString(valueHandle);
          if (source.error) return source;
          entry = { key: parsedKey.value, kind: 'function', value: source.value };
        } else {
          const parsedValue = jsonValue(valueHandle);
          if (parsedValue.error) return parsedValue;
          entry = { key: parsedKey.value, value: parsedValue.value };
        }
        if (encodedBytes(entry.value) > input.limits.stateValueBytes)
          return { error: guestError('MAR_AGENT_TOOL_INPUT_INVALID', 'State value is too large.') };
        if (stateMutations.length >= input.limits.stateMutations) return { error: mutationLimit() };
        const previous = state.get(entry.key);
        // Plan the eviction first: a rejected value must not displace anything.
        const victim =
          !previous && state.size === input.limits.stateEntries
            ? state.get(recency.values().next().value)
            : undefined;
        stateBytes ??= encodedBytes([...state.values()]);
        let nextBytes = stateBytes + encodedBytes(entry);
        if (previous) nextBytes -= encodedBytes(previous);
        else if (victim) nextBytes -= encodedBytes(victim);
        else if (state.size) nextBytes++;
        if (nextBytes > input.limits.stateTotalBytes)
          return {
            error: guestError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Code Mode state is too large.')
          };
        const restored =
          entry.kind === 'function' ? restoreFunction(entry, valueHandle) : undefined;
        if (restored?.error) return restored;
        if (victim) removeEntry(victim.key);
        state.set(entry.key, entry);
        touch(entry.key);
        stateBytes = nextBytes;
        forgetFunction(entry.key);
        if (restored) functions.set(entry.key, restored);
        stateMutations.push({
          operation: 'set',
          ...entry,
          ...(victim ? { evictedKey: victim.key } : {})
        });
        return vm.undefined;
      });
      method(stateObject, 'delete', (keyHandle) => {
        const parsed = key(keyHandle);
        if (parsed.error) return parsed;
        const previous = state.get(parsed.value);
        if (!previous) return vm.false;
        if (stateMutations.length >= input.limits.stateMutations) return { error: mutationLimit() };
        if (stateBytes !== undefined)
          stateBytes -= encodedBytes(previous) + (state.size > 1 ? 1 : 0);
        removeEntry(parsed.value);
        stateMutations.push({ operation: 'delete', key: parsed.value });
        return vm.true;
      });
      vm.setProp(vm.global, 'state', stateObject);
      stateObject.dispose();

      const cell = vm.newObject();
      method(cell, 'yield_control', () => {
        input.onYield();
        return vm.undefined;
      });
      method(cell, 'sleep', (durationHandle) => {
        if (!durationHandle || vm.typeof(durationHandle) !== 'number')
          return {
            error: guestError('MAR_AGENT_TOOL_INPUT_INVALID', 'Sleep duration must be an integer.')
          };
        const duration = vm.getNumber(durationHandle);
        if (!Number.isSafeInteger(duration) || duration < 0 || duration > input.limits.sleepMs)
          return {
            error: guestError('MAR_AGENT_TOOL_INPUT_INVALID', 'Sleep duration is out of range.')
          };
        const deferred = vm.newPromise();
        deferreds.add(deferred);
        const timer = setTimeout(() => {
          sleepTimers.delete(timer);
          settle(deferred, () => deferred.resolve(vm.undefined));
        }, duration);
        sleepTimers.add(timer);
        return deferred.handle;
      });
      vm.setProp(vm.global, 'cell', cell);
      cell.dispose();

      const lock = evalGuest(`(() => {
        const rawTools = globalThis.tools;
        const consumeToolCall = globalThis.__consumeToolCall;
        const wrappedTools = Object.fromEntries(Object.keys(rawTools).map(name => {
          const invoke = (...args) => {
            const operation = rawTools[name](false, ...args);
            const consume = () => consumeToolCall(operation.id);
            return Object.freeze({
              then(onFulfilled, onRejected) {
                consume();
                return operation.promise.then(onFulfilled, onRejected);
              },
              catch(onRejected) {
                consume();
                return operation.promise.catch(onRejected);
              },
              finally(onFinally) {
                consume();
                return operation.promise.finally(onFinally);
              }
            });
          };
          invoke.stream = (...args) => {
            let operation, closed = false, tail;
            // Serialize simultaneous pulls and answer every post-terminal next() with done.
            const close = () => {
              if (closed) return;
              closed = true;
              if (!operation) return;
              operation.close();
              consumeToolCall(operation.id);
            };
            const step = async () => {
              if (closed) return {done: true};
              operation ??= rawTools[name](true, ...args);
              const item = await operation.pull();
              if (closed) return {done: true};
              if (item) return {done: false, value: item};
              close();
              return {done: false, value: {type: 'result', result: await operation.promise}};
            };
            return {
              [Symbol.asyncIterator]() { return this; },
              next() {
                const next = tail ? tail.then(step) : step();
                tail = next.then(() => {}, close);
                return next;
              },
              async return() {
                // Only detach here. The cell, not the loop, owns the physical call.
                close();
                return {done: true};
              }
            };
          };
          return [name, Object.freeze(invoke)];
        }));
        const unavailable = () => { throw Object.assign(new Error('The requested nested tool is unavailable.'),
          { code: 'MAR_AGENT_TOOL_NOT_AVAILABLE' }); };
        unavailable.stream = unavailable;
        Object.freeze(unavailable);
        // Only directory entries are enumerable. Known deferred names resolve
        // through the same immutable wrappers without changing the directory.
        const listed = ${JSON.stringify(input.listedTools ?? input.tools)};
        const directory = Object.fromEntries(listed
          .filter(name => Object.hasOwn(wrappedTools, name))
          .map(name => [name, wrappedTools[name]]));
        globalThis.tools = new Proxy(directory, { get(_target, name) {
          if (name === 'then') return undefined;
          if (!Object.prototype.hasOwnProperty.call(wrappedTools, name))
            return unavailable;
          return wrappedTools[name];
        }});
        for (const name of ['tools', 'observe', 'state', 'cell']) {
          const value = globalThis[name];
          Object.freeze(value);
          Object.defineProperty(globalThis, name, {
            value, writable: false, configurable: false, enumerable: true
          });
        }
        delete globalThis.__parseJson;
        delete globalThis.__serialize;
        delete globalThis.__text;
        delete globalThis.__snapshot;
        delete globalThis.__consumeToolCall;
      })()`);
      if (lock.error) fail(lock.error);
      lock.value.dispose();

      input.signal.addEventListener('abort', notify, { once: true });
      let main;
      try {
        const evaluated = evalGuest(`(async () => {\n${input.code}\n})()`, 'code-mode.js');
        if (evaluated.error) fail(evaluated.error, true);
        main = evaluated.value;
        for (;;) {
          input.signal.throwIfAborted();
          if (bridgeFailure) throw bridgeFailure;
          const jobs = runGuest(() => runtime.executePendingJobs(100));
          if (jobs.error) fail(jobs.error);
          jobs.dispose();
          if (budgetExceeded()) throw executionTimeout();
          const promiseState = runGuest(() => vm.getPromiseState(main));
          if (promiseState.type === 'rejected') fail(promiseState.error);
          if (promiseState.type === 'fulfilled') {
            promiseState.value.dispose();
            if (
              closingStreams.size &&
              closingStreams.size === deferreds.size &&
              !unconsumedToolCalls.size
            ) {
              await new Promise((resolve) => {
                wake = resolve;
              });
              continue;
            }
            if (deferreds.size)
              throw diagnostic(
                'MAR_AGENT_CODE_INCOMPLETE',
                'Unawaited asynchronous operations remain; completed tool operations are not rolled back.'
              );
            if (unconsumedToolCalls.size)
              throw diagnostic(
                'MAR_AGENT_CODE_INCOMPLETE',
                'Tool calls must be awaited; completed tool operations are not rolled back.'
              );
            return { stateMutations, stateTouches: [...touches] };
          }
          if (runtime.hasPendingJob()) continue;
          if (!deferreds.size)
            throw diagnostic(
              'MAR_AGENT_CODE_INCOMPLETE',
              'JavaScript returned an unresolved promise without active operations.'
            );
          await new Promise((resolve) => {
            wake = resolve;
          });
        }
      } finally {
        input.signal.removeEventListener('abort', notify);
        disposed = true;
        for (const timer of sleepTimers) clearTimeout(timer);
        main?.dispose();
        for (const deferred of deferreds) if (deferred.alive) deferred.dispose();
        parseJson.dispose();
        for (const fn of functions.values()) fn.dispose();
        isClass.dispose();
        quoteStateString.dispose();
        serialize.dispose();
        formatText.dispose();
        snapshotFunction.dispose();
        for (const origin of origins) origin.handle.dispose();
      }
    },
    async dispose() {
      disposed = true;
      if (context?.alive) context.dispose();
      if (runtime?.alive) runtime.dispose();
    }
  };
}

// Compiled inside the guest: stream bounded chunks, never build a complete serialized object.
function streamText(value, emit) {
  'use strict';
  const chunks = (text, quoted = false) => {
    if (quoted) emit('"');
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + 4096);
      if (
        end < text.length &&
        text.charCodeAt(end - 1) >= 0xd800 &&
        text.charCodeAt(end - 1) <= 0xdbff &&
        text.charCodeAt(end) >= 0xdc00 &&
        text.charCodeAt(end) <= 0xdfff
      )
        end--;
      const part = text.slice(start, end);
      emit(quoted ? JSON.stringify(part).slice(1, -1) : part);
      start = end;
    }
    if (quoted) emit('"');
  };
  if (
    value === null ||
    ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value)
  ) {
    chunks(String(value));
    return;
  }
  const ancestors = new Set();
  const toJSONValue = (item, key) =>
    item && typeof item === 'object' && typeof item.toJSON === 'function' ? item.toJSON(key) : item;
  const write = (item, path) => {
    if (['bigint', 'function', 'symbol', 'undefined'].includes(typeof item))
      throw Object.assign(
        new TypeError(
          `Only JSON values may be emitted; ${path} has type ${typeof item}. Omit optional fields or use null explicitly.`
        ),
        {
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        }
      );
    if (item instanceof Number || item instanceof String || item instanceof Boolean)
      item = item.valueOf();
    if (item instanceof BigInt) throw new TypeError('BigInt objects cannot be emitted.');
    if (item === null) {
      emit('null');
      return;
    }
    if (typeof item === 'string') {
      chunks(item, true);
      return;
    }
    if (typeof item === 'number' || typeof item === 'boolean') {
      emit(JSON.stringify(item));
      return;
    }
    if (ancestors.has(item)) throw new TypeError('Cyclic values cannot be emitted.');
    ancestors.add(item);
    if (Array.isArray(item)) {
      emit('[');
      const length = item.length;
      for (let index = 0; index < length; index++) {
        if (index) emit(',');
        write(toJSONValue(item[index], String(index)) ?? null, `${path}[${index}]`.slice(0, 256));
      }
      emit(']');
    } else {
      emit('{');
      let first = true;
      const names = Object.keys(item);
      // Special-case view_image and native MCP image objects: text omits Base64; observe.image keeps pixels.
      const imagePayload =
        names.includes('mimeType') &&
        typeof item.mimeType === 'string' &&
        item.mimeType.startsWith('image/');
      for (const name of names) {
        const field = toJSONValue(item[name], name);
        if (field === undefined) continue;
        if (!first) emit(',');
        first = false;
        chunks(name, true);
        emit(':');
        write(
          imagePayload &&
            (name === 'dataBase64' || (name === 'data' && item.type === 'image')) &&
            typeof field === 'string'
            ? '[image payload omitted; use observe.image]'
            : field,
          `${path}[${JSON.stringify(name.slice(0, 64))}]`.slice(0, 256)
        );
      }
      emit('}');
    }
    ancestors.delete(item);
  };
  write(toJSONValue(value, ''), '$');
}

function compilerSourceLocation(error, source) {
  if (
    error?.name !== 'SyntaxError' ||
    error.fileName !== 'code-mode.js' ||
    !Number.isSafeInteger(error.lineNumber) ||
    error.lineNumber <= 1
  )
    return undefined;
  // QuickJS counts LF lines and Unicode code-point columns; the wrapper adds one LF line.
  const lines = source.split('\n');
  const line = error.lineNumber - 1;
  if (line > lines.length) return originalSourceLocation(source);
  const column = Number(
    typeof error.stack === 'string'
      ? error.stack.match(/^\s*at code-mode\.js:\d+:(\d+)(?:\n|$)/u)?.[1]
      : undefined
  );
  if (
    !Number.isSafeInteger(column) ||
    column < 1 ||
    column > Array.from(lines[line - 1]).length + 1
  ) {
    // Without a valid column, intra-LF-line separators make the original source line ambiguous.
    if (/[\r\u2028\u2029]/u.test(lines[line - 1].replace(/\r$/u, ''))) return undefined;
    const preceding = line > 1 ? lines.slice(0, line - 1).join('\n') + '\n' : '';
    return { line: preceding.split(/\r\n|[\r\n\u2028\u2029]/u).length };
  }
  const prefix = [
    ...lines.slice(0, line - 1),
    Array.from(lines[line - 1])
      .slice(0, column - 1)
      .join('')
  ].join('\n');
  return originalSourceLocation(prefix);
}

function originalSourceLocation(prefix) {
  const segments = prefix.split(/\r\n|[\r\n\u2028\u2029]/u);
  const line = segments.length;
  const column = Array.from(segments.at(-1)).length + 1;
  return { line, column };
}

function diagnostic(code, message) {
  return Object.assign(new Error(message), { code });
}
