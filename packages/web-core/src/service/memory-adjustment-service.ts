import { ref, onScopeDispose } from 'vue';
import { apiErrorFromResponse } from '../util/api-error.js';

export interface MemorySnapshot {
  systemEnabled: boolean;
  personalEnabled: boolean;
  revision: number;
  summary: string;
}
import type { WorkbenchHttpService } from './workbench-http-service.js';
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
export function createMemoryAdjustment(request: Request, path: string) {
  const phase = ref<Phase>();
  const seconds = ref(0);
  let active: AbortController | undefined;
  onScopeDispose(() => active?.abort());
  async function run(revision: number, text: string) {
    const controller = new AbortController();
    active = controller;
    const start = performance.now();
    seconds.value = 0;
    phase.value = 'analyzing';
    const tick = () => {
      seconds.value = Math.floor((performance.now() - start) / 1000);
    };
    const timer = setInterval(tick, 1000);
    try {
      return await request<MemorySnapshot>(path, {
        method: 'POST',
        readResponse: (response) =>
          readAdjustment(response, (value) => {
            phase.value = value;
          }),
        signal: controller.signal,
        headers: { accept: 'application/x-ndjson', 'content-type': 'application/json' },
        body: JSON.stringify({ revision, request: text })
      });
    } finally {
      clearInterval(timer);
      tick();
      active = undefined;
      phase.value = undefined;
    }
  }
  return { run, phase, seconds, stop: () => active?.abort() };
}
