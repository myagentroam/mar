import { computed, reactive, ref, type InjectionKey } from 'vue';
import type { QuickPrompt } from '../model/workbench.js';

// Settings and the Composer share a default order independent of API recency and UI language.
const phraseOrder = new Intl.Collator('en', { sensitivity: 'accent' });

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;
export const QUICK_PROMPT_WRITES: InjectionKey<ReturnType<typeof createQuickPromptWrites>> =
  Symbol('quick-prompt-writes');

// A save belongs to the account list even when the initiating editor has been dismissed.
export function createQuickPromptWrites(request: Request, publish: (prompt: QuickPrompt) => void) {
  const pending = reactive(new Set<string>());
  let generation = 0;
  async function save(id: string | undefined, draft: Pick<QuickPrompt, 'phrase' | 'prompt'>) {
    const account = generation;
    if (id !== undefined) pending.add(id);
    try {
      const result = await request<{ prompt: QuickPrompt }>(
        id === undefined ? '/api/quick-prompts' : `/api/quick-prompts/${encodeURIComponent(id)}`,
        { method: id === undefined ? 'POST' : 'PATCH', body: JSON.stringify(draft) }
      );
      if (account === generation) publish(result.prompt);
    } finally {
      if (account === generation && id !== undefined) pending.delete(id);
    }
  }
  return {
    pending,
    save,
    clear() {
      generation++;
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

  const writes = createQuickPromptWrites(options.request, (prompt) => {
    // A GET started before this commit may not replace the canonical response.
    const reading = inflight !== undefined;
    inflight = undefined;
    prompts.value = sorted([...prompts.value.filter((row) => row.id !== prompt.id), prompt]);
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
      .catch(() => {
        if (inflight !== operation) return;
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
    clear: () => {
      writes.clear();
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
