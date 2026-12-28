import { workspaceTargetRef } from './support/workspace-fixture.js';
import { nextTick, ref, type Ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchPageInteractionService } from '../../src/service/workbench-page-interaction-service.js';
import {
  consoleKeyboardShortcutService,
  createConsoleKeyboardShortcutService
} from '../../src/service/console-keyboard-shortcut-service.js';
import type { WorkspaceFileWorkbenchHandle } from '../../src/model/workspace-file-workbench.js';
import type { NodeSummary, WorkspaceTab } from '../../src/model/workbench.js';

function dispatch(
  service: ReturnType<typeof createWorkbenchPageInteractionService>,
  event: KeyboardEvent
) {
  for (const binding of service.workspaceShortcuts)
    if (consoleKeyboardShortcutService.invoke(binding, event) === 'HANDLED') return 'HANDLED';
  return 'IGNORED';
}

function fixture(canQuickOpen = true) {
  const view = ref<'nodes' | 'settings' | 'conversations'>('nodes');
  const workspaceTabs = ref<WorkspaceTab[]>([
    {
      id: 'node-1:workspace-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      label: 'One',
      lastActiveAt: 1
    },
    {
      id: 'node-1:workspace-2',
      nodeId: 'node-1',
      workspaceId: 'workspace-2',
      label: 'Two',
      lastActiveAt: 2
    },
    {
      id: 'node-2:workspace-3',
      nodeId: 'node-2',
      workspaceId: 'workspace-3',
      label: 'Three',
      lastActiveAt: 3
    }
  ]);
  const activeWorkspaceTabId = ref<string | undefined>('node-1:workspace-1');
  const activateWorkspaceTab = vi.fn(async () => undefined);
  const closeWorkspaceTab = vi.fn();
  const closeUnpinnedWorkspaceTabs = vi.fn();
  const openNewSessionComposer = vi.fn();
  const openFile = vi.fn(async () => undefined);
  const openWorkspaceFileExternal = vi.fn();
  const openAttachmentImage = vi.fn(async () => undefined);
  const openHtml = vi.fn();
  const openHtmlExternal = vi.fn();
  const sessionHistorySearchReady = ref(true);
  const showAsideTool = vi.fn();
  const workspaceFileWorkbench = ref<WorkspaceFileWorkbenchHandle | null>({
    openCurrentRenderedPreview: vi.fn(() => false),
    downloadFile: vi.fn(async () => undefined)
  });
  const notice = vi.fn();
  const selectedWorkspaceId = ref<string | undefined>('workspace-1');
  const nodeReady = ref(true);
  const nodes = ref([{ id: 'node-1', connected: true, disabled: false }]) as unknown as Ref<
    NodeSummary[]
  >;
  const service = createWorkbenchPageInteractionService({
    view,
    canQuickOpen: () => canQuickOpen,
    workspaceStartupReady: ref(true),
    nodes,
    workspaceTabs,
    activeWorkspaceTabId,
    activateWorkspaceTab,
    closeWorkspaceTab,
    closeUnpinnedWorkspaceTabs,
    workspaceTarget: workspaceTargetRef(ref('node-1'), selectedWorkspaceId),
    selectedWorkspace: ref({
      path: '/workspace',
      kind: 'GIT_WORKSPACE'
    }) as never,
    nodeReady,
    openNewSessionComposer,
    filesReady: ref(true),
    contentSearchReady: ref(true),
    sessionHistorySearchReady,
    terminalReady: ref(true),
    workspaceFileWorkbench,
    openWorkspaceFileExternal,
    fileWorkbench: {
      openFile,
      openMarkdownHeading: vi.fn(),
      openTab: vi.fn(async () => {})
    },
    showAsideTool,
    openAttachmentImage,
    openHtml,
    openHtmlExternal,
    toggleTerminal: vi.fn(),
    sessionActivityClockNow: ref(0),
    notice,
    formatSessionTime: (value: number) => String(value)
  });
  return {
    service,
    nodes,
    quickOpenVisible: service.quickOpenVisible,
    view,
    workspaceTabs,
    activeWorkspaceTabId,
    activateWorkspaceTab,
    closeWorkspaceTab,
    closeUnpinnedWorkspaceTabs,
    openNewSessionComposer,
    selectedWorkspaceId,
    nodeReady,
    workspaceFileWorkbench,
    notice,
    openFile,
    openWorkspaceFileExternal,
    openAttachmentImage,
    openHtml,
    openHtmlExternal,
    sessionHistorySearchReady,
    showAsideTool
  };
}

describe('Workbench page file interaction', () => {
  it('opens session history Search with Ctrl+Shift+H only when the capability is ready', () => {
    const f = fixture();
    const event = { key: 'h', ctrlKey: true, shiftKey: true } as KeyboardEvent;

    expect(dispatch(f.service, event)).toBe('HANDLED');
    expect(f.showAsideTool).toHaveBeenCalledWith('search', 'session-history');

    f.showAsideTool.mockClear();
    f.sessionHistorySearchReady.value = false;
    expect(dispatch(f.service, event)).toBe('IGNORED');
    expect(f.showAsideTool).not.toHaveBeenCalled();
  });

  it.each([
    'report.pdf',
    'a.md',
    'song.mp3',
    'sheet.xlsx',
    'picture.png',
    'slides.pptx',
    'index.ts'
  ])('opens %s in the same file surface locally or in its companion window', (path) => {
    const state = fixture();
    state.service.openAgentWorkspaceFile('/workspace/' + path);
    expect(state.openFile).toHaveBeenCalledWith(path, undefined, undefined, 'main');
    expect(state.openWorkspaceFileExternal).not.toHaveBeenCalled();
    state.service.openAgentWorkspaceFile('/workspace/' + path, undefined, undefined, true);
    expect(state.openWorkspaceFileExternal).toHaveBeenCalledWith(path, undefined, undefined);
    expect(state.openFile).toHaveBeenCalledTimes(1);
  });
  it.each(['src/index.ts', 'notes.txt', 'data.json', 'bundle.zip', 'page.html', 'readme.md'])(
    'keeps source navigation for %s',
    (path) => {
      const state = fixture();
      const line = path.endsWith('.html') || path.endsWith('.md') ? 4 : undefined;
      state.service.openAgentWorkspaceFile(path, line);
      expect(state.openFile).toHaveBeenCalledWith(path, line, undefined, 'main');
      expect(state.openHtml).not.toHaveBeenCalled();
    }
  );
  it('routes only current-workspace conversation HTML to rendered preview', () => {
    const state = fixture();
    state.service.openAgentWorkspaceFile('/workspace/site/index.HTML');
    state.service.openAgentWorkspaceFile('site/next.htm', undefined, undefined, true);
    expect(state.openHtml).toHaveBeenCalledWith('site/index.HTML');
    expect(state.openHtmlExternal).toHaveBeenCalledWith('site/next.htm');
    state.service.openAgentWorkspaceFile('/outside/file.html');
    expect(state.openFile).toHaveBeenCalledWith('/outside/file.html', undefined, undefined, 'main');
    state.service.openQuickWorkspaceFile('site/index.html');
    expect(state.openFile).toHaveBeenCalledWith('site/index.html', undefined, undefined, 'main');
  });
  it('opens image attachments in the shared dialog but preserves file and modified-click navigation', () => {
    const state = fixture();
    const image = {
      name: 'photo.png',
      mime: 'image/png',
      path: '.mar/temp-files/session/photo.png'
    };
    state.service.openAgentWorkspaceFile(image.path, undefined, undefined, false, image);
    expect(state.openAttachmentImage).toHaveBeenCalledWith(image);
    expect(state.openFile).not.toHaveBeenCalled();
    state.service.openAgentWorkspaceFile(image.path, undefined, undefined, true, image);
    expect(state.openWorkspaceFileExternal).toHaveBeenCalled();
    expect(state.openAttachmentImage).toHaveBeenCalledTimes(1);
    state.service.openAgentWorkspaceFile('src/main.ts');
    expect(state.openFile).toHaveBeenCalledWith('src/main.ts', undefined, undefined, 'main');
  });
  it.each([
    '.mar/temp-files/run/report.html',
    'mar-attachment://00000000-0000-4000-8000-000000000000/report.html'
  ])('sends private HTML through the validated file preview (%s)', (path) => {
    const state = fixture();
    state.service.openAgentWorkspaceFile(path);
    expect(state.openHtml).not.toHaveBeenCalled();
    expect(state.openFile).toHaveBeenCalledWith(path, undefined, undefined, 'main');
  });
  beforeEach(() => {
    vi.stubGlobal('Element', class {});
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('document', { activeElement: null });
  });
  const releaseRegions: (() => void)[] = [];
  afterEach(() => {
    for (const release of releaseRegions.splice(0)) release();
    vi.unstubAllGlobals();
  });

  function focusedTarget(...selectors: string[]) {
    class Target {
      readonly nodeType = 1;
      closest(pattern: string) {
        return pattern.split(',').some((selector) => selectors.includes(selector.trim()))
          ? this
          : null;
      }
    }
    vi.stubGlobal('Element', Target);
    const target = new Target();
    const scopes = [
      ...(selectors.includes('.composer-host') ? ['pane' as const] : []),
      ...(selectors.includes('.terminal-dock') ? ['terminal' as const] : []),
      ...(selectors.some((value) =>
        ['.mar-ui-dialog-overlay', '.mar-ui-popup', '.mar-ui-popup__content'].includes(value)
      )
        ? ['overlay' as const]
        : [])
    ];
    for (const scope of scopes)
      releaseRegions.push(
        consoleKeyboardShortcutService.registerRegion({
          scope,
          blocksOtherScopes: scope !== 'pane',
          root: () =>
            ({ contains: (node: Node) => node === (target as unknown as Node) }) as Element
        })
      );
    return target;
  }

  it.each([false, true])('cycles visible tabs with Ctrl+Tab (reverse: %s)', (shiftKey) => {
    const f = fixture();
    expect(dispatch(f.service, { key: 'Tab', ctrlKey: true, shiftKey } as KeyboardEvent)).toBe(
      'HANDLED'
    );
    expect(f.activateWorkspaceTab).toHaveBeenLastCalledWith(
      f.workspaceTabs.value[shiftKey ? 2 : 1]
    );
    f.activeWorkspaceTabId.value = 'node-2:workspace-3';
    expect(
      dispatch(f.service, { key: 'Tab', ctrlKey: true, shiftKey: false } as KeyboardEvent)
    ).toBe('HANDLED');
    expect(f.activateWorkspaceTab).toHaveBeenLastCalledWith(f.workspaceTabs.value[0]);
  });

  it('blocks background workspace shortcuts only while a modal is visible', () => {
    const f = fixture();
    let visible = true;
    vi.stubGlobal('document', {
      activeElement: null,
      querySelectorAll: () => [{ getClientRects: () => (visible ? [{}] : []) }]
    });
    const shortcuts = createConsoleKeyboardShortcutService();
    for (const binding of f.service.workspaceShortcuts) shortcuts.register(binding);
    const event = {
      key: 'n',
      ctrlKey: true,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    } as unknown as KeyboardEvent;
    shortcuts.handle(event);
    expect(f.openNewSessionComposer).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    visible = false;
    shortcuts.handle(event);
    expect(f.openNewSessionComposer).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it('blocks global and background overlay commands while allowing the top modal owner', () => {
    const modalOwner = { nodeType: 1, contains: () => true } as unknown as Element;
    let visible = true;
    vi.stubGlobal('document', {
      activeElement: null,
      querySelectorAll: () => [
        {
          getClientRects: () => (visible ? [{}] : []),
          contains: (element: Element) => element === modalOwner
        }
      ]
    });
    const shortcuts = createConsoleKeyboardShortcutService();
    const background = vi.fn(() => 'HANDLED' as const);
    const local = vi.fn(() => 'HANDLED' as const);
    shortcuts.register({
      command: 'activity',
      scope: 'global',
      priority: 10,
      keys: [{ key: 'e', ctrl: true, shift: true }],
      when: () => true,
      execute: background
    });
    shortcuts.register({
      command: 'popover',
      scope: 'overlay',
      priority: 10,
      keys: [{ key: 'Escape' }],
      when: () => true,
      execute: background
    });
    shortcuts.register({
      command: 'modal',
      scope: 'pane',
      priority: 20,
      owner: () => modalOwner,
      keys: [{ key: 'Enter' }],
      when: () => true,
      execute: local
    });
    const event = (key: string, extra = {}) =>
      ({
        key,
        ...extra,
        target: modalOwner,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn()
      }) as unknown as KeyboardEvent;
    shortcuts.handle(event('e', { ctrlKey: true, shiftKey: true }));
    shortcuts.handle(event('Escape'));
    shortcuts.handle(event('Enter'));
    expect(background).not.toHaveBeenCalled();
    expect(local).toHaveBeenCalledOnce();
    visible = false;
    shortcuts.handle(event('e', { ctrlKey: true, shiftKey: true }));
    expect(background).toHaveBeenCalledOnce();
  });

  it.each([
    { key: 'ArrowLeft', altKey: true, index: 2 },
    { key: 'ArrowRight', altKey: true, index: 1 },
    { key: 'Tab', ctrlKey: true, index: 1 },
    { key: 'Tab', ctrlKey: true, shiftKey: true, index: 2 },
    { key: '2', code: 'Digit2', ctrlKey: true, index: 1 },
    { key: 'n', code: 'KeyN', altKey: true, action: 'new' },
    { key: 'n', code: 'KeyN', ctrlKey: true, action: 'new' },
    { key: 'w', ctrlKey: true, action: 'close' },
    { key: 'w', altKey: true, action: 'close' },
    { key: 'w', ctrlKey: true, shiftKey: true, action: 'closeAll' },
    { key: 'w', altKey: true, shiftKey: true, action: 'closeAll' }
  ])('handles Workspace shortcuts in Composer: $key $action', (shortcut) => {
    const f = fixture();
    const target = focusedTarget('textarea', '.composer-host');
    const shortcuts = createConsoleKeyboardShortcutService();
    for (const binding of f.service.workspaceShortcuts) shortcuts.register(binding);
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    shortcuts.handle({
      ...shortcut,
      target,
      preventDefault,
      stopPropagation
    } as unknown as KeyboardEvent);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    if ('index' in shortcut)
      expect(f.activateWorkspaceTab).toHaveBeenCalledWith(f.workspaceTabs.value[shortcut.index!]);
    if (shortcut.action === 'new') expect(f.openNewSessionComposer).toHaveBeenCalledOnce();
    if (shortcut.action === 'close')
      expect(f.closeWorkspaceTab).toHaveBeenCalledWith(f.workspaceTabs.value[0]);
    if (shortcut.action === 'closeAll') expect(f.closeUnpinnedWorkspaceTabs).toHaveBeenCalledOnce();
  });

  it.each([false, true])('consumes pinned Composer close shortcuts (bulk: %s)', (shiftKey) => {
    const f = fixture();
    f.workspaceTabs.value = [{ ...f.workspaceTabs.value[0]!, pinned: true }];
    const target = focusedTarget('textarea', '.composer-host');
    for (const modifier of [{ ctrlKey: true }, { altKey: true }]) {
      for (const repeat of [false, true]) {
        expect(
          dispatch(f.service, {
            key: 'w',
            ...modifier,
            shiftKey,
            repeat,
            target
          } as unknown as KeyboardEvent)
        ).toBe('HANDLED');
      }
    }
    expect(f.closeWorkspaceTab).not.toHaveBeenCalled();
    expect(f.closeUnpinnedWorkspaceTabs).toHaveBeenCalledTimes(shiftKey ? 2 : 0);
  });

  it.each([false, true])(
    'consumes single-tab and repeated Ctrl+Tab in Composer (pinned: %s)',
    (pinned) => {
      const f = fixture();
      const target = focusedTarget('textarea', '.composer-host');
      for (const tabs of [f.workspaceTabs.value, [{ ...f.workspaceTabs.value[0]!, pinned }]]) {
        f.workspaceTabs.value = tabs;
        for (const shiftKey of [false, true]) {
          const shortcuts = createConsoleKeyboardShortcutService();
          for (const binding of f.service.workspaceShortcuts) shortcuts.register(binding);
          const preventDefault = vi.fn();
          shortcuts.handle({
            key: 'Tab',
            ctrlKey: true,
            shiftKey,
            repeat: tabs.length > 1,
            target,
            preventDefault,
            stopPropagation: vi.fn()
          } as unknown as KeyboardEvent);
          expect(preventDefault).toHaveBeenCalledOnce();
        }
      }
      expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
    }
  );

  it.each([
    '.terminal-dock',
    '.mar-ui-dialog-overlay',
    '.mar-ui-popup',
    '.mar-ui-popup__content',
    '[role="dialog"]'
  ])('keeps %s ownership even inside Composer', (selector) => {
    const f = fixture();
    const target = focusedTarget('textarea', '.composer-host', selector);
    for (const shortcut of [
      { key: 'w', ctrlKey: true },
      { key: 'Tab', ctrlKey: true },
      { key: '2', ctrlKey: true },
      { key: 'ArrowRight', altKey: true },
      { key: 'n', altKey: true },
      { key: 'n', ctrlKey: true }
    ]) {
      expect(dispatch(f.service, { ...shortcut, target } as unknown as KeyboardEvent)).toBe(
        'IGNORED'
      );
    }
    expect(f.closeWorkspaceTab).not.toHaveBeenCalled();
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
    expect(f.openNewSessionComposer).not.toHaveBeenCalled();
  });

  it('does not repurpose native Tab or unavailable Ctrl+Tab shortcuts', () => {
    const f = fixture();
    for (const extra of [
      { ctrlKey: false },
      { altKey: true },
      { metaKey: true },
      { isComposing: true },
      { keyCode: 229 },
      { defaultPrevented: true }
    ]) {
      expect(
        dispatch(f.service, {
          key: 'Tab',
          ctrlKey: true,
          ...extra
        } as unknown as KeyboardEvent)
      ).toBe('IGNORED');
    }
    f.service.showQuickOpen();
    expect(dispatch(f.service, { key: 'Tab', ctrlKey: true } as KeyboardEvent)).toBe('IGNORED');
    f.service.closeQuickOpen();
    f.activeWorkspaceTabId.value = undefined;
    expect(dispatch(f.service, { key: 'Tab', ctrlKey: true } as KeyboardEvent)).toBe('IGNORED');
    f.activeWorkspaceTabId.value = 'node-1:workspace-1';
    f.workspaceTabs.value = [];
    expect(dispatch(f.service, { key: 'Tab', ctrlKey: true } as KeyboardEvent)).toBe('IGNORED');
    f.view.value = 'settings';
    expect(dispatch(f.service, { key: 'Tab', ctrlKey: true } as KeyboardEvent)).toBe('IGNORED');
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it('cycles through Workspace tabs with Alt+Arrow using their visible order and wraparound', () => {
    const f = fixture();
    const event = {
      key: 'ArrowLeft',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: true,
      isComposing: false,
      keyCode: 37
    } as KeyboardEvent;
    expect(dispatch(f.service, event)).toBe('HANDLED');
    expect(f.activateWorkspaceTab).toHaveBeenLastCalledWith(f.workspaceTabs.value[2]);
    f.activeWorkspaceTabId.value = 'node-2:workspace-3';
    expect(dispatch(f.service, { ...event, key: 'ArrowRight' } as KeyboardEvent)).toBe('HANDLED');
    expect(f.activateWorkspaceTab).toHaveBeenLastCalledWith(f.workspaceTabs.value[0]);
  });

  it.each([
    ['ArrowLeft', false],
    ['ArrowRight', false],
    ['ArrowLeft', true],
    ['ArrowRight', true]
  ] as const)('consumes %s with a single tab (pinned: %s) without reactivation', (key, pinned) => {
    const f = fixture();
    f.workspaceTabs.value = [{ ...f.workspaceTabs.value[0]!, pinned }];
    const shortcuts = createConsoleKeyboardShortcutService();
    for (const binding of f.service.workspaceShortcuts) shortcuts.register(binding);
    for (const repeat of [false, true]) {
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      shortcuts.handle({
        key,
        altKey: true,
        repeat,
        preventDefault,
        stopPropagation
      } as unknown as KeyboardEvent);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(stopPropagation).toHaveBeenCalledOnce();
    }
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it.each(['ArrowLeft', 'ArrowRight'])('consumes repeated %s without cycling tabs again', (key) => {
    const f = fixture();
    expect(dispatch(f.service, { key, altKey: true, repeat: true } as KeyboardEvent)).toBe(
      'HANDLED'
    );
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it.each([
    ['n', 'KeyN'],
    ['1', 'Digit1']
  ])('keeps repeated Alt+%s outside the arrow shortcut handling', (key, code) => {
    const f = fixture();
    expect(dispatch(f.service, { key, code, altKey: true, repeat: true } as KeyboardEvent)).toBe(
      'IGNORED'
    );
    expect(f.openNewSessionComposer).not.toHaveBeenCalled();
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it('activates Workspace tabs by one-based Ctrl+number shortcuts, leaving zero to native zoom', () => {
    const f = fixture();
    const event = {
      shiftKey: false,
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      isComposing: false
    };

    expect(dispatch(f.service, { ...event, key: '2' } as KeyboardEvent)).toBe('HANDLED');
    expect(f.activateWorkspaceTab).toHaveBeenLastCalledWith(f.workspaceTabs.value[1]);
    expect(dispatch(f.service, { ...event, code: 'Digit1', key: '¡' } as KeyboardEvent)).toBe(
      'HANDLED'
    );
    expect(f.activateWorkspaceTab).toHaveBeenLastCalledWith(f.workspaceTabs.value[0]);
    expect(dispatch(f.service, { ...event, key: '4' } as KeyboardEvent)).toBe('IGNORED');
    expect(dispatch(f.service, { ...event, key: '0' } as KeyboardEvent)).toBe('IGNORED');
    f.workspaceTabs.value = Array.from({ length: 10 }, (_, index) => ({
      ...f.workspaceTabs.value[0]!,
      id: `node-1:workspace-${index + 1}`,
      workspaceId: `workspace-${index + 1}`
    }));
    expect(dispatch(f.service, { ...event, code: 'Digit0', key: '0' } as KeyboardEvent)).toBe(
      'IGNORED'
    );
    expect(dispatch(f.service, { ...event, code: 'Digit9', key: '9' } as KeyboardEvent)).toBe(
      'HANDLED'
    );
    expect(f.activateWorkspaceTab).toHaveBeenLastCalledWith(f.workspaceTabs.value[8]);
  });

  it.each([
    { shiftKey: true },
    { altKey: true },
    { metaKey: true },
    { isComposing: true },
    { keyCode: 229 },
    { defaultPrevented: true }
  ])('does not select a numbered tab for an excluded Ctrl+number event: %j', (extra) => {
    const f = fixture();
    expect(
      dispatch(f.service, { key: '2', ctrlKey: true, ...extra } as unknown as KeyboardEvent)
    ).toBe('IGNORED');
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it('consumes repeated Ctrl+number without reactivating an existing tab', () => {
    const f = fixture();
    expect(dispatch(f.service, { key: '2', ctrlKey: true, repeat: true } as KeyboardEvent)).toBe(
      'HANDLED'
    );
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
    expect(dispatch(f.service, { key: '0', ctrlKey: true, repeat: true } as KeyboardEvent)).toBe(
      'IGNORED'
    );
  });

  it.each(['input', 'textarea', 'select', '[contenteditable]:not([contenteditable="false"])'])(
    'preserves %s behavior for Ctrl+number outside Composer',
    (selector) => {
      const f = fixture();
      const target = focusedTarget(selector);
      expect(
        dispatch(f.service, { key: '2', ctrlKey: true, target } as unknown as KeyboardEvent)
      ).toBe('IGNORED');
      expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
    }
  );

  it('no longer selects numbered Workspace tabs with Alt+number', () => {
    const f = fixture();
    expect(dispatch(f.service, { key: '2', altKey: true } as KeyboardEvent)).toBe('IGNORED');
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it.each(['altKey', 'ctrlKey'] as const)(
    'opens a new session with %s+N when the active Workspace is ready',
    (modifier) => {
      const f = fixture();

      expect(
        dispatch(f.service, {
          code: 'KeyN',
          key: 'ñ',
          shiftKey: false,
          metaKey: false,
          [modifier]: true,
          isComposing: false
        } as unknown as KeyboardEvent)
      ).toBe('HANDLED');
      expect(f.openNewSessionComposer).toHaveBeenCalledOnce();

      f.nodeReady.value = false;
      expect(
        dispatch(f.service, {
          code: 'KeyN',
          key: 'n',
          [modifier]: true
        } as unknown as KeyboardEvent)
      ).toBe('IGNORED');
      expect(f.openNewSessionComposer).toHaveBeenCalledOnce();
    }
  );

  it.each([
    { repeat: true },
    { shiftKey: true },
    { altKey: true },
    { metaKey: true },
    { isComposing: true },
    { keyCode: 229 },
    { defaultPrevented: true }
  ])('does not create a session for an excluded Ctrl+N event: %j', (extra) => {
    const f = fixture();
    expect(
      dispatch(f.service, { key: 'n', ctrlKey: true, ...extra } as unknown as KeyboardEvent)
    ).toBe('IGNORED');
    expect(f.openNewSessionComposer).not.toHaveBeenCalled();
  });

  it('does not create a session with Ctrl+N outside a ready Workspace', () => {
    const f = fixture();
    const event = { key: 'n', ctrlKey: true } as KeyboardEvent;
    f.selectedWorkspaceId.value = undefined;
    expect(dispatch(f.service, event)).toBe('IGNORED');
    f.selectedWorkspaceId.value = 'workspace-1';
    f.view.value = 'settings';
    expect(dispatch(f.service, event)).toBe('IGNORED');
    f.view.value = 'nodes';
    f.service.showQuickOpen();
    expect(dispatch(f.service, event)).toBe('IGNORED');
    expect(f.openNewSessionComposer).not.toHaveBeenCalled();
  });

  it.each(['input', 'textarea', 'select', '[contenteditable]:not([contenteditable="false"])'])(
    'preserves %s behavior for Ctrl+N outside Composer',
    (selector) => {
      const f = fixture();
      const target = focusedTarget(selector);
      expect(
        dispatch(f.service, { key: 'n', ctrlKey: true, target } as unknown as KeyboardEvent)
      ).toBe('IGNORED');
      expect(f.openNewSessionComposer).not.toHaveBeenCalled();
    }
  );

  it.each(['ArrowLeft', 'ArrowRight'])('does not enable Ctrl+%s as an Alt shortcut', (key) => {
    const f = fixture();
    expect(dispatch(f.service, { key, ctrlKey: true } as KeyboardEvent)).toBe('IGNORED');
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it('leaves Shift+Tab to native focus navigation', () => {
    const f = fixture();
    expect(
      dispatch(f.service, {
        key: 'Tab',
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 9
      } as KeyboardEvent)
    ).toBe('IGNORED');
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it.each(['altKey', 'ctrlKey'] as const)(
    'closes the active normal tab with %s+W and leaves double Escape unchanged',
    (modifier) => {
      const f = fixture();
      const escape = { key: 'Escape', keyCode: 27 } as KeyboardEvent;
      expect(dispatch(f.service, escape)).toBe('IGNORED');
      expect(dispatch(f.service, escape)).toBe('IGNORED');
      expect(f.closeWorkspaceTab).not.toHaveBeenCalled();
      expect(dispatch(f.service, { key: 'w', [modifier]: true } as unknown as KeyboardEvent)).toBe(
        'HANDLED'
      );
      expect(f.closeWorkspaceTab).toHaveBeenCalledWith(f.workspaceTabs.value[0]);
      expect(f.closeUnpinnedWorkspaceTabs).not.toHaveBeenCalled();
    }
  );

  it.each(['altKey', 'ctrlKey'] as const)(
    'consumes %s+W without closing pins and delegates bulk close',
    (modifier) => {
      const f = fixture();
      f.workspaceTabs.value[0] = { ...f.workspaceTabs.value[0]!, pinned: true };
      expect(dispatch(f.service, { key: 'w', [modifier]: true } as unknown as KeyboardEvent)).toBe(
        'HANDLED'
      );
      expect(f.closeWorkspaceTab).not.toHaveBeenCalled();
      expect(
        dispatch(f.service, {
          key: 'W',
          [modifier]: true,
          shiftKey: true
        } as unknown as KeyboardEvent)
      ).toBe('HANDLED');
      expect(f.closeUnpinnedWorkspaceTabs).toHaveBeenCalledOnce();
    }
  );

  it.each(['altKey', 'ctrlKey'] as const)(
    'consumes repeated %s close keys without closing tabs again',
    (modifier) => {
      const f = fixture();
      f.workspaceTabs.value[0] = { ...f.workspaceTabs.value[0]!, pinned: true };
      for (const shiftKey of [false, true]) {
        expect(
          dispatch(f.service, {
            key: 'w',
            [modifier]: true,
            repeat: true,
            shiftKey
          } as unknown as KeyboardEvent)
        ).toBe('HANDLED');
      }
      expect(f.closeWorkspaceTab).not.toHaveBeenCalled();
      expect(f.closeUnpinnedWorkspaceTabs).not.toHaveBeenCalled();
    }
  );

  it('supports Option+W physical keys and ignores unavailable or modified closing shortcuts', () => {
    const f = fixture();
    expect(dispatch(f.service, { key: '∑', code: 'KeyW', altKey: true } as KeyboardEvent)).toBe(
      'HANDLED'
    );
    f.closeWorkspaceTab.mockClear();
    for (const extra of [
      { defaultPrevented: true },
      { isComposing: true },
      { keyCode: 229 },
      { ctrlKey: true },
      { metaKey: true }
    ]) {
      expect(
        dispatch(f.service, { key: 'w', altKey: true, ...extra } as unknown as KeyboardEvent)
      ).toBe('IGNORED');
    }
    f.service.showQuickOpen();
    expect(dispatch(f.service, { key: 'w', altKey: true } as KeyboardEvent)).toBe('IGNORED');
    f.service.closeQuickOpen();
    f.view.value = 'settings';
    expect(dispatch(f.service, { key: 'w', altKey: true } as KeyboardEvent)).toBe('IGNORED');
    f.view.value = 'nodes';
    f.workspaceTabs.value = [];
    expect(dispatch(f.service, { key: 'w', altKey: true, shiftKey: true } as KeyboardEvent)).toBe(
      'IGNORED'
    );
    expect(f.closeWorkspaceTab).not.toHaveBeenCalled();
    expect(f.closeUnpinnedWorkspaceTabs).not.toHaveBeenCalled();
  });

  it.each([
    'input',
    'textarea',
    'select',
    '[contenteditable]',
    '.terminal-dock',
    '.mar-ui-dialog-overlay',
    '[role="dialog"]'
  ])('does not close tabs while %s has focus', (selector) => {
    const target = focusedTarget(
      selector === '[contenteditable]'
        ? '[contenteditable]:not([contenteditable="false"])'
        : selector
    );
    const f = fixture();
    for (const shiftKey of [false, true]) {
      expect(
        dispatch(f.service, {
          key: 'w',
          altKey: true,
          shiftKey,
          target
        } as unknown as KeyboardEvent)
      ).toBe('IGNORED');
    }
    expect(f.closeWorkspaceTab).not.toHaveBeenCalled();
    expect(f.closeUnpinnedWorkspaceTabs).not.toHaveBeenCalled();
  });

  it.each(['nodes', 'settings', 'conversations'] as const)(
    'opens global Quick Open from %s without online nodes',
    (view) => {
      const f = fixture();
      f.nodes.value = [];
      f.view.value = view;
      const event = {
        key: 'o',
        shiftKey: true,
        ctrlKey: true,
        metaKey: false,
        isComposing: false
      } as KeyboardEvent;
      expect(dispatch(f.service, event)).toBe('HANDLED');
      expect(f.quickOpenVisible.value).toBe(true);
    }
  );

  it('keeps Quick Open state isolated between workbench instances', () => {
    const first = fixture();
    const second = fixture();
    first.service.showQuickOpen();
    expect(first.quickOpenVisible.value).toBe(true);
    expect(second.quickOpenVisible.value).toBe(false);
  });

  it('preserves the original focus target when Quick Open is requested twice', async () => {
    const { service } = fixture();
    const origin = Object.assign(new HTMLElement(), { focus: vi.fn() });
    const dialog = Object.assign(new HTMLElement(), { focus: vi.fn() });
    vi.stubGlobal('document', { activeElement: origin });
    service.showQuickOpen();
    vi.stubGlobal('document', { activeElement: dialog });
    service.showQuickOpen();
    service.closeQuickOpen();
    await nextTick();
    expect(origin.focus).toHaveBeenCalledOnce();
    expect(dialog.focus).not.toHaveBeenCalled();
  });

  it('does not open Quick Open while the account is gated', () => {
    const f = fixture(false);
    f.service.showQuickOpen();
    expect(f.quickOpenVisible.value).toBe(false);
    const event = { key: 'o', shiftKey: true, ctrlKey: true, metaKey: false } as KeyboardEvent;
    f.view.value = 'settings';
    expect(dispatch(f.service, event)).toBe('IGNORED');
    f.view.value = 'nodes';
    f.nodes.value = [{ id: 'node-1', connected: false, disabled: false }] as never;
    expect(dispatch(f.service, event)).toBe('IGNORED');
  });

  it('ignores Workspace tab shortcuts when the Workbench cannot switch tabs', () => {
    const f = fixture();
    const tabs = f.workspaceTabs.value;
    const event = {
      key: 'ArrowLeft',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: true,
      isComposing: false,
      keyCode: 37
    } as KeyboardEvent;
    f.view.value = 'settings';
    expect(dispatch(f.service, event)).toBe('IGNORED');
    f.view.value = 'nodes';
    f.workspaceTabs.value = [];
    expect(dispatch(f.service, event)).toBe('IGNORED');
    f.workspaceTabs.value = tabs;
    f.activeWorkspaceTabId.value = 'missing';
    expect(dispatch(f.service, event)).toBe('IGNORED');
    expect(dispatch(f.service, { ...event, isComposing: true } as KeyboardEvent)).toBe('IGNORED');
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });

  it.each([
    'input',
    'textarea',
    'select',
    '.terminal-dock',
    '.mar-ui-dialog-overlay',
    '.mar-ui-popup',
    '.mar-ui-popup__content',
    '[role="dialog"]',
    '[contenteditable]:not([contenteditable="false"])'
  ])('does not take Workspace tab shortcuts from %s', (selector) => {
    const target = focusedTarget(selector);
    const f = fixture();
    const event = {
      key: 'ArrowRight',
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: true,
      isComposing: false,
      keyCode: 39,
      target
    } as unknown as KeyboardEvent;
    for (const tabs of [f.workspaceTabs.value, f.workspaceTabs.value.slice(0, 1)]) {
      f.workspaceTabs.value = tabs;
      expect(dispatch(f.service, event)).toBe('IGNORED');
      expect(dispatch(f.service, { ...event, repeat: true } as KeyboardEvent)).toBe('IGNORED');
      for (const shiftKey of [false, true]) {
        expect(
          dispatch(f.service, {
            ...event,
            key: 'Tab',
            altKey: false,
            ctrlKey: true,
            shiftKey
          } as KeyboardEvent)
        ).toBe('IGNORED');
      }
    }
    expect(f.activateWorkspaceTab).not.toHaveBeenCalled();
  });
  it('opens source locations directly without consulting Git Changes', () => {
    const { service, openFile } = fixture();

    service.openAgentWorkspaceFile('/workspace/src/changed.ts', 12, 4);

    expect(openFile).toHaveBeenCalledWith('src/changed.ts', 12, 4, 'main');
  });

  it('keeps Quick Open on the ordinary file preview path', () => {
    const { service, openFile } = fixture();

    service.openQuickWorkspaceFile('src/file.ts', 8, 2);

    expect(openFile).toHaveBeenCalledWith('src/file.ts', 8, 2, 'main');
  });

  it('opens through the file owner even when its view ref is null', () => {
    const f = fixture();
    f.workspaceFileWorkbench.value = null;

    expect(() => f.service.openQuickWorkspaceFile('src/file.ts')).not.toThrow();
    expect(f.openFile).toHaveBeenCalledWith('src/file.ts', undefined, undefined, 'main');
    expect(f.notice).not.toHaveBeenCalled();
  });

  it('keeps external Agent targets out of the Git Changes path', () => {
    const { service, openWorkspaceFileExternal } = fixture();

    service.openAgentWorkspaceFile('/workspace/src/file.md', 3, undefined, true);

    expect(openWorkspaceFileExternal).toHaveBeenCalledWith('src/file.md', 3, undefined);
  });
});
