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
import {
  operatorRequestSchema,
  operatorLimit,
  type OperatorTarget,
  type OperatorRequest
} from '@myagentroam/protocol';
import { createDocumentOperator } from './document.js';
import { collectDiagnostics } from './diagnostics.js';
import { createCapture } from './capture.js';
import type { installExtensions } from '../mini-apps/workbench-extensions.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import { MarMessageBox } from '../message-box-service.js';
import { translate as t } from '../locale-preference-service.js';
import { showMessage } from '../message-feedback-service.js';
const key: InjectionKey<ReturnType<typeof installOperator>> = Symbol('workbench-operator');
export const useOperator = () => inject(key, null);
const root = '/api/workbench/operator';
export interface OperatorChoice {
  target: OperatorTarget;
  title: string;
  context: string;
}
export function targetName(choice: OperatorChoice) {
  return [choice.context, choice.title].join(' · ');
}
export function installOperator(
  http: WorkbenchHttpService,
  extensions: ReturnType<typeof installExtensions>,
  connection: () => string | undefined,
  targets: Ref<OperatorChoice[]>
) {
  const grant = shallowRef<OperatorChoice & { bindingId: string }>();
  const busy = shallowRef(false);
  const capture = createCapture();
  let generation = 0;
  const page = computed(() => (extensions.available.value ? connection() : undefined));
  let current: { id: string; abort: AbortController } | undefined;
  let session: ReturnType<typeof open> | undefined;
  function revoke(id: string) {
    void http.request(root + '/' + id, { method: 'DELETE' }).catch(() => {});
  }
  function stop(notify = true) {
    generation++;
    const old = grant.value;
    grant.value = undefined;
    current?.abort.abort();
    current = undefined;
    session?.abort.abort();
    session = undefined;
    extensions.stopAgent();
    if (old && notify) revoke(old.bindingId);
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
  async function enable(choice: OperatorChoice) {
    const { target } = choice;
    const connectionId = page.value;
    if (!connectionId || grant.value || busy.value) return;
    busy.value = true;
    const token = ++generation;
    try {
      try {
        await MarMessageBox.confirm(
          [targetName(choice), t('miniApps.operatorRisk'), t('miniApps.nextRun')].join('\n\n'),
          t('miniApps.allowDebug'),
          { confirmButtonText: t('miniApps.allowDebug'), type: 'danger' }
        );
      } catch {
        return;
      }
      if (token !== generation) return;
      // Never authorize a replacement session after the user reviewed a different target.
      if (
        !targets.value.some(
          ({ target: current }) =>
            current.nodeId === target.nodeId &&
            ('sessionId' in target
              ? 'sessionId' in current &&
                current.workspaceId === target.workspaceId &&
                current.sessionId === target.sessionId
              : 'conversationId' in current && current.conversationId === target.conversationId)
        )
      ) {
        showMessage(t('miniApps.debugChanged'), 'warning');
        return;
      }
      const { bindingId } = await http.request<{ bindingId: string }>(root, {
        method: 'POST',
        body: JSON.stringify({ target, connectionId })
      });
      if (token !== generation) {
        revoke(bindingId);
        return;
      }
      grant.value = { bindingId, ...choice };
      session = open(bindingId);
    } catch (e) {
      stop();
      showMessage(t('miniApps.debugFailed'), 'error', e);
    } finally {
      busy.value = false;
    }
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
  watch(page, () => stop(), { flush: 'sync' });
  onBeforeUnmount(() => stop());
  const api = { targets, grant, busy, page, enable, stop, handle, capture: capture.pending };
  provide(key, api);
  return api;
}
