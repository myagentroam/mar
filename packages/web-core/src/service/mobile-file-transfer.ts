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
import { fileShareData } from '../util/file-share.js';
import {
  revokeWorkspaceDirectObjectUrl,
  stagedFile
} from './workspace-direct-object-url-service.js';
import { translate } from './locale-preference-service.js';
import { showMessage, showPendingMessage } from './message-feedback-service.js';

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
  closePending?: () => void;
}
// Only the mounted workbench owns these ephemeral tasks. Never persist private file handles.
export const mobileTransfers = shallowRef<MobileTransfer[]>([]);
export const transferUploadsKey: InjectionKey<ComputedRef<readonly WorkspaceUploadTask[]>> =
  Symbol('transferUploads');
export const mobile = ref(false);
let viewingTransfers = false;
// The system sheet cannot be cancelled by the page. Disown stale callbacks on account changes.
let activeShare: symbol | undefined;
export function setViewingTransfers(visible: boolean) {
  viewingTransfers = visible;
  if (visible)
    for (const task of mobileTransfers.value)
      if (task.status === 'running') stopPendingNotice(task);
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
export function stopPendingNotice(task: MobileTransfer) {
  clearTimeout(task.timer);
  task.closePending?.();
  delete task.closePending;
}
export function dismissTransfer(task: MobileTransfer) {
  mobileTransfers.value = mobileTransfers.value.filter((t) => t !== task);
  stopPendingNotice(task);
  if (task.status === 'running') task.controller.abort();
  if (task.url) revokeWorkspaceDirectObjectUrl(task.url);
}
export function clearTransfers() {
  activeShare = undefined;
  for (const task of mobileTransfers.value) dismissTransfer(task);
}
export function beginTransfer(
  key: string,
  options: TransferOptions,
  retry: MobileTransfer['retry'],
  retrying: boolean
) {
  // Rotation changes admission for new downloads, not the ownership of existing ones.
  if (!mobile.value && !options.sharePreview && !retrying) return;
  const previous = mobileTransfers.value.find((t) => t.key === key);
  if (previous) dismissTransfer(previous);
  const task: MobileTransfer = shallowReactive<MobileTransfer>({
    key,
    name: options.name,
    sharePreview: options.sharePreview,
    size: options.size ?? null,
    receivedBytes: 0,
    controller: new AbortController(),
    status: 'running',
    async retry() {
      if (task.status === 'failed' && mobileTransfers.value.includes(task)) return retry();
    }
  });
  // Slow metadata and slow streams need different feedback. The task owns both timers, in sequence.
  if (!task.sharePreview)
    task.timer = setTimeout(() => {
      if (viewingTransfers || !mobile.value) return;
      task.closePending = showPendingMessage(
        task.receivedBytes > 0
          ? translate('activityCenter.downloadActive', { name: task.name })
          : translate('activityCenter.downloadPreparing')
      );
    }, 1000);
  mobileTransfers.value = [task, ...mobileTransfers.value];
  return task;
}
export function finishTransfer(task: MobileTransfer) {
  if (task.url) {
    // The final name and byte length may differ from the preview metadata.
    const file = stagedFile(task.url);
    if (!file || !fileShareData(task.name, file)) {
      dismissTransfer(task);
      showMessage(translate('activityCenter.shareUnavailable'), 'info');
      return;
    }
    task.status = 'ready';
    transferFeedback(translate('activityCenter.shareReady'));
    return;
  }
  stopPendingNotice(task);
  task.status = 'done';
  // Browser handoff is observable; saving to the device is not.
  if (!viewingTransfers)
    showMessage(translate('activityCenter.downloadHandoff', { name: task.name }), 'info');
  task.timer = setTimeout(() => dismissTransfer(task), 5000);
}
export function usePreparedShare(key: string, preview: symbol) {
  const task = mobileTransfers.value.find((t) => t.key === key);
  if (task?.url && task.sharePreview === preview) return shareTransfer(task);
}
export function canShareFile(path: string, size?: number) {
  return mobile.value && fileShareData(path, undefined, size) !== undefined;
}
// The preview retains its own URL. Only transfer-owned copies are released here.
export function sharePreviewFile(url: string | undefined, path: string) {
  const blob = url && stagedFile(url);
  if (!blob) return false;
  void shareFileCopy(blob, path);
  return true;
}
export async function shareTransfer(task: MobileTransfer) {
  if (task.status !== 'ready' || !task.url) return;
  const blob = stagedFile(task.url);
  if (!blob) return;
  task.status = 'sharing';
  const result = await shareFileCopy(blob, task.name);
  if (!mobileTransfers.value.includes(task)) return;
  if (result !== 'retry') dismissTransfer(task);
  else task.status = 'ready';
}
// Call from a fresh tap. Retain a prepared copy only if the user can try it again.
async function shareFileCopy(blob: Blob, name: string) {
  if (activeShare) return 'retry';
  const data = fileShareData(name, blob);
  if (!data) {
    showMessage(translate('activityCenter.shareUnavailable'), 'info');
    return 'unsupported';
  }
  const owner = Symbol();
  activeShare = owner;
  try {
    await navigator.share(data);
    return 'shared';
  } catch (error) {
    if (activeShare === owner && !(error instanceof DOMException && error.name === 'AbortError'))
      showMessage(translate('activityCenter.shareUnavailable'), 'error');
    return 'retry';
  } finally {
    if (activeShare === owner) activeShare = undefined;
  }
}
