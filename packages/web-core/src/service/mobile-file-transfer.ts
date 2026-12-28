import {
  watch,
  onScopeDispose,
  type Ref,
  ref,
  shallowRef,
  shallowReactive,
  type InjectionKey,
  type ComputedRef
} from 'vue';
import type { WorkspaceUploadTask } from './workspace-upload-service.js';
import { filePreviewMimeType } from '../util/file-preview.js';
import {
  revokeWorkspaceDirectObjectUrl,
  stagedFile
} from './workspace-direct-object-url-service.js';
import { translate } from './locale-preference-service.js';
import { showMessage } from './message-feedback-service.js';

interface Progress {
  receivedBytes: number;
  size: number | null;
}
export interface TransferOptions {
  name: string;
  size?: number | undefined;
  sharePreview?: symbol | undefined;
}
export interface MobileTransfer extends Progress {
  key: string;
  name: string;
  sharePreview: symbol | undefined;
  controller: AbortController;
  status: 'running' | 'failed' | 'done' | 'ready' | 'sharing';
  retry: () => Promise<unknown>;
  url?: string;
  timer?: ReturnType<typeof setTimeout>;
}
// Only the mounted workbench owns these ephemeral tasks. Never persist private file handles.
export const mobileTransfers = shallowRef<MobileTransfer[]>([]);
export const transferUploadsKey: InjectionKey<ComputedRef<readonly WorkspaceUploadTask[]>> =
  Symbol('transferUploads');
export const mobile = ref(false);
let viewingTransfers = false;
export function setViewingTransfers(visible: boolean) {
  viewingTransfers = visible;
}
export function transferFeedback(message: string, error?: unknown) {
  if (!viewingTransfers) showMessage(message, error === undefined ? 'info' : 'error', error);
}
export function activeUpload(task: WorkspaceUploadTask) {
  return task.status === 'UPLOADING' || task.status === 'QUEUED';
}
export function setMobileTransfers(enabled: boolean) {
  mobile.value = enabled;
}
// Authentication can switch between two valid accounts without mounting a sign-in screen.
export function mountMobileTransfers(
  account: Readonly<Ref<string>>,
  viewport: Readonly<Ref<boolean>>
) {
  watch(account, () => clearTransfers(), { flush: 'sync' });
  watch([account, viewport], ([owner, narrow]) => setMobileTransfers(Boolean(owner) && narrow), {
    immediate: true,
    flush: 'sync'
  });
  onScopeDispose(() => {
    clearTransfers();
    setMobileTransfers(false);
  });
}
export function transferProgress(tasks: readonly Progress[]) {
  if (!tasks.length) return undefined;
  let total = 0,
    received = 0;
  for (const task of tasks) {
    if (!task.size || task.receivedBytes > task.size) return null;
    total += task.size;
    received += task.receivedBytes;
  }
  return (received / total) * 100;
}
export function dismissTransfer(task: MobileTransfer) {
  mobileTransfers.value = mobileTransfers.value.filter((t) => t !== task);
  clearTimeout(task.timer);
  if (task.status === 'running') task.controller.abort();
  if (task.url) revokeWorkspaceDirectObjectUrl(task.url);
}
export function clearTransfers() {
  for (const task of mobileTransfers.value) dismissTransfer(task);
}
export function beginTransfer(
  key: string,
  options: TransferOptions,
  retry: MobileTransfer['retry']
) {
  if (!mobile.value && !options.sharePreview) return;
  const previous = mobileTransfers.value.find((t) => t.key === key);
  if (previous) dismissTransfer(previous);
  const task = shallowReactive<MobileTransfer>({
    key,
    name: options.name,
    sharePreview: options.sharePreview,
    size: options.size ?? null,
    receivedBytes: 0,
    controller: new AbortController(),
    status: 'running',
    retry
  });
  mobileTransfers.value = [task, ...mobileTransfers.value];
  return task;
}
export function finishTransfer(task: MobileTransfer) {
  if (task.url) {
    task.status = 'ready';
    transferFeedback(translate('activityCenter.shareReady'));
    return;
  }
  task.status = 'done';
  task.timer = setTimeout(() => dismissTransfer(task), 5000);
}
export function usePreparedShare(key: string, preview: symbol) {
  const task = mobileTransfers.value.find((t) => t.key === key);
  if (!task?.url || task.sharePreview !== preview) return false;
  if (task.status === 'ready') void shareStagedFile(task.url, task.name, task);
  return true;
}
function shareFile(name: string, blob: Blob) {
  return new File([blob], name, { type: filePreviewMimeType(name) });
}
export function canShareFile(path: string) {
  if (
    !mobile.value ||
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function'
  )
    return false;
  return navigator.canShare({ files: [shareFile(path.split('/').at(-1)!, new Blob())] });
}
// Call from a fresh tap; do not await network or storage before invoking the share sheet.
export async function shareStagedFile(url: string, name: string, task?: MobileTransfer) {
  const blob = stagedFile(url);
  if (!blob) return;
  const files = [shareFile(name, blob)];
  if (!navigator.canShare?.({ files })) {
    showMessage(translate('activityCenter.shareUnavailable'), 'info');
    return;
  }
  if (task) task.status = 'sharing';
  try {
    await navigator.share({ files });
    if (task) dismissTransfer(task);
  } catch (error) {
    if (task) task.status = 'ready';
    if (!(error instanceof DOMException && error.name === 'AbortError'))
      showMessage(translate('activityCenter.shareUnavailable'), 'error');
  }
}
