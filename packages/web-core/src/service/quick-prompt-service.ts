import { isAccessDenied } from '../util/api-error.js';
import { computed, reactive, ref, type InjectionKey } from 'vue';
import type { QuickPrompt } from '../model/workbench.js';

// Settings and the Composer share a default order independent of API recency and UI language.
const phraseOrder = new Intl.Collator('en', { sensitivity: 'accent' });

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;
export const QUICK_PROMPT_WRITES: InjectionKey<ReturnType<typeof createQuickPromptWrites>> =
  Symbol('quick-prompt-writes');

// Account writes outlive the settings panel; only the initiating account can publish them.
export function createQuickPromptWrites(
  request: Request,
  publish: (id: string, prompt?: QuickPrompt) => void
) {
  const pending = reactive(new Set<string>());
  let active = true;
  const accessVersion = ref(0);
  async function write(id: string | undefined, init: RequestInit) {
    if (!active) return;
    const version = accessVersion.value;
    if (id !== undefined) pending.add(id);
    try {
      const result = await request<{ prompt: QuickPrompt }>(
        id === undefined ? '/api/quick-prompts' : `/api/quick-prompts/${encodeURIComponent(id)}`,
        init
      );
      if (!active || version !== accessVersion.value) return;
      if (init.method === 'DELETE' && id !== undefined) publish(id);
      else publish(result.prompt.id, result.prompt);
    } finally {
      if (id !== undefined) pending.delete(id);
    }
  }
  return {
    pending,
    accessVersion: computed(() => accessVersion.value),
    invalidateAccess() {
      accessVersion.value++;
    },
    save(
      id: string | undefined,
      draft: Pick<QuickPrompt, 'phrase' | 'prompt'>,
      signal?: AbortSignal
    ) {
      return write(id, {
        method: id === undefined ? 'POST' : 'PATCH',
        body: JSON.stringify(draft),
        ...(signal && { signal })
      });
    },
    remove(id: string, signal?: AbortSignal) {
      return write(id, { method: 'DELETE', ...(signal && { signal }) });
    },
    dispose() {
      active = false;
      pending.clear();
    }
  };
}

function sorted(rows: readonly QuickPrompt[]) {
  return [...rows].sort((left, right) => phraseOrder.compare(left.phrase, right.phrase));
}

export function createQuickPromptService(options: { readonly request: Request }) {
  const prompts = ref<readonly QuickPrompt[]>([]);
  const loading = ref(false);
  const failed = ref(false);
  let inflight: Promise<void> | undefined;

  const writes = createQuickPromptWrites(options.request, (id, prompt) => {
    // A GET started before this commit may not replace the canonical response.
    const reading = inflight !== undefined;
    inflight = undefined;
    const remaining = prompts.value.filter((row) => row.id !== id);
    prompts.value = prompt ? sorted([...remaining, prompt]) : remaining;
    if (reading) void refresh();
  });

  async function refresh(): Promise<void> {
    if (inflight !== undefined) return inflight;
    loading.value = true;
    failed.value = false;
    const operation = options
      .request<{ prompts: readonly QuickPrompt[] }>('/api/quick-prompts')
      .then((result) => {
        if (inflight !== operation) return;
        // Copy before sorting without requiring toSorted on the Web build's browser baseline.
        prompts.value = Array.isArray(result.prompts) ? sorted(result.prompts) : [];
      })
      .catch((error) => {
        if (inflight !== operation) return;
        if (isAccessDenied(error)) {
          prompts.value = [];
          writes.invalidateAccess();
        }
        failed.value = true;
      })
      .finally(() => {
        if (inflight !== operation) return;
        loading.value = false;
        inflight = undefined;
      });
    inflight = operation;
    return inflight;
  }

  return {
    writes,
    dispose: () => {
      writes.dispose();
      inflight = undefined;
      prompts.value = [];
      loading.value = false;
      failed.value = false;
    },
    prompts: computed(() => prompts.value),
    loading: computed(() => loading.value),
    failed: computed(() => failed.value),
    refresh
  };
}
