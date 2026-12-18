import { consoleKeyboardShortcutService } from './console-keyboard-shortcut-service.js';
import { composerModelKeys, composerSendKeys, composerStopKeys } from './console-shortcut-keys.js';
import type { ComposerDeliveryIntent } from '../model/workbench.js';

/** Product commands shared by each independently targeted composer instance. */
export function registerComposerShortcuts(options: {
  readonly owner: () => Element | undefined;
  readonly canSend: () => boolean;
  readonly canStop: () => boolean;
  readonly send: (intent: ComposerDeliveryIntent) => void;
  readonly stop: () => void;
}): () => void {
  const unregister = [
    consoleKeyboardShortcutService.registerRegion({
      scope: 'pane',
      root: options.owner,
      blocksOtherScopes: false
    }),
    consoleKeyboardShortcutService.register({
      command: 'composer.send',
      scope: 'pane',
      priority: 100,
      owner: options.owner,
      keys: composerSendKeys,
      when: options.canSend,
      execute: (event) => {
        options.send(event.ctrlKey ? 'REPLACE_CURRENT' : 'SEND');
        return 'HANDLED';
      }
    }),
    consoleKeyboardShortcutService.register({
      command: 'composer.stop',
      scope: 'pane',
      priority: 100,
      owner: options.owner,
      keys: composerStopKeys,
      when: options.canStop,
      execute: () => {
        options.stop();
        return 'HANDLED';
      }
    })
  ];
  return () => {
    for (const release of unregister) release();
  };
}

export function registerComposerModelShortcut(
  owner: () => Element | undefined,
  openModelMenu: () => boolean
): () => void {
  return consoleKeyboardShortcutService.register({
    command: 'composer.openModelMenu',
    scope: 'pane',
    priority: 100,
    owner,
    keys: composerModelKeys,
    when: () => true,
    execute: () => (openModelMenu() ? 'HANDLED' : 'IGNORED')
  });
}

export function composerHistoryDirection(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    !event.altKey ||
    event.shiftKey ||
    event.ctrlKey ||
    event.metaKey
  )
    return undefined;
  if (event.key === 'ArrowUp') return 'older';
  if (event.key === 'ArrowDown') return 'newer';
  return undefined;
}
