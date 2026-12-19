import { MarMessageBox } from './message-box-service.js';
import { translate } from './locale-preference-service.js';

export async function confirmDiscardFileDraft(): Promise<boolean> {
  try {
    await MarMessageBox.confirm(
      translate('fileEditor.unsavedMessage'),
      translate('fileEditor.unsavedTitle'),
      { type: 'danger', confirmButtonText: translate('fileEditor.discardChanges') }
    );
    return true;
  } catch {
    return false;
  }
}
