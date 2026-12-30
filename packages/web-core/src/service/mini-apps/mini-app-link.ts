import { translate as t } from '../locale-preference-service.js';
import { showMessage } from '../message-feedback-service.js';
import { miniAppUrl, type MiniAppSummary } from './mini-app-catalog-service.js';

// Copy the published entry, never a share grant or a running frame URL.
export async function copyMiniAppLink(app: MiniAppSummary) {
  try {
    await navigator.clipboard.writeText(new URL(miniAppUrl(app), location.origin).href);
    showMessage(t('miniApps.appLinkCopied'), 'info');
  } catch {
    showMessage(t('miniApps.appLinkCopyFailed'), 'error');
  }
}
