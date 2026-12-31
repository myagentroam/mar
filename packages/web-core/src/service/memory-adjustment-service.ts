import { ref, onScopeDispose, computed } from 'vue';
import {
  AuthenticationContextChangedError,
  type WorkbenchHttpService
} from './workbench-http-service.js';
import { ApiError, apiErrorFromResponse } from '../util/api-error.js';

export interface MemorySnapshot {
  systemEnabled: boolean;
  personalEnabled: boolean;
  revision: number;
  summary: string;
}

type Request = WorkbenchHttpService['request'];
const phases = ['analyzing', 'searching', 'reviewing', 'correcting', 'saving'] as const;
type Phase = (typeof phases)[number];
// Compare final entries, including topic and section, not the number of tool calls.
function entries(text: string) {
  const keys = new Set<string>();
  let section = '',
    topic = '';
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('## ')) topic = line.slice(3);
    else if (line.startsWith('- ')) keys.add(JSON.stringify([section, topic, line.slice(2)]));
    else if (line) {
      section = line.replace(/^# |[:：]$/gu, '');
      topic = '';
    }
  }
  return keys;
}
export function summaryDelta(before: string, after: string) {
  const old = entries(before),
    next = entries(after);
  const retained = [...old].filter((k) => next.has(k)).length;
  return { added: next.size - retained, removed: old.size - retained };
}
function confirmed(value: MemorySnapshot): MemorySnapshot {
  if (
    !Number.isSafeInteger(value?.revision) ||
    typeof value.summary !== 'string' ||
    typeof value.personalEnabled !== 'boolean' ||
    typeof value.systemEnabled !== 'boolean'
  )
    throw new Error('MEMORY_RESULT_MISSING');
  return value;
}
// A truncated response is not success. Decode across byte and line boundaries.
export async function readAdjustment(
  response: Response,
  progress: (phase: Phase) => void
): Promise<MemorySnapshot> {
  if (!response.headers.get('content-type')?.includes('application/x-ndjson'))
    return confirmed(await response.json());
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('MEMORY_RESULT_MISSING');
      const lines = (pending + value).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.error) throw apiErrorFromResponse(event, event.error.status);
        if (event.result) return confirmed(event.result);
        if (phases.includes(event.phase)) progress(event.phase);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
type Notice =
  | 'loadError'
  | 'updated'
  | 'unchanged'
  | 'stopped'
  | 'disabled'
  | 'conflict'
  | 'timeout'
  | 'unavailable'
  | 'forbidden'
  | 'reconciled'
  | 'toggleError';
// One scope owns one snapshot. A failed mutation can trigger reads, never a replay.
export function createMemoryAdjustment(
  request: Request,
  projectId?: string,
  identity?: AbortSignal
) {
  const path = projectId
    ? `/api/conversation-projects/${encodeURIComponent(projectId)}/memory`
    : '/api/memory';
  const data = ref<MemorySnapshot>(),
    draft = ref(''),
    phase = ref<Phase>(),
    notice = ref<Notice>();
  const seconds = ref(0),
    delta = ref({ added: 0, removed: 0 });
  const operation = ref<'read' | 'adjust' | 'toggle'>();
  const busy = computed(() => operation.value === 'read' || operation.value === 'adjust');
  const changing = computed(() => operation.value === 'toggle');
  const active = computed(() => data.value?.systemEnabled && data.value.personalEnabled);
  const controller = new AbortController();
  const owner = identity ? AbortSignal.any([identity, controller.signal]) : controller.signal;
  let stopRequest: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let recovery: Notice | undefined;
  owner.addEventListener(
    'abort',
    () => {
      clearTimeout(retry);
      draft.value = '';
      data.value = undefined;
    },
    { once: true }
  );
  onScopeDispose(() => controller.abort());
  const obsolete = (e: unknown) => owner.aborted || e instanceof AuthenticationContextChangedError;
  // The server owns the 120s task deadline. Bound the extra time waiting for
  // transport completion as well, including an interrupted saving frame.
  async function exchange(method: 'GET' | 'PUT' | 'POST', body?: object, stop?: AbortSignal) {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Response deadline', 'TimeoutError')),
      method === 'POST' ? 135000 : 15000
    );
    const signal = AbortSignal.any(
      stop ? [owner, deadline.signal, stop] : [owner, deadline.signal]
    );
    try {
      const result = await request<MemorySnapshot>(path, {
        method,
        signal,
        ...(body ? { body: JSON.stringify(body) } : {}),
        ...(method === 'POST'
          ? {
              headers: { accept: 'application/x-ndjson' },
              readResponse: (response: Response) =>
                readAdjustment(response, (value) => {
                  phase.value = value;
                })
            }
          : {})
      });
      owner.throwIfAborted();
      return method === 'POST' ? result : confirmed(result);
    } finally {
      clearTimeout(timer);
    }
  }
  async function load() {
    if (operation.value || owner.aborted) return;
    clearTimeout(retry);
    operation.value = 'read';
    try {
      data.value = await exchange('GET');
      notice.value = recovery;
      recovery = undefined;
      delay = 1000;
    } catch (error) {
      if (obsolete(error)) return;
      data.value = undefined;
      notice.value = 'loadError';
      if (!(error instanceof ApiError) || !error.status || error.status >= 500) {
        retry = setTimeout(load, delay);
        delay = Math.min(30000, delay * 2);
      }
    } finally {
      operation.value = undefined;
    }
  }
  async function toggle(enabled: boolean) {
    if (projectId || !data.value?.systemEnabled || operation.value || owner.aborted) return;
    operation.value = 'toggle';
    notice.value = undefined;
    try {
      data.value = await exchange('PUT', { enabled });
    } catch (error) {
      if (!obsolete(error)) recovery = 'toggleError';
    } finally {
      operation.value = undefined;
    }
    if (recovery) await load();
  }
  async function send() {
    if (!data.value || !active.value || operation.value || !draft.value.trim() || owner.aborted)
      return;
    const { revision, summary } = data.value;
    const stop = new AbortController();
    stopRequest = stop;
    operation.value = 'adjust';
    notice.value = undefined;
    const start = performance.now();
    phase.value = 'analyzing';
    const tick = () => {
      seconds.value = Math.floor((performance.now() - start) / 1000);
    };
    tick();
    const timer = setInterval(tick, 1000);
    try {
      data.value = await exchange('POST', { revision, request: draft.value.trim() }, stop.signal);
      delta.value = summaryDelta(summary, data.value.summary);
      draft.value = '';
      notice.value = data.value.revision === revision ? 'unchanged' : 'updated';
    } catch (error) {
      if (obsolete(error)) return;
      const code = error instanceof ApiError ? error.code : '';
      switch (code) {
        case 'MEMORY_TIMEOUT':
          notice.value = 'timeout';
          break;
        case 'MEMORY_MODEL_FORBIDDEN':
          notice.value = 'forbidden';
          break;
        case 'MEMORY_UNAVAILABLE':
          notice.value = 'unavailable';
          break;
        case 'MEMORY_DISABLED':
          recovery = 'disabled';
          break;
        case 'MEMORY_CONFLICT':
          recovery = 'conflict';
          break;
        default:
          recovery = stop.signal.aborted ? 'stopped' : 'reconciled';
      }
    } finally {
      clearInterval(timer);
      tick();
      stopRequest = undefined;
      operation.value = undefined;
      phase.value = undefined;
    }
    if (recovery) await load();
  }
  return {
    data,
    draft,
    phase,
    notice,
    delta,
    seconds,
    busy,
    changing,
    active,
    load,
    toggle,
    send,
    stop: () => stopRequest?.abort()
  };
}
