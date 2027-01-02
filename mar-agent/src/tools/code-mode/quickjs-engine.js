import { createSessionState, bindCellState } from './session-state.js';
import { BoundedTextOutput } from './text-output.js';
import { sourcePreview } from '../input-diagnostics/source-preview.js';

// JS_EVAL_FLAG_CELL is local to a compilation. Setup, eval and Function remain ES.
const CELL_FLAGS = 1 << 8;
// Only the submitted wrapper owns REPL slots, never setup or restored source.
const REPL_FLAGS = CELL_FLAGS | (1 << 10);
const COMPILER_ERROR = 'MAR_AGENT_CODE_SYNTAX_ERROR';

// This trusted module runs only in the Host-managed worker, never in the model's JS context.
/** @returns {Promise<import('./quickjs-contract.js').QuickJSEngine>} */
export async function createQuickJSEngine(options) {
  return (await loadQuickJS(options)).create();
}

// A worker leases a runtime to one Session. The private state realm outlives
// individual cells; no per-cell context, job or callback may survive disposal.
export async function loadQuickJS({ coreModuleUrl, variantModuleUrl }) {
  const { newQuickJSWASMModuleFromVariant, Scope } = await import(coreModuleUrl);
  const variant = (await import(variantModuleUrl)).default;
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  return {
    create: () => createCell(quickjs, Scope, {}),
    session: () => {
      const shared = {};
      return {
        create: () => createCell(quickjs, Scope, shared, true),
        dispose: () => disposeSession(shared)
      };
    },
    heapBytes: () => quickjs.module.HEAPU8.byteLength
  };
}

function disposeSession(shared) {
  shared.take?.dispose();
  shared.store?.dispose();
  shared.owner?.dispose();
  if (shared.runtime?.alive) shared.runtime.dispose();
}

// QuickJS 0.32.0 caches out-pointer views across WASM growth (upstream #240).
// Jobs use runtime memory, but promise capabilities use the cell's own memory.
// Keep the original allocation and disposal; refresh only the view on access.
function refreshPointerViews(memory, module) {
  const allocate = memory.newMutablePointerArray.bind(memory);
  memory.newMutablePointerArray = (length) => {
    const pointer = allocate(length);
    Object.defineProperty(pointer.value, 'typedArray', {
      get: () => new Int32Array(module.HEAP8.buffer, pointer.value.ptr, length)
    });
    return pointer;
  };
}

function createCell(quickjs, Scope, shared, retained = false) {
  let runtime;
  let context;
  let disposed = false;
  return {
    async execute(input) {
      if (disposed || runtime) throw diagnostic('MAR_AGENT_CODE_FAILED', 'Engine is not reusable.');
      runtime = shared.runtime ??= quickjs.newRuntime();
      if (!shared.owner) {
        refreshPointerViews(runtime.memory, runtime.module);
        runtime.setMemoryLimit(input.limits.memoryBytes);
        runtime.setMaxStackSize(input.limits.stackBytes);
        shared.owner = runtime.newContext();
        const owner = shared.owner;
        const initial = JSON.stringify([input.state, input.stateRecency, input.limits]);
        shared.store = owner.unwrapResult(
          owner.evalCode(
            `(${createSessionState.toString()})(...JSON.parse(${JSON.stringify(initial)}))`
          )
        );
        shared.take = owner.getProp(shared.store, 'take');
        runtime.setInterruptHandler(() => shared.interrupt?.() ?? false);
      }
      let checkpointOnly = false;
      let recovering = false;
      let executionMs = 0;
      let executionStarted;
      const budgetExceeded = () =>
        executionMs + (executionStarted === undefined ? 0 : performance.now() - executionStarted) >=
        input.limits.timeoutMs;
      const executionTimeout = () =>
        diagnostic('MAR_AGENT_CODE_TIMEOUT', 'JavaScript execution exceeded its execution budget.');
      // Charge only synchronous guest work, including reentrant bridge calls, not async waiting.
      const runGuest = (run) => {
        // Only failure cleanup has its own bounded interrupt handler.
        if (recovering) return run();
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
      let interrupted = false;
      const interrupt = () => {
        if (!input.signal.aborted && !input.interrupted?.() && !budgetExceeded()) return false;
        interrupted = true;
        return true;
      };
      const select = () => {
        shared.error = guestError;
        shared.interrupt = interrupt;
        runtime.module._MAR_CellJobs(context.ctx.value, 0);
      };
      context = runtime.newContext();
      refreshPointerViews(context.memory, runtime.module);
      const vm = context;
      let wake;
      let bridgeFailure;
      const deferreds = new Set();
      const unconsumedToolCalls = new Set();
      const closingStreams = new Set();
      const sleepTimers = new Set();
      let outputBytes = 0;
      let textCalls = 0;
      const notify = () => {
        wake?.();
        wake = undefined;
      };
      // Another reply can wake the guest before a chained Promise.finally runs.
      // Publish settlement and retire the operation in the same host microtask.
      const settle = (deferred, deliver) => {
        if (disposed || input.signal.aborted) return;
        try {
          select();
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
            message === 'unexpected end of string'
              ? 'Unterminated string or template literal.'
              : message === 'invalid redefinition of lexical identifier'
                ? 'Duplicate lexical declaration. Rename the binding or use a separate block scope.'
                : message;
          const location = compilerSourceLocation(error, input.code);
          message = `${reason.slice(0, 256)}\n${location ? `Line ${location.line}${location.column === undefined ? '' : `, column ${location.column}`}. ` : ''}No tools were executed.`;
          // Raw blocks may contain private data. Suppress their source snippets.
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
            `${message} Code Mode has no console or standalone text/image helpers; use observe.text(value) or observe.result(result).`.slice(
              0,
              4096
            );
        // Only compiler failures can certify that the cell never ran.
        const code = syntaxError
          ? COMPILER_ERROR
          : message.includes('out of memory')
            ? 'MAR_AGENT_CODE_MEMORY_LIMIT'
            : typeof error?.code === 'string' && error.code !== COMPILER_ERROR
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
      select();
      runtime.setModuleLoader(() => ({
        error: shared.error('MAR_AGENT_CODE_IMPORT_DENIED', 'Module imports are unavailable.')
      }));
      const setup = evalGuest(`
        for (const name of ['console', 'process', 'require', 'module', 'Buffer', 'fetch',
          'WebSocket', 'WebAssembly', 'SharedArrayBuffer', 'Atomics', 'text', 'image'])
          delete globalThis[name];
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
        // The Host owns the original payload. Only these private bound functions
        // can associate a guest object with its call, without retaining the object.
        (() => {
          const origins = new WeakMap();
          return [origins.set.bind(origins), origins.get.bind(origins)];
        })();
      `);
      if (setup.error) fail(setup.error);
      const rememberOrigin = vm.getProp(setup.value, 0);
      const lookupOrigin = vm.getProp(setup.value, 1);
      setup.value.dispose();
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
      const remember = (handle, operationId) => {
        const id = vm.newNumber(operationId);
        try {
          const result = callGuest(rememberOrigin, vm.undefined, handle, id);
          if (result.error) fail(result.error);
          result.value.dispose();
        } finally {
          id.dispose();
        }
      };
      // The pinned FFI returns an owned QTS handle; resolve exceptions before
      // publishing it. The UTF-8 buffer never becomes a guest string.
      const ownedValue = (result) => {
        const { ctx, ffi } = vm.memory;
        if (!result) throw new Error('Cannot allocate QuickJS handle.');
        const error = ffi.QTS_ResolveException(ctx.value, result);
        if (error) {
          ffi.QTS_FreeValuePointer(ctx.value, result);
          fail(vm.memory.heapValueHandle(error));
        }
        return vm.memory.heapValueHandle(result);
      };
      const parse = (value) =>
        runGuest(() => {
          const { module, ctx } = vm.memory;
          const bytes = Buffer.from(JSON.stringify(value) + '\0');
          const ptr = module._malloc(bytes.length);
          if (!ptr) throw new Error('Cannot allocate JSON buffer.');
          try {
            module.HEAPU8.set(bytes, ptr);
            return ownedValue(module._MAR_ParseJSON(ctx.value, ptr, bytes.length - 1));
          } finally {
            module._free(ptr);
          }
        });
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
      const parameterlessTools = new Set(input.parameterlessTools);
      let toolCallSequence = 0;
      // One bridge for the entire immutable catalog. Only a numeric slot crosses
      // the ABI, never an untrusted property name or a schema.
      method(vm.global, '__dispatch', (slot, streaming, args = vm.undefined) => {
        if (checkpointOnly) return vm.undefined;
        const name = input.tools[vm.getNumber(slot)];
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
                    remember(handle, operationId);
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
                    if (error?.data !== undefined) {
                      const data = parse(error.data);
                      try {
                        vm.setProp(handle, 'data', data);
                      } finally {
                        data.dispose();
                      }
                    }
                    remember(handle, operationId);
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

      const consumeToolCall = vm.newFunction('__consumeToolCall', (idHandle) => {
        if (idHandle && vm.typeof(idHandle) === 'number')
          unconsumedToolCalls.delete(vm.getNumber(idHandle));
        return vm.undefined;
      });
      vm.setProp(vm.global, '__consumeToolCall', consumeToolCall);
      consumeToolCall.dispose();

      const observeValue = (handle, kind) => {
        if (checkpointOnly) return vm.undefined;
        if (handle && vm.typeof(handle) === 'object') {
          const origin = callGuest(lookupOrigin, vm.undefined, handle);
          if (origin.error) fail(origin.error);
          try {
            if (vm.typeof(origin.value) === 'number') {
              input.onObserve({
                type: 'tool_result',
                operationId: String(vm.getNumber(origin.value))
              });
              return vm.undefined;
            }
          } finally {
            origin.value.dispose();
          }
        }
        if (kind === 'result')
          return {
            error: guestError(
              'MAR_AGENT_TOOL_INPUT_INVALID',
              `observe.result requires an original tool result or error; received ${handle ? vm.typeof(handle) : 'undefined'}. Pass the awaited tools.NAME(...) result; use observe.text(value) for derived values.`
            )
          };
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
      for (const kind of ['result', 'text'])
        method(observe, kind, (handle) => observeValue(handle, kind));
      vm.setProp(vm.global, 'observe', observe);
      observe.dispose();

      // Check persisted expressions in a realm without cell bindings. QuickJS, not a source
      // parser in the bridge, determines whether they round-trip as standalone functions.
      const matchesFunctionSource = (expression, source) =>
        runGuest(() =>
          Scope.withScope((scope) => {
            const probe = scope.manage(runtime.newContext());
            const result = scope.manage(
              probe.evalCode(expression, 'state-function.js', CELL_FLAGS)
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
          const result = evalGuest(expression, 'state-function.js', CELL_FLAGS);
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
      // Only function compilation needs the cell flag and the isolated source
      // probe. Property operations and nested edits stay entirely inside QuickJS.
      const compile = vm.newFunction('restoreStateFunction', (handle) => {
        const parsed = stateString(handle);
        if (parsed.error) return parsed;
        if (
          typeof parsed.value !== 'string' ||
          Buffer.byteLength(JSON.stringify(parsed.value)) > input.limits.stateValueBytes
        )
          return { error: guestError('MAR_AGENT_TOOL_INPUT_INVALID', 'State value is too large.') };
        return restoreFunction(parsed, vm.typeof(handle) === 'function' ? handle : undefined);
      });
      const bind = vm.unwrapResult(evalGuest(`(${bindCellState.toString()})`));
      const assignments = vm.newObject(vm.null);
      const sync = Scope.withScope((scope) => {
        const isProxy = scope.manage(ownedValue(runtime.module._MAR_ProxyCheck(vm.ctx.value)));
        return vm.unwrapResult(
          callGuest(bind, vm.undefined, shared.store, compile, assignments, isProxy)
        );
      });
      bind.dispose();
      compile.dispose();
      let active = true;
      const syncState = (flush, terminal) => {
        // Retry an interrupted flush, not a rejected encoding: a second walk
        // could run proxy traps again and commit a previously invalid value.
        interrupted = false;
        // Do not publish a suspended frame. A terminal snapshot also covers
        // initialized locals on a throw, but never uninitialized declarations.
        const result = Scope.withScope((scope) => {
          const bindings = terminal
            ? scope.manage(
                runGuest(() =>
                  ownedValue(runtime.module._MAR_CellBindings(vm.ctx.value, assignments.value))
                )
              )
            : vm.undefined;
          return callGuest(sync, vm.undefined, flush ? vm.true : vm.false, bindings);
        });
        if (result.error) {
          active = flush && interrupted;
          fail(result.error);
        }
        result.value.dispose();
        active = !flush;
      };
      // Neither suspension nor final snapshots are user-initiated calls.
      // Also guard compatibility state encoders and reconciliation on resume.
      const synchronize = (flush, terminal = false) => {
        checkpointOnly = true;
        try {
          syncState(flush, terminal);
        } finally {
          checkpointOnly = false;
        }
      };
      const suspend = async (wait) => {
        synchronize(true);
        await wait;
        select();
        synchronize(false);
      };
      const checkpoint = () => {
        const owner = shared.owner;
        const value = owner.unwrapResult(owner.callFunction(shared.take, shared.store));
        try {
          return JSON.parse(owner.getString(value));
        } finally {
          value.dispose();
        }
      };
      const cell = vm.newObject();
      method(cell, 'yield_control', () => {
        if (!checkpointOnly) input.onYield();
        return vm.undefined;
      });
      method(cell, 'sleep', (durationHandle) => {
        if (checkpointOnly) return vm.undefined;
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
        const dispatch = globalThis.__dispatch;
        delete globalThis.__dispatch;
        const consumeToolCall = globalThis.__consumeToolCall;
        const slots = Object.create(null), wrappers = Object.create(null);
        const names = ${JSON.stringify(input.tools)};
        for(let i=0;i<names.length;i++) slots[names[i]]=i;
        const freeze=Object.freeze;
        const wrap = slot => {
          const invoke = (...args) => {
            const operation = dispatch(slot, false, ...args);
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
              operation ??= dispatch(slot, true, ...args);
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
          return freeze(invoke);
        };
        const unavailable = () => { throw Object.assign(new Error('The requested nested tool is unavailable.'),
          { code: 'MAR_AGENT_TOOL_NOT_AVAILABLE' }); };
        unavailable.stream = unavailable;
        Object.freeze(unavailable);
        // Only directory entries are enumerable. Known deferred names resolve
        // through the same immutable wrappers without changing the directory.
        const listed = ${JSON.stringify(input.listedTools ?? input.tools)};
        const resolve = name => wrappers[name] ??= wrap(slots[name]);
        const directory = Object.fromEntries(listed
          .filter(name => slots[name] !== undefined)
          .map(name => [name, resolve(name)]));
        globalThis.tools = new Proxy(directory, { get(_target, name) {
          if (name === 'then') return undefined;
          if (slots[name] === undefined) return unavailable;
          return resolve(name);
        }});
        for (const name of ['tools', 'observe', 'state', 'cell']) {
          const value = globalThis[name];
          if (name !== 'state') Object.freeze(value);
          Object.defineProperty(globalThis, name, {
            value, writable: false, configurable: false, enumerable: true
          });
        }
        delete globalThis.__serialize;
        delete globalThis.__text;
        delete globalThis.__consumeToolCall;
      })()`);
      if (lock.error) fail(lock.error);
      lock.value.dispose();

      input.signal.addEventListener('abort', notify, { once: true });
      let main;
      try {
        const evaluated = evalGuest(
          `(async () => {\n${input.code}\n})()`,
          'code-mode.js',
          REPL_FLAGS
        );
        if (evaluated.error) fail(evaluated.error, true);
        main = evaluated.value;
        for (;;) {
          input.signal.throwIfAborted();
          if (bridgeFailure) throw bridgeFailure;
          select();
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
              await suspend(
                new Promise((resolve) => {
                  wake = resolve;
                })
              );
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
            synchronize(true, true);
            if (budgetExceeded()) throw executionTimeout();
            return checkpoint();
          }
          if (runtime.hasPendingJob()) {
            // A self-replenishing job queue must not starve stdin replies or timers.
            await suspend(new Promise((resolve) => setImmediate(resolve)));
            continue;
          }
          if (!deferreds.size)
            throw diagnostic(
              'MAR_AGENT_CODE_INCOMPLETE',
              'JavaScript returned an unresolved promise without active operations.'
            );
          await suspend(
            new Promise((resolve) => {
              wake = resolve;
            })
          );
        }
      } catch (error) {
        // An interrupted script may have edited a native object without ever
        // yielding. Allow only a bounded final encoding pass, never resume jobs
        // or let a proxy trap start a tool, sleep or emit output during cleanup.
        if (active) {
          recovering = true;
          const deadline = performance.now() + 100;
          shared.interrupt = () => performance.now() >= deadline;
          try {
            synchronize(true, true);
          } catch {
            /* Preserve the original diagnostic. */
          }
        }
        shared.interrupt = undefined;
        if (input.onFailureState) input.onFailureState(checkpoint());
        throw error;
      } finally {
        shared.interrupt = undefined;
        shared.error = undefined;
        input.signal.removeEventListener('abort', notify);
        disposed = true;
        for (const timer of sleepTimers) clearTimeout(timer);
        main?.dispose();
        for (const deferred of deferreds) if (deferred.alive) deferred.dispose();
        assignments.dispose();
        sync.dispose();
        isClass.dispose();
        quoteStateString.dispose();
        serialize.dispose();
        formatText.dispose();
        rememberOrigin.dispose();
        lookupOrigin.dispose();
      }
    },
    async dispose() {
      disposed = true;
      if (context?.alive) {
        runtime.module._MAR_CellJobs(context.ctx.value, 1);
        context.dispose();
      }
      if (!retained) disposeSession(shared);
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
      // Do not echo image payloads constructed by guest code as text.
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
            ? '[image payload omitted]'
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
