import { watch, onScopeDispose, type Ref, ref, shallowRef, shallowReactive } from 'vue';
import type { WorkspaceUploadTask } from './workspace-upload-service.js';
import { fileShareData } from '../util/file-share.js';
import { clearFileShares } from './preview-file-share.js';
import { translate } from './locale-preference-service.js';
import type {
  DownloadNotice,
  WorkbenchNotificationService
} from './workbench-notification-service.js';
import { createUuid } from '../util/uuid.js';
import { ApiError } from '../util/api-error.js';
import { errorMessage } from '../util/error-presentation.js';

interface Progress {
  receivedBytes: number;
  size: number | null;
}
export interface TransferOptions {
  name: string;
  size?: number | undefined;
  sharePreview?: symbol | undefined;
}
export interface DownloadTask extends Progress {
  id: string;
  key: string;
  name: string;
  controller: AbortController;
  status: 'running' | 'failed';
  error?: string;
  retry: () => Promise<unknown>;
}
// Only live controls are page-owned. The notification service owns previews and result history.
export const downloads = shallowRef<DownloadTask[]>([]);
const mobile = ref(false);
let record: ((task: DownloadNotice) => void) | undefined;
export function failTransfer(task: DownloadTask, error: unknown) {
  task.status = 'failed';
  task.error =
    error instanceof ApiError ? errorMessage(error) : translate('filePreview.downloadInterrupted');
  record?.(task);
}
export function activeUpload(task: WorkspaceUploadTask) {
  return task.status === 'UPLOADING' || task.status === 'QUEUED';
}
export function mountFileTransfers(
  account: Readonly<Ref<string>>,
  viewport: Readonly<Ref<boolean>>,
  service: Pick<WorkbenchNotificationService, 'recordDownload' | 'notifications'>
) {
  watch(
    account,
    (owner) => {
      clearTransfers();
      record = owner ? service.recordDownload : undefined;
    },
    { immediate: true, flush: 'sync' }
  );
  watch(
    [account, viewport],
    ([owner, narrow]) => {
      mobile.value = !!owner && narrow;
    },
    { immediate: true, flush: 'sync' }
  );
  // The notification lifetime also bounds the retry closure, never the active stream.
  watch(service.notifications, (rows) => {
    for (const task of downloads.value) {
      if (task.status === 'failed' && !rows.some((row) => row.id === task.id)) detach(task);
    }
  });
  onScopeDispose(() => {
    record = undefined;
    clearTransfers();
    mobile.value = false;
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
// Keep reservations separate from rows: standalone windows have no activity center.
const activeDownloads = new Map<string, AbortController>();
export function isDownloading(key: string) {
  const current = activeDownloads.get(key);
  return !!current && !current.signal.aborted;
}
export function reserveDownload(key: string, task?: DownloadTask) {
  const controller = task?.controller ?? new AbortController();
  activeDownloads.set(key, controller);
  const current = () => activeDownloads.get(key) === controller;
  return {
    current,
    signal: controller.signal,
    stop() {
      if (current()) activeDownloads.delete(key);
    }
  };
}
function detach(task: DownloadTask) {
  downloads.value = downloads.value.filter((t) => t !== task);
}
export function dismissTransfer(task: DownloadTask) {
  if (!downloads.value.includes(task)) return;
  detach(task);
  if (task.status === 'running') task.controller.abort();
  record?.({ id: task.id, name: task.name, status: 'cancelled' });
}
export function clearTransfers() {
  clearFileShares();
  for (const controller of activeDownloads.values()) controller.abort();
  activeDownloads.clear();
  downloads.value = [];
}
export function beginTransfer(key: string, options: TransferOptions, retry: DownloadTask['retry']) {
  if (!record) return;
  const previous = downloads.value.find((t) => t.key === key);
  if (previous) detach(previous);
  const task: DownloadTask = shallowReactive<DownloadTask>({
    id: previous?.id ?? 'download:' + createUuid(),
    key,
    name: options.name,
    size: null,
    receivedBytes: 0,
    controller: new AbortController(),
    status: 'running',
    async retry() {
      if (task.status === 'failed' && downloads.value.includes(task)) return retry();
    }
  });
  downloads.value = [task, ...downloads.value];
  record(task);
  return task;
}
export function finishTransfer(task: DownloadTask) {
  detach(task);
  record?.({ id: task.id, name: task.name, status: 'done' });
}
export function canShareFile(path: string, size?: number) {
  return mobile.value && fileShareData(path, undefined, size) !== undefined;
}
