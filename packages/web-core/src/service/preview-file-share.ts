import { shallowRef, shallowReactive } from 'vue';
import type { Transfer } from './file-download-action.js';
import { fileShareData } from '../util/file-share.js';
import {
  readWorkspaceFileObjectUrl,
  revokeWorkspaceDirectObjectUrl,
  stagedFile
} from './workspace-direct-object-url-service.js';
import { translate } from './locale-preference-service.js';
import { showMessage } from './message-feedback-service.js';

// Only the initiating preview may resume a share whose user activation expired.
interface PreviewShare {
  preview: symbol;
  controller: AbortController;
  name: string;
  receivedBytes: number;
  size: number | null;
  url?: string;
  phase: 'preparing' | 'ready' | 'sharing';
}
export const previewShare = shallowRef<PreviewShare>();
let sheet: symbol | undefined;
export function cancelPreviewShare(preview?: symbol) {
  const current = previewShare.value;
  if (!current || (preview !== undefined && current.preview !== preview)) return;
  previewShare.value = undefined;
  current.controller.abort();
  if (current.url) revokeWorkspaceDirectObjectUrl(current.url);
}
export function clearFileShares() {
  sheet = undefined;
  cancelPreviewShare();
}
function unavailable() {
  showMessage(translate('activityCenter.shareUnavailable'), 'info');
}
export function sharePreviewFile(url: string | undefined, path: string) {
  const file = url && stagedFile(url);
  if (!file) return false;
  if (!sheet) {
    cancelPreviewShare();
    void openSheet(file, path);
  }
  return true;
}
async function openSheet(file: Blob, name: string, task?: PreviewShare, automatic = false) {
  const data = fileShareData(name, file);
  if (!data) {
    if (task) cancelPreviewShare(task.preview);
    unavailable();
    return;
  }
  // A delayed file read can outlive the tap. Keep the file only for this modal's explicit action.
  if (automatic && navigator.userActivation?.isActive === false) return;
  const owner = Symbol();
  sheet = owner;
  if (task) task.phase = 'sharing';
  try {
    await navigator.share(data);
  } catch (error) {
    if (sheet !== owner || (task && previewShare.value !== task)) return;
    if (task && automatic && error instanceof DOMException && error.name === 'NotAllowedError') {
      task.phase = 'ready';
      return;
    }
    if (!(error instanceof DOMException && error.name === 'AbortError'))
      showMessage(translate('activityCenter.shareUnavailable'), 'error');
  } finally {
    if (sheet === owner) sheet = undefined;
    if (task && previewShare.value === task && task.phase === 'sharing')
      cancelPreviewShare(task.preview);
  }
}
export async function resumePreviewShare(automatic = false) {
  const task = previewShare.value;
  if (!task || task.phase !== 'ready' || sheet) return;
  const file = task.url && stagedFile(task.url);
  if (!file) {
    cancelPreviewShare(task.preview);
    unavailable();
    return;
  }
  return openSheet(file, task.name, task, automatic);
}
export async function shareFromPreview(preview: symbol, name: string, transfer: Transfer) {
  if (sheet || previewShare.value) return 'DUPLICATE' as const;
  const task: PreviewShare = shallowReactive({
    preview,
    name,
    size: null,
    receivedBytes: 0,
    phase: 'preparing',
    controller: new AbortController()
  });
  previewShare.value = task;
  const { signal } = task.controller;
  try {
    const result = await transfer(async (input) => {
      signal.throwIfAborted();
      task.name = input.fileName;
      task.size = input.size;
      // Native media previews can omit the size. Reject unsupported originals before staging.
      if (!fileShareData(task.name, undefined, task.size)) {
        cancelPreviewShare(preview);
        unavailable();
        return 'CANCELLED';
      }
      const url = await readWorkspaceFileObjectUrl(task.name, signal, (sink) =>
        input.download(
          {
            ...sink,
            async write(bytes) {
              await sink.write(bytes);
              task.receivedBytes += bytes.byteLength;
            }
          },
          signal
        )
      );
      if (signal.aborted) {
        revokeWorkspaceDirectObjectUrl(url);
        return 'CANCELLED';
      }
      task.url = url;
      return 'COMPLETED';
    }, signal);
    if (signal.aborted) return 'CANCELLED' as const;
    if (result === 'CANCELLED') {
      cancelPreviewShare(preview);
      return result;
    }
    task.phase = 'ready';

    await resumePreviewShare(true);
    return result;
  } catch {
    if (signal.aborted) return 'CANCELLED' as const;
    cancelPreviewShare(preview);
    showMessage(translate('activityCenter.shareUnavailable'), 'error');
    return 'FAILED' as const;
  }
}
