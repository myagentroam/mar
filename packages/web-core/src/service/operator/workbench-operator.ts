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
  type OperatorRequest,
  type OperatorTarget
} from '@myagentroam/protocol';
import { createDocumentOperator } from './document.js';
import { collectDiagnostics } from './diagnostics.js';
import type { installExtensions } from '../mini-apps/workbench-extensions.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import { operatorBindings, root } from './operator-bindings.js';
import { operatorPermissions, targetKey, type OperatorChoice } from './operator-permissions.js';
const key: InjectionKey<ReturnType<typeof installOperator>> = Symbol('workbench-operator');
export const useOperator = () => inject(key, null);

export { targetName, type OperatorChoice } from './operator-permissions.js';
export function installOperator(
  http: WorkbenchHttpService,
  extensions: ReturnType<typeof installExtensions>,
  connection: () => string | undefined,
  targets: Ref<OperatorChoice[]>,
  account: Ref<string>,
  directoryChoice?: (target: OperatorTarget) => OperatorChoice | undefined
) {
  const busy = shallowRef(false);
  const page = computed(() => (extensions.available.value ? connection() : undefined));
  const active = shallowRef<OperatorChoice>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let current: { id: string; bindingId: string; abort: AbortController } | undefined;
  const documents = new Map<string, ReturnType<typeof createDocumentOperator>>();
  let diagnostics: ReturnType<typeof collectDiagnostics> | undefined;
  function retire(id: string) {
    documents.delete(id);
    if (current?.bindingId === id) {
      current.abort.abort();
      current = undefined;
    }
    if (active.value && !bindings.entries.has(targetKey(active.value.target))) {
      clearTimeout(idle);
      active.value = undefined;
    }
  }
  const permissions = operatorPermissions(
    account,
    targets,
    page,
    busy,
    (choice) => void bindings.bind(choice)
  );
  const bindings = operatorBindings(http, page, account, permissions.allowed, retire);
  const bound = computed(() => [...bindings.entries.values()].filter((entry) => entry.bindingId));
  watch(
    () => bound.value.length > 0,
    (live, _, cleanup) => {
      if (!live) return;
      const controller = new AbortController();
      diagnostics = collectDiagnostics(controller.signal);
      cleanup(() => {
        controller.abort();
        diagnostics = undefined;
      });
    },
    { flush: 'sync' }
  );
  async function run(
    { command: cmd, bindingId, target, requestId }: OperatorRequest,
    signal: AbortSignal
  ) {
    switch (cmd.action) {
      case 'describe':
        return {
          ...extensions.state.value,
          viewport: { width: innerWidth, height: innerHeight },
          authorized: target,
          visible: targets.value.map((choice) => ({ ...choice.target, title: choice.title })),
          extensions: extensions.describe()
        };
      case 'console':
      case 'network':
        return diagnostics!.read(cmd.action);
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
        extensions.stopPreview(cmd.appId, cmd.instanceId);
        return { stopped: true };
      default:
        if (!documents.has(bindingId)) documents.set(bindingId, createDocumentOperator());
        return documents.get(bindingId)!(cmd, signal);
    }
  }
  async function handle(frame: Record<string, unknown>) {
    const entry = bound.value.find((item) => item.bindingId === frame.bindingId);
    if (!entry) return;
    if (frame.type === 'operator.stop') {
      bindings.stopped(entry.choice, frame.reason);
      return;
    }
    if (frame.type === 'operator.cancel') {
      if (current && current.bindingId === frame.bindingId && current.id === frame.requestId) {
        current.abort.abort();
        current = undefined;
        active.value = undefined;
      }
      return;
    }
    const { type, ...body } = frame;
    const parsed = operatorRequestSchema.safeParse(body);
    if (
      !parsed.success ||
      current ||
      type !== 'operator.call' ||
      targetKey(parsed.data.target) !== targetKey(entry.choice.target) ||
      parsed.data.userId !== Number(account.value)
    )
      return;
    const { requestId, bindingId, command } = parsed.data;
    clearTimeout(idle);
    active.value = entry.choice;
    const task = { bindingId, id: requestId, abort: new AbortController() };
    current = task;
    let data: string;
    try {
      const result = await run(parsed.data, task.abort.signal);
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
    idle = setTimeout(() => {
      active.value = undefined;
    }, 2500);
    try {
      await http.request(root + '/reply', { method: 'POST', body: data });
    } catch {
      /* The caller handles ambiguous outcomes without replay. */
    }
  }
  onBeforeUnmount(() => clearTimeout(idle));
  const api = {
    ...permissions,
    directoryChoice,
    targets,
    bound,
    active,
    busy,
    page,
    handle,
    nodeReady: bindings.nodeReady
  };
  provide(key, api);
  return api;
}
