import { ref, watch, type Ref } from 'vue';
import { runPerformanceSchema, type RunPerformance } from '@myagentroam/protocol';

/** Retains independent observations within one Run of the selected Workspace session. */
export function createWorkbenchPerformanceService(options: {
  readonly view: Readonly<Ref<string>>;
  readonly nodeId: Readonly<Ref<string | undefined>>;
  readonly workspaceId: Readonly<Ref<string | undefined>>;
  readonly sessionId: Readonly<Ref<string | undefined>>;
}) {
  const current = ref<RunPerformance>();
  const stop = watch(
    [options.view, options.nodeId, options.workspaceId, options.sessionId],
    () => {
      current.value = undefined;
    },
    { flush: 'sync' }
  );

  function receive(sessionId: string, payload: unknown): void {
    if (options.view.value !== 'nodes' || sessionId !== options.sessionId.value) return;
    receiveRunPerformance(current, payload);
  }

  return { current, receive, dispose: stop };
}

/** Content frames update the progress clock independently of model observations. */
export function receiveRunPerformance(
  current: Ref<RunPerformance | undefined>,
  payload: unknown,
  runId?: string
): void {
  const parsed = runPerformanceSchema.safeParse(payload);
  if (!parsed.success || (runId !== undefined && parsed.data.runId !== runId)) return;
  current.value = {
    ...(current.value?.runId === parsed.data.runId ? current.value : {}),
    runId: parsed.data.runId,
    ...(parsed.data.lastVisibleResponseAt === undefined
      ? {}
      : { lastVisibleResponseAt: parsed.data.lastVisibleResponseAt }),
    ...(parsed.data.latencyMs === undefined ? {} : { latencyMs: parsed.data.latencyMs }),
    ...(parsed.data.tokensPerSecond === undefined
      ? {}
      : { tokensPerSecond: parsed.data.tokensPerSecond }),
    ...(parsed.data.usage === undefined ? {} : { usage: parsed.data.usage })
  };
}
