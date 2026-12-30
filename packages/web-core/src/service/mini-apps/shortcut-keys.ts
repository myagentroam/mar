import {
  activityToggleKeys,
  workspaceKeys,
  fileKeys,
  quickOpenKeys
} from '../console-shortcut-keys.js';
import type { ConsoleShortcutKey } from '../console-keyboard-shortcut-service.js';
import { translate as t } from '../locale-preference-service.js';

// A deliberately small common alphabet avoids layout-dependent punctuation and bare typing.
export function parseChord(value: string): ConsoleShortcutKey | undefined {
  if (!/^(Ctrl\+Alt\+(Shift\+)?|Ctrl\+Shift\+|Alt\+Shift\+)[A-Z0-9]$/.test(value)) return;
  return {
    key: value.slice(-1).toLowerCase(),
    ...(/[0-9]$/.test(value) ? { code: 'Digit' + value.slice(-1) } : {}),
    ctrl: value.includes('Ctrl+'),
    alt: value.includes('Alt+'),
    shift: value.includes('Shift+')
  };
}
export function chord(e: KeyboardEvent) {
  if (e.repeat || e.metaKey || e.isComposing || e.keyCode === 229 || e.getModifierState('AltGraph'))
    return;
  const value =
    (e.ctrlKey ? 'Ctrl+' : '') +
    (e.altKey ? 'Alt+' : '') +
    (e.shiftKey ? 'Shift+' : '') +
    // Shift changes the printed symbol but not the number-row virtual key.
    (/^Digit[0-9]$/.test(e.code) ? e.code.slice(-1) : e.key.toUpperCase());
  return parseChord(value) ? value : undefined;
}
export function conflict(value: string) {
  const key = parseChord(value);
  if (!key) return t('keyboardShortcuts.invalid');
  const matches = (keys: readonly ConsoleShortcutKey[]) =>
    keys.some(
      (k) =>
        !k.meta &&
        !!k.ctrl === key.ctrl &&
        !!k.alt === key.alt &&
        !!k.shift === key.shift &&
        (k.key.toLowerCase() === key.key || k.code === 'Key' + value.slice(-1))
    );
  if (value === 'Ctrl+Alt+V') return t('keyboardShortcuts.pasteAttachment');
  if (matches(quickOpenKeys)) return t('keyboardShortcuts.quickOpenWorkspaceFile');
  if (matches(activityToggleKeys)) return t('keyboardShortcuts.openRecentSessions');
  if (matches(workspaceKeys.preview)) return t('keyboardShortcuts.openMarkdownPreview');
  if (matches(workspaceKeys.search)) return t('keyboardShortcuts.searchWorkspaceContent');
  if (matches(workspaceKeys.sessionHistorySearch))
    return t('keyboardShortcuts.searchWorkspaceSessionHistory');
  if (matches(workspaceKeys.changes)) return t('keyboardShortcuts.openGitChanges');
  if (matches(workspaceKeys.close)) return t('keyboardShortcuts.closeAllWorkspaceTabs');
  if ([...Object.values(workspaceKeys), ...Object.values(fileKeys)].some(matches))
    return t('shortcutGroups.workspace');
  return '';
}
