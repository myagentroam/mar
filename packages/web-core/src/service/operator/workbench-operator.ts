import {
  computed,
  inject,
  onBeforeUnmount,
  provide,
  shallowRef,
  watch,
  type InjectionKey,
  type Ref
} from 'vue';
import { operatorRequestSchema, operatorLimit, type OperatorRequest } from '@myagentroam/protocol';
import { createDocumentOperator } from './document.js';
import { collectDiagnostics } from './diagnostics.js';
import { createCapture } from './capture.js';
import type { installExtensions } from '../mini-apps/workbench-extensions.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import { ApiError } from '../../util/api-error.js';
import { translate as t } from '../locale-preference-service.js';
import { showMessage } from '../message-feedback-service.js';
import { operatorPermissions, targetKey, type OperatorChoice } from './operator-permissions.js';
const key: InjectionKey<ReturnType<typeof installOperator>> = Symbol('workbench-operator');
export const useOperator = () => inject(key, null);
const root = '/api/workbench/operator';
export { targetName, type OperatorChoice } from './operator-permissions.js';
export function installOperator(
  http: WorkbenchHttpService,
  extensions: ReturnType<typeof installExtensions>,
  connection: () => string | undefined,
  targets: Ref<OperatorChoice[]>,
  account: Ref<string>
) {
  const grant = shallowRef<OperatorChoice & { bindingId: string }>();
  const busy = shallowRef(false);
  const capture = createCapture();

  const page = computed(() => (extensions.available.value ? connection() : undefined));
  let current: { id: string; abort: AbortController } | undefined;
  let session: ReturnType<typeof open> | undefined;
  function release(id: string) {
    return http.request(root + '/' + id, { method: 'DELETE' }).catch(() => {});
  }
  function stop(notify = true) {
    const old = grant.value;
    grant.value = undefined;
    current?.abort.abort();
    current = undefined;
    session?.abort.abort();
    session = undefined;
    extensions.stopAgent();
    if (old && notify) return release(old.bindingId);
  }
  function open(bindingId: string) {
    const abort = new AbortController();
    const diagnostics = collectDiagnostics(abort.signal);
    const execute = createDocumentOperator();
    async function run({ command: cmd, requestId }: OperatorRequest, signal: AbortSignal) {
      switch (cmd.action) {
        case 'describe':
          return {
            ...extensions.state.value,
            viewport: { width: innerWidth, height: innerHeight },
            authorized: grant.value?.target,
            extensions: extensions.describe()
          };
        case 'console':
        case 'network':
          return diagnostics.read(cmd.action);
        case 'screenshot':
          return capture.request(signal);
        case 'extension.preview': {
          const { appId, snapshotId, instanceId } = await extensions.preview(
            cmd.appId,
            cmd.snapshotId,
            cmd.appId,
            'agent',
            bindingId,
            requestId,
            signal
          );
          return { appId, snapshotId, instanceId };
        }
        case 'extension.stop':
          extensions.stopAgent(cmd.appId, cmd.instanceId);
          return { stopped: true };
        default:
          return execute(cmd, signal);
      }
    }
    return { run, abort };
  }
  const permissions = operatorPermissions(account, targets, page, busy);
  // Serialize replacement POSTs behind DELETEs: a page can own only one live binding.
  let pending = Promise.resolve();
  let generation = 0;
  let connecting = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function reconcile(attempt = 0) {
    clearTimeout(retry);
    const choice = permissions.selected.value;
    const connectionId = page.value;
    const token = ++generation;
    connecting = !!choice && !!connectionId;
    const released = stop();
    pending = pending.then(async () => {
      await released;
      if (!choice || !connectionId || token !== generation) return;
      try {
        const { bindingId } = await http.request<{ bindingId: string }>(root, {
          method: 'POST',
          body: JSON.stringify({ target: choice.target, connectionId })
        });
        if (token !== generation || !permissions.has(choice)) {
          await release(bindingId);
          return;
        }
        grant.value = { ...choice, bindingId };
        session = open(bindingId);
      } catch (e) {
        if (token !== generation) return;
        stop();
        if (e instanceof ApiError && e.code === 'CONFLICT' && attempt < 3) {
          retry = setTimeout(() => reconcile(attempt + 1), 300 * (attempt + 1));
          return;
        }
        if (!(e instanceof ApiError && e.code === 'CONFLICT'))
          showMessage(t('miniApps.debugFailed'), 'error', e);
      } finally {
        if (token === generation) connecting = false;
      }
    });
  }
  async function handle(frame: Record<string, unknown>) {
    if (!grant.value || !session || frame.bindingId !== grant.value.bindingId) return;
    if (frame.type === 'operator.stop') {
      stop(false);
      return;
    }
    if (frame.type === 'operator.cancel') {
      if (current && current.id === frame.requestId) {
        current.abort.abort();
        current = undefined;
      }
      return;
    }
    const { type, ...body } = frame;
    const parsed = operatorRequestSchema.safeParse(body);
    if (!parsed.success || current || type !== 'operator.call') return;
    const { requestId, bindingId, command } = parsed.data;
    const task = { id: requestId, abort: new AbortController() };
    current = task;
    let data: string;
    try {
      const result = await session.run(parsed.data, task.abort.signal);
      data = JSON.stringify({ bindingId, requestId, result: result ?? null });
      if (new TextEncoder().encode(data).length > operatorLimit) {
        if (command.action === 'screenshot') throw Error('CAPTURE_TOO_LARGE');
        data = JSON.stringify({
          bindingId,
          requestId,
          result: { truncated: true, text: data.slice(0, 64000) }
        });
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : 'Command failed';
      const code = /^[A-Z_]{2,64}$/.test(detail) ? detail : 'OPERATOR_EXECUTION_FAILED';
      data = JSON.stringify({
        bindingId,
        requestId,
        error: { code, message: detail.slice(0, 1000) }
      });
    }
    if (task !== current) return;
    current = undefined;
    try {
      await http.request(root + '/reply', { method: 'POST', body: data });
    } catch {
      /* The caller handles ambiguous outcomes without replay. */
    }
  }
  watch(
    [
      page,
      account,
      () => permissions.selected.value && targetKey(permissions.selected.value.target)
    ],
    () => reconcile(),
    { flush: 'sync', immediate: true }
  );
  function nodeReady(nodeId: string) {
    if (permissions.selected.value?.target.nodeId === nodeId) resume();
  }
  function resume() {
    if (!connecting && !grant.value && permissions.selected.value && page.value) reconcile();
  }
  window.addEventListener('focus', resume);
  onBeforeUnmount(() => {
    window.removeEventListener('focus', resume);
    generation++;
    clearTimeout(retry);
    stop();
  });
  const api = {
    ...permissions,
    targets,
    grant,
    busy,
    page,
    handle,
    nodeReady,
    capture: capture.pending
  };
  provide(key, api);
  return api;
}
