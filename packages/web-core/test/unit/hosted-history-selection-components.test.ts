import { unusedHostedFileDownloads } from '../support/hosted-file-downloads.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostedConversationSummary } from '@myagentroam/protocol';
import HostedWorkspace from '../../src/view/conversation/HostedConversationWorkspacePage.vue?unit-render';
import { createHostedConversationWorkspaceService } from '../../src/service/hosted-conversation-workspace-service.js';
import { createHostedConversationSelectionService } from '../../src/service/hosted-conversation-selection-service.js';
import { createHostedConversationWatchCoordinator } from '../../src/service/hosted-conversation-watch-coordinator.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import { localePreferenceService, translate } from '../../src/service/locale-preference-service.js';
import { marIcon } from '@myagentroam/mar-ui/icons';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const first: HostedConversationSummary = {
  id: 'conversation-a',
  nodeId: 'node-a',
  sessionId: 'session-a',
  templateId: 'template',
  templateName: 'Template',
  activeVersionId: 'version',
  title: 'History A',
  titleSource: 'CUSTOM',
  pinnedAt: null,
  status: 'ACTIVE',
  modelId: 'model',
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: 1,
  activity: { status: 'IDLE', updatedAt: 1, version: 1 }
};
// The conversation ID alone is not a target identity.
const second = { ...first, nodeId: 'node-b', sessionId: 'session-b', title: 'History B' };

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  });
  vi.stubGlobal('document', {
    documentElement: { lang: '' },
    addEventListener() {},
    removeEventListener() {}
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function fixture(hasUnread = false) {
  const request = vi.fn(async () => ({ items: [first, second], nextCursor: null })) as Parameters<
    typeof createHostedConversationWorkspaceService
  >[0]['request'];
  const workspace = createHostedConversationWorkspaceService({
    downloads: unusedHostedFileDownloads,
    sendUploadBody: async () => {
      throw new Error('Unexpected Hosted upload');
    },
    request,
    workbenchConnectionId: () => 'connection-current',
    heartbeatMs: 60_000,
    requestTimeoutMs: 1_000,
    confirmationTimeoutMs: 60_000
  });
  await workspace.loadConversations();
  workspace.selectConversation(first.nodeId, first.id);
  const openings: ReturnType<typeof deferred>[] = [];
  const begin = vi.fn(() => {
    const gate = deferred();
    openings.push(gate);
    return gate.promise;
  });
  const coordinator = createHostedConversationWatchCoordinator({
    workspace: {
      start: vi.fn(),
      restart: vi.fn(),
      pause: vi.fn(),
      stop: vi.fn(),
      handleEvent: () => false
    },
    session: {
      beginSelectedSessionWatch: vi.fn(),
      restartSelectedSessionWatch: vi.fn(),
      pauseSelectedSessionWatch: vi.fn(),
      stopSelectedSessionWatch: vi.fn(),
      handleSessionWatchVisibility: vi.fn(),
      handleEvent: () => false
    },
    hosted: {
      beginSelectedConversationWatch: begin,
      restartSelectedConversationWatch: begin,
      pauseSelectedConversationWatch: vi.fn(),
      stopSelectedConversationWatch: vi.fn(),
      handleVisibility: vi.fn(),
      handleWatchEvent: () => false
    }
  });
  const selection = createHostedConversationSelectionService({
    workspace,
    markRead: vi.fn(),
    coordinator: () => coordinator
  });
  const select = vi.fn(selection.select);
  const view = renderComponent(HostedWorkspace, {
    workspace,
    request,
    selectConversation: select,
    clearConversation: selection.clear,
    connected: true,
    mobileViewport: false,
    mobileHistoryOpen: false,
    sidebarCollapsed: false,
    restoringRoute: false,
    routeTarget: undefined,
    conversationUnreadKind: () => (hasUnread ? 'unread' : undefined)
  });
  const historyList = view.findAll('div').find((node) => node.props['class'] === 'history-list');
  if (historyList === undefined) throw new Error('Expected the rendered history list');
  Object.assign(historyList, { removeEventListener() {} });
  await flushComponent();
  const row = (title: string) =>
    view
      .findAll('button')
      .find((node) => node.props['class'] === 'history-open' && textContent(node).includes(title))!;
  const busy = () =>
    view
      .findAll('div')
      .some((node) => String(node.props.class).includes('conversation-loading-initial')) ||
    view
      .findAll('MarButton')
      .some(
        (node) =>
          String(node.props.class).includes('conversation-reload') &&
          node.props['aria-busy'] === true
      );
  return { view, row, busy, workspace, select, openings };
}

describe('Hosted history selection during initial opening', () => {
  it.each(['success', 'failure'])(
    'retires the old page file batch before starting another file under a new account after %s',
    async (outcome) => {
      const f = await fixture();
      const snapshot = {
        conversation: first,
        template: {
          id: 'template',
          nodeId: first.nodeId,
          name: 'Template',
          description: '',
          status: 'ACTIVE',
          currentVersionId: 'version',
          available: true,
          createdAt: 1,
          updatedAt: 1
        },
        run: null,
        turns: [],
        files: [],
        models: [],
        historyNextCursor: null,
        error: null,
        snapshotSequence: 1
      };
      f.workspace.selectConversation(first.nodeId, first.id, snapshot as never);
      const pending = deferred();
      const upload = vi.spyOn(f.workspace, 'uploadFile').mockImplementation(async () => {
        await pending.promise;
        if (outcome === 'failure') throw new Error('OLD_UPLOAD_FAILED');
        return {} as never;
      });
      await flushComponent();
      const input = f.view
        .findAll('input')
        .find((node) => node.props.class === 'related-files-input')!;
      await trigger(input, 'onChange', {
        target: { value: 'files', files: [{ name: 'first.txt' }, { name: 'second.txt' }] }
      });
      expect(upload).toHaveBeenCalledTimes(1);
      f.workspace.clear();
      f.view.unmount();
      expect(upload.mock.calls[0]?.[3]?.aborted).toBe(true);
      f.workspace.selectConversation(first.nodeId, first.id, snapshot as never);
      vi.mocked(showMessage).mockClear();
      pending.resolve();
      await flushComponent();
      expect(upload).toHaveBeenCalledTimes(1);
      expect(showMessage).not.toHaveBeenCalled();
    }
  );

  it('replaces the refresh icon with a loading icon while reloading history', async () => {
    const f = await fixture();
    try {
      const refresh = () =>
        f.view
          .findAll('MarButton')
          .find((node) => String(node.props.class).includes('history-refresh-button'))!;
      expect(refresh().props.icon).toBe(marIcon('refresh'));
      expect(refresh().props.loading).toBe(false);
      expect(refresh().children).toHaveLength(0);
      f.workspace.loadingConversations.value = true;
      await flushComponent();
      expect(refresh().props.loading).toBe(true);
      expect(refresh().props['aria-busy']).toBe(true);
      expect(
        f.view
          .findAll('svg')
          .some(
            (icon) =>
              icon.props['data-mar-icon'] === 'loading-action' &&
              String(icon.parent?.parent?.props.class).includes('history-refresh-button')
          )
      ).toBe(true);
      expect(refresh().children).toHaveLength(0);
      f.workspace.loadingConversations.value = false;
      await flushComponent();
      expect(refresh().props.loading).toBe(false);
    } finally {
      f.view.unmount();
    }
  });

  it('separates the delete action without a special danger style', async () => {
    const f = await fixture();
    try {
      await trigger(f.view.findAll('article')[0]!, 'onMouseenter');
      const items = f.view.findAll('button').filter((item) => item.props.role === 'menuitem');
      const deleteItem = items.find((item) => /delete|删除/iu.test(textContent(item)));
      expect(deleteItem).toBeDefined();
      expect(deleteItem!.props.class).toBe('mar-ui-dropdown-item mar-ui-dropdown-item--divided');
      expect(deleteItem!.props.onClick).toBeTypeOf('function');
    } finally {
      f.view.unmount();
    }
  });

  it.each([
    ['en-US', 'Unread'],
    ['zh-CN', '未读']
  ] as const)('renders unread history as a readable label in %s', async (locale, label) => {
    const preference = localePreferenceService();
    const previousLocale = preference.locale.value;
    preference.setLocale(locale);
    const f = await fixture(true);
    try {
      const badges = f.view
        .findAll('span')
        .filter((node) => String(node.props['class']).includes('history-unread-label'));
      expect(badges).toHaveLength(2);
      for (const badge of badges) {
        expect(textContent(badge)).toBe(label);
        expect(badge.props['aria-hidden']).not.toBe(true);
      }
    } finally {
      f.view.unmount();
      preference.setLocale(previousLocale);
    }
  });

  it.each(['success', 'failure'] as const)(
    'replaces A with B, deduplicates B and isolates late A %s and cleanup',
    async (outcome) => {
      const f = await fixture();
      try {
        await trigger(f.row(first.title), 'onClick');
        await trigger(f.row(first.title), 'onClick');
        expect(f.select).toHaveBeenCalledTimes(1);
        expect(f.openings).toHaveLength(1);
        expect(f.busy()).toBe(true);
        await trigger(f.row(second.title), 'onClick');
        expect(f.select).toHaveBeenCalledTimes(2);
        expect(f.workspace.selectedNodeId.value).toBe(second.nodeId);
        expect(f.row(second.title).props['aria-current']).toBe('page');
        await trigger(f.row(second.title), 'onClick');
        expect(f.select).toHaveBeenCalledTimes(2);

        if (outcome === 'success') f.openings[0]!.resolve();
        else f.openings[0]!.reject(new Error('Stale A failed'));
        await flushComponent();
        expect(showMessage).not.toHaveBeenCalled();
        expect(f.workspace.selectedNodeId.value).toBe(second.nodeId);
        expect(f.busy()).toBe(true);
        await trigger(f.row(second.title), 'onClick');
        expect(f.select).toHaveBeenCalledTimes(2);

        f.openings[1]!.resolve();
        await flushComponent();
        expect(f.busy()).toBe(false);
        expect(f.row(second.title).props['aria-current']).toBe('page');
      } finally {
        f.view.unmount();
      }
    }
  );

  it('keeps a reopened A owned by its newer request when the first A fails late', async () => {
    const f = await fixture();
    try {
      await trigger(f.row(first.title), 'onClick');
      await trigger(f.row(second.title), 'onClick');
      await trigger(f.row(first.title), 'onClick');
      expect(f.select).toHaveBeenCalledTimes(3);
      f.openings[0]!.reject(new Error('Stale first A failed'));
      f.openings[1]!.resolve();
      await flushComponent();
      expect(showMessage).not.toHaveBeenCalled();
      expect(f.busy()).toBe(true);
      await trigger(f.row(first.title), 'onClick');
      expect(f.select).toHaveBeenCalledTimes(3);
      f.openings[2]!.resolve();
      await flushComponent();
      expect(f.busy()).toBe(false);
      expect(f.workspace.selectedNodeId.value).toBe(first.nodeId);
    } finally {
      f.view.unmount();
    }
  });

  it('keeps the current opening failure inline without a message and allows an explicit retry', async () => {
    const f = await fixture();
    try {
      await trigger(f.row(first.title), 'onClick');
      const error = new Error('Current opening failed');
      f.openings[0]!.reject(error);
      await flushComponent();
      expect(showMessage).not.toHaveBeenCalled();
      const retry = () =>
        f.view
          .findAll('MarButton')
          .find((node) => String(node.props.class).includes('conversation-reload'));
      expect(retry()?.props['aria-description']).toContain(error.message);
      expect(textContent(retry()!)).toContain(translate('common.loadFailedRetry'));
      expect(f.busy()).toBe(false);
      await trigger(retry()!, 'onClick');
      expect(f.select).toHaveBeenCalledTimes(2);
      expect(f.busy()).toBe(true);
      expect(retry()?.props['aria-busy']).toBe(true);
      expect(retry()?.props['aria-description']).toBeUndefined();
      await trigger(retry()!, 'onClick');
      expect(f.select).toHaveBeenCalledTimes(2);
      f.openings[1]!.resolve();
      await flushComponent();
      expect(f.busy()).toBe(false);
      expect(retry()).toBeUndefined();
    } finally {
      f.view.unmount();
    }
  });
});
