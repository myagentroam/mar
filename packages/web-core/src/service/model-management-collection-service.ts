import { isAccessDenied } from '../util/api-error.js';
import { ref } from 'vue';
import {
  resolveMarAgentDefaultReasoningEffort,
  marAgentModelConnectionDetailsSchema,
  type MarAgentModelSummary
} from '@myagentroam/protocol';

export type ModelReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ManagedModelSummary = Omit<
  MarAgentModelSummary,
  'reasoningEfforts' | 'defaultReasoningEffort'
> & {
  reasoningEfforts: ModelReasoningEffort[];
  defaultReasoningEffort: ModelReasoningEffort;
};

export function createModelManagementCollectionService(
  request: <T>(path: string, init?: RequestInit) => Promise<T>,
  path: '/api/admin/mar-agent/models' | '/api/mar-agent/models',
  canRefresh: () => boolean
) {
  const models = ref<ManagedModelSummary[]>([]);
  const loading = ref(false);
  const ready = ref(false);
  const failed = ref(false);
  const savingOrder = ref(false);
  let sequence = 0;
  let disposed = false;

  async function load(showLoading = true): Promise<void> {
    if (disposed) return;
    const current = ++sequence;
    loading.value = showLoading;
    try {
      const response = await request<{ models: ManagedModelSummary[] }>(path, {
        cache: 'no-store'
      });
      if (disposed || current !== sequence) return;
      models.value = response.models.map((model) => ({
        ...model,
        defaultReasoningEffort: resolveMarAgentDefaultReasoningEffort(
          model.defaultReasoningEffort,
          model.reasoningEfforts
        )
      }));
      ready.value = true;
      failed.value = false;
    } catch (error) {
      if (disposed || current !== sequence) return;
      if (isAccessDenied(error)) {
        models.value = [];
        ready.value = false;
      }
      failed.value = !ready.value || !showLoading;
      throw error;
    } finally {
      if (current === sequence) loading.value = false;
    }
  }

  async function saveOrder(): Promise<boolean> {
    if (disposed || savingOrder.value) return false;
    savingOrder.value = true;
    try {
      await request(`${path}/order`, {
        method: 'PUT',
        body: JSON.stringify({ modelIds: models.value.map((model) => model.id) })
      });
      if (disposed) return false;
      // The submitted order is already displayed. A reconciliation cannot turn the PUT into a failure.
      void load(false).catch(() => {});
      return true;
    } catch (error) {
      if (disposed) return false;
      throw error;
    } finally {
      savingOrder.value = false;
    }
  }

  // Keep the visible rows, but require a full read started after the membership change
  // before an order can use their IDs. A failed background read must not restore readiness.
  function invalidateMembership(): void {
    ready.value = false;
    invalidateRead();
  }

  async function commitModelMutation(
    endpoint: string,
    init: RequestInit
  ): Promise<{ readonly refresh?: Promise<unknown | undefined> } | undefined> {
    if (disposed) return undefined;
    try {
      await request(endpoint, init);
    } catch (error) {
      if (disposed) return undefined;
      throw error;
    }
    if (disposed) return undefined;
    if (init.method === 'POST' || init.method === 'DELETE') invalidateMembership();
    return canRefresh()
      ? {
          refresh: load(false).then(
            () => undefined,
            (error: unknown) => error
          )
        }
      : {};
  }

  function saveModel(input: {
    readonly editingId?: string;
    readonly duplicatingId?: string;
    readonly body: Record<string, unknown>;
  }) {
    const endpoint = input.duplicatingId
      ? `${path}/${input.duplicatingId}/duplicate`
      : input.editingId
        ? `${path}/${input.editingId}`
        : path;
    return commitModelMutation(endpoint, {
      method: input.editingId ? 'PUT' : 'POST',
      body: JSON.stringify(input.body)
    });
  }

  function removeModel(id: string) {
    return commitModelMutation(`${path}/${id}`, { method: 'DELETE' });
  }

  async function connectionDetails(id: string) {
    if (disposed || !canRefresh()) return undefined;
    const response = await request<{ details: unknown }>(
      `${path}/${encodeURIComponent(id)}/connection`,
      { cache: 'no-store' }
    );
    return disposed || !canRefresh()
      ? undefined
      : marAgentModelConnectionDetailsSchema.parse(response.details);
  }

  // Editing takes ownership of the displayed order; older reads must not replace it.
  function invalidateRead(): void {
    sequence += 1;
    loading.value = false;
  }

  function dispose(): void {
    disposed = true;
    invalidateRead();
  }

  return {
    invalidateMembership,
    invalidateRead,
    models,
    loading,
    ready,
    failed,
    savingOrder,
    load,
    saveOrder,
    saveModel,
    removeModel,
    connectionDetails,
    dispose
  };
}
