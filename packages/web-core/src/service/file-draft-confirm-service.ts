import { MarMessageBox } from './message-box-service.js';
import { translate } from './locale-preference-service.js';

export async function confirmDiscardFileDraft(signal: AbortSignal): Promise<boolean> {
  try {
    await MarMessageBox.confirm(
      translate('fileEditor.unsavedMessage'),
      translate('fileEditor.unsavedTitle'),
      { signal, type: 'danger', confirmButtonText: translate('fileEditor.discardChanges') }
    );
    return true;
  } catch {
    return false;
  }
}
