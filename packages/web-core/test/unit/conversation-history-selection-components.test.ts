import { reactive, ref, shallowReactive } from 'vue';
import { unusedConversationFileDownloads } from '../support/conversation-file-downloads.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, ConversationSummary } from '@myagentroam/protocol';
import * as entryService from '../../src/service/conversation-entry-service.js';
import ConversationWorkspace from '../../src/view/conversation/ConversationWorkspacePage.vue?unit-render';
import { createConversationWorkspaceService } from '../../src/service/conversation-workspace-service.js';
import { createConversationSelectionService } from '../../src/service/conversation-selection-service.js';
import { createConversationWatchCoordinator } from '../../src/service/conversation-watch-coordinator.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import { localePreferenceService, translate } from '../../src/service/locale-preference-service.js';
import { marIcon } from '@myagentroam/mar-ui/icons';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

// The in-memory host supports lifecycle transitions, not browser CSS classes.
vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof import('vue')>();
  return { ...vue, Transition: vue.BaseTransition };
});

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

const first: ConversationSummary = {
  id: 'conversation-a',
  nodeId: 'node-a',
  projectId: null,
  directoryVersion: 1,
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
const second = {
  ...first,
  nodeId: 'node-b',
  sessionId: 'session-b',
  title: 'History B',
  updatedAt: 2,
  lastActivityAt: 2
};

function directoryItem(summary: ConversationSummary): Conversation {
  return {
    id: summary.id,
    nodeId: summary.nodeId,
    templateId: summary.templateId,
    templateName: summary.templateName,
    createdAt: summary.createdAt,
    lastActivityAt: summary.lastActivityAt,
    updatedAt: summary.updatedAt,
    activity: summary.activity,
    title: summary.title,
    titleSource: summary.titleSource,
    pinnedAt: summary.pinnedAt,
    projectId: summary.projectId,
    directoryVersion: summary.directoryVersion
  };
}

function cachedSnapshot() {
  return {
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
}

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

async function fixture(hasUnread = false, failedRead?: 'projects' | 'ungrouped') {
  const request = vi.fn(async (path: string) => {
    if (path === `/api/nodes/${first.nodeId}/conversations/${first.id}`)
      return { deletedConversationId: first.id };
    if (path.startsWith('/api/conversation-projects')) return { items: [], nextCursor: null };
    if (path.startsWith('/api/conversations?scope=latest&limit=1'))
      return { items: [directoryItem(second)], nextCursor: null };
    return { items: [directoryItem(first), directoryItem(second)], nextCursor: null };
  }) as Parameters<typeof createConversationWorkspaceService>[0]['request'];
  const workspace = createConversationWorkspaceService({
    downloads: unusedConversationFileDownloads,
    sendUploadBody: async () => {
      throw new Error('Unexpected conversation upload');
    },
    request,
    workbenchConnectionId: () => 'connection-current',
    heartbeatMs: 60_000,
    requestTimeoutMs: 1_000,
    confirmationTimeoutMs: 60_000
  });
  if (failedRead !== 'projects') {
    await workspace.loadProjects();
    await workspace.loadDirectoryPage({ kind: 'ungrouped' });
  }
  if (failedRead === 'projects')
    vi.spyOn(workspace, 'loadProjects').mockRejectedValueOnce(new Error('Offline'));
  else if (failedRead === 'ungrouped')
    vi.spyOn(workspace, 'loadDirectoryPage').mockRejectedValueOnce(new Error('Offline'));
  else workspace.selectConversation(first.nodeId, first.id);
  const openings: ReturnType<typeof deferred>[] = [];
  const begin = vi.fn(() => {
    const gate = deferred();
    openings.push(gate);
    return gate.promise;
  });
  const coordinator = createConversationWatchCoordinator({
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
    conversation: {
      beginSelectedConversationWatch: begin,
      restartSelectedConversationWatch: begin,
      pauseSelectedConversationWatch: vi.fn(),
      stopSelectedConversationWatch: vi.fn(),
      handleVisibility: vi.fn(),
      handleWatchEvent: () => false
    }
  });
  const selection = createConversationSelectionService({
    workspace,
    markRead: vi.fn(),
    coordinator: () => coordinator
  });
  const strip = reactive({
    tabs: [],
    draft: false,
    startDraft() {
      this.draft = true;
    },
    newChat() {
      this.draft = true;
      selection.clear();
    },
    capturePromotion: () => () => {
      strip.draft = false;
    }
  });
  const select = vi.fn((item: Parameters<typeof selection.select>[0]) => {
    strip.draft = false;
    return selection.select(item);
  });
  const connected = ref(true);
  const view = renderComponent(
    ConversationWorkspace,
    shallowReactive({
      workspace,
      request,
      selectConversation: select,
      get connected() {
        return connected.value;
      },
      mobileViewport: false,
      mobileHistoryOpen: false,
      active: true,
      directoryOpen: true,
      strip,
      asideWidth: () => 320,
      restoringRoute: false,
      conversationUnreadKind: () => (hasUnread ? 'unread' : undefined)
    })
  );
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
  return { view, row, busy, workspace, select, openings, connected };
}

describe('Hosted history selection during initial opening', () => {
  it('resumes a locked project draft via New chat after its project disappears', async () => {
    const request = vi.fn().mockRejectedValue(new TypeError('Response lost'));
    const entry = entryService.createConversationEntryService(request);
    entry.setTemplates([
      {
        id: 'template',
        name: 'Template',
        description: '',
        nodeId: first.nodeId,
        currentVersionId: 'v',
        status: 'ACTIVE',
        available: true,
        createdAt: 1,
        updatedAt: 1
      }
    ]);
    entry.prompt.value = 'Keep this text';
    entry.setProjectTarget('gone');
    await expect(entry.create('original')).rejects.toThrow('Response lost');
    entry.suspend();
    const factory = vi
      .spyOn(entryService, 'createConversationEntryService')
      .mockReturnValueOnce(entry);
    const f = await fixture();
    try {
      f.workspace.applyDirectoryMessage({
        type: 'conversation.project',
        operation: 'deleted',
        projectId: 'gone'
      });
      await flushComponent();
      const start = f.view
        .findAll('button')
        .find((node) => node.props['aria-label'] === translate('conversations.create'))!;
      await trigger(start, 'onClick');
      expect(f.workspace.selectedConversationId.value).toBeUndefined();
      expect(entry.prompt.value).toBe('Keep this text');
      expect(entry.projectId.value).toBe('gone');
      expect(entry.projectTargetLocked.value).toBe(true);
      expect(request.mock.calls.filter(([path]) => path.endsWith('/conversations'))).toHaveLength(
        1
      );
    } finally {
      factory.mockRestore();
      f.view.unmount();
    }
  });
  it('reveals the selected branch once, including when its directory entry arrives late', async () => {
    const f = await fixture();
    const toggle = (name: string) =>
      f.view
        .findAll('button')
        .find((node) => node.props.class === 'conversation-' + name + '-toggle')!;
    try {
      await trigger(toggle('ungrouped'), 'onClick');
      await trigger(toggle('project-directory'), 'onClick');
      f.workspace.selectConversation(second.nodeId, second.id);
      await flushComponent();
      expect(toggle('ungrouped').props['aria-expanded']).toBe(true);
      expect(toggle('project-directory').props['aria-expanded']).toBe(false);
      await trigger(toggle('ungrouped'), 'onClick');
      f.workspace.rememberConversation({ ...second, title: 'Renamed', directoryVersion: 2 });
      await flushComponent();
      expect(toggle('ungrouped').props['aria-expanded']).toBe(false);
      f.workspace.selectConversation(first.nodeId, 'late');
      await flushComponent();
      expect(toggle('ungrouped').props['aria-expanded']).toBe(false);
      f.workspace.rememberConversation({ ...first, id: 'late', projectId: 'project' });
      await flushComponent();
      expect(toggle('project-directory').props['aria-expanded']).toBe(true);
      expect(toggle('ungrouped').props['aria-expanded']).toBe(false);
    } finally {
      f.view.unmount();
    }
  });

  it('keeps ungrouped history reachable by collapsing a failed project list', async () => {
    const f = await fixture(false, 'projects');
    try {
      const toggle = f.view
        .findAll('button')
        .find((node) => node.props.class === 'conversation-project-directory-toggle')!;
      expect(f.workspace.projectsLoaded.value).toBe(false);
      await trigger(toggle, 'onClick');
      expect(
        f.view
          .findAll('button')
          .some((node) => node.props['aria-label'] === translate('conversations.create'))
      ).toBe(true);
      expect(f.workspace.getRange({ kind: 'ungrouped' }).loaded).toBe(false);
    } finally {
      f.openings[0]?.resolve();
      f.view.unmount();
    }
  });
  it.each(['projects', 'ungrouped'] as const)(
    'opens the latest authorized conversation despite a failed %s read',
    async (failedRead) => {
      const f = await fixture(false, failedRead);
      try {
        expect(f.workspace.selectedNodeId.value).toBe(second.nodeId);
        expect(f.workspace.selectedConversationId.value).toBe(second.id);
        expect(f.select).toHaveBeenCalledOnce();
      } finally {
        f.openings[0]?.resolve();
        f.view.unmount();
      }
    }
  );
  it.each(['response', 'push first', 'switched node'] as const)(
    'does not auto-open another chat on local deletion (%s)',
    async (order) => {
      const f = await fixture();
      const confirm = vi.spyOn(MarMessageBox, 'confirm').mockResolvedValue('confirm');
      const latest = vi.spyOn(f.workspace, 'loadLatestConversation');
      const gate = deferred();
      const remove = f.workspace.deleteConversation;
      const deleting = vi
        .spyOn(f.workspace, 'deleteConversation')
        .mockImplementation(async (nodeId, id) => {
          await gate.promise;
          return remove(nodeId, id);
        });
      try {
        await trigger(f.view.findAll('article')[0]!, 'onMouseenter');
        const item = f.view
          .findAll('button')
          .find(
            (node) => node.props.role === 'menuitem' && /delete|删除/iu.test(textContent(node))
          )!;
        await trigger(item, 'onClick', new Event('click'));
        await flushComponent();
        expect(deleting).toHaveBeenCalledWith(first.nodeId, first.id);
        if (order === 'switched node') f.workspace.selectConversation(second.nodeId, second.id);
        if (order === 'push first') {
          f.workspace.applyDirectoryMessage({
            type: 'conversation.directory',
            nodeId: first.nodeId,
            conversationId: first.id,
            directoryVersion: 2,
            item: null
          });
          await flushComponent();
        }
        gate.resolve();
        await deleting.mock.results[0]!.value;
        await flushComponent();
        expect(latest).not.toHaveBeenCalled();
        expect(f.workspace.selectedNodeId.value).toBe(
          order === 'switched node' ? second.nodeId : undefined
        );
        expect(
          f.view.findAll('section').some((node) => node.props.class === 'conversation-draft')
        ).toBe(order !== 'switched node');
      } finally {
        gate.resolve();
        confirm.mockRestore();
        f.openings[0]?.resolve();
        f.view.unmount();
      }
    }
  );
  it.each(['mounted', 'unmounted'])(
    'only falls back after an accepted deletion while %s',
    async (state) => {
      const f = await fixture();
      const late = Promise.withResolvers<Conversation>();
      const latest = vi
        .spyOn(f.workspace, 'loadLatestConversation')
        .mockReturnValueOnce(late.promise);
      f.workspace.applyDirectoryMessage({
        type: 'conversation.directory',
        nodeId: first.nodeId,
        conversationId: first.id,
        directoryVersion: 2,
        item: null
      });
      await flushComponent();
      expect(latest).toHaveBeenCalledOnce();
      if (state === 'unmounted') f.view.unmount();
      late.resolve(directoryItem(second));
      await flushComponent();
      if (state === 'unmounted') expect(f.select).not.toHaveBeenCalled();
      else {
        expect(f.workspace.selectedNodeId.value).toBe(second.nodeId);
        f.openings[0]!.resolve();
        f.view.unmount();
      }
    }
  );
  it.each(
    ['account change', 'node switch', 'watch loss', 'watch replacement'].flatMap((change) =>
      ['success', 'failure'].map((outcome) => ({ change, outcome }))
    )
  )('retires the file batch on $change after $outcome', async ({ change, outcome }) => {
    const f = await fixture();
    const snapshot = cachedSnapshot();
    f.workspace.selectConversation(first.nodeId, first.id, snapshot as never);
    const pending = deferred();
    const watchId = vi.spyOn(f.workspace, 'selectedWatchId');
    const ready = ref(true);
    vi.spyOn(f.workspace.watchReady, 'value', 'get').mockImplementation(() => ready.value);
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
    if (change === 'account change') {
      f.workspace.clear();
      f.view.unmount();
      expect(upload.mock.calls[0]?.[3]?.aborted).toBe(true);
      f.workspace.selectConversation(first.nodeId, first.id, snapshot as never);
    } else if (change === 'node switch') {
      f.workspace.selectConversation(second.nodeId, second.id, {
        ...snapshot,
        conversation: second,
        template: { ...snapshot.template, nodeId: second.nodeId }
      } as never);
    } else {
      if (change === 'watch replacement') watchId.mockReturnValue('replacement');
      else ready.value = false;
    }
    vi.mocked(showMessage).mockClear();
    pending.resolve();
    await flushComponent();
    expect(upload).toHaveBeenCalledTimes(1);
    if (change !== 'watch loss') expect(showMessage).not.toHaveBeenCalled();
    if (change !== 'account change') f.view.unmount();
  });

  it('discards a file picker result opened before Watch replacement', async () => {
    const f = await fixture();
    f.workspace.selectConversation(first.nodeId, first.id, cachedSnapshot() as never);
    vi.spyOn(f.workspace.watchReady, 'value', 'get').mockReturnValue(true);
    const upload = vi.spyOn(f.workspace, 'uploadFile');
    await flushComponent();
    const input = f.view
      .findAll('input')
      .find((node) => node.props.class === 'related-files-input')!;
    vi.spyOn(f.workspace, 'selectedWatchId').mockReturnValue('replacement');
    await trigger(input, 'onChange', { target: { value: 'files', files: [{ name: 'late.txt' }] } });
    expect(upload).not.toHaveBeenCalled();
    f.view.unmount();
  });

  it('invalidates hidden directory pages on reconnect, but not on manual title refresh', async () => {
    const f = await fixture();
    try {
      const input = f.view
        .findAll('MarInput')
        .find((node) => node.props['aria-label'] === translate('conversations.searchHistory'))!;
      await trigger(input, 'onUpdate:modelValue', 'History');
      await vi.waitFor(() => expect(f.workspace.searchRange.value?.loaded).toBe(true));
      const refresh = f.view
        .findAll('MarButton')
        .find((node) => String(node.props.class).includes('directory-refresh-button'))!;
      await trigger(refresh, 'onClick');
      const normal = f.workspace.getRange({ kind: 'ungrouped' });
      expect(normal.stale).toBe(false);
      const binding = vi.spyOn(f.workspace, 'refreshPersonalAgent');
      f.connected.value = false;
      await flushComponent();
      f.connected.value = true;
      await flushComponent();
      expect(normal.stale).toBe(true);
      expect(f.workspace.projectsStale.value).toBe(true);
      expect(binding).toHaveBeenCalledOnce();
      expect(f.workspace.searchRange.value?.scope).toEqual({ kind: 'search', query: 'History' });
    } finally {
      f.view.unmount();
    }
  });

  it('replaces the refresh icon with a loading icon while reloading history', async () => {
    const f = await fixture();
    try {
      const refresh = () =>
        f.view
          .findAll('MarButton')
          .find((node) => String(node.props.class).includes('directory-refresh-button'))!;
      expect(refresh().props.icon).toBe(marIcon('refresh'));
      expect(refresh().props.loading).toBe(false);
      expect(refresh().children).toHaveLength(0);
      f.workspace.loadingProjects.value = true;
      await flushComponent();
      expect(refresh().props.loading).toBe(true);
      expect(refresh().props['aria-busy']).toBe(true);
      expect(
        f.view
          .findAll('svg')
          .some(
            (icon) =>
              icon.props['data-mar-icon'] === 'loading-action' &&
              String(icon.parent?.parent?.props.class).includes('directory-refresh-button')
          )
      ).toBe(true);
      expect(refresh().children).toHaveLength(0);
      f.workspace.loadingProjects.value = false;
      await flushComponent();
      expect(refresh().props.loading).toBe(false);
    } finally {
      f.view.unmount();
    }
  });

  it('marks the separated delete action as destructive', async () => {
    const f = await fixture();
    try {
      await trigger(f.view.findAll('article')[0]!, 'onMouseenter');
      const items = f.view.findAll('button').filter((item) => item.props.role === 'menuitem');
      expect(
        items.some((item) =>
          textContent(item).includes(translate('generated.automation.chatTitle'))
        )
      ).toBe(true);
      const deleteItem = items.find((item) => /delete|删除/iu.test(textContent(item)));
      expect(deleteItem).toBeDefined();
      expect(deleteItem!.props.class).toBe(
        'mar-ui-dropdown-item mar-ui-dropdown-item--divided mar-ui-dropdown-item--danger'
      );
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

  it.each(['older', null])(
    'only shows the pruning notice at the actual history boundary while offline (cursor: %s)',
    async (historyNextCursor) => {
      const f = await fixture();
      try {
        f.workspace.selectConversation(first.nodeId, first.id, {
          ...cachedSnapshot(),
          pruned: true,
          historyNextCursor
        } as never);
        f.connected.value = false;
        await flushComponent();
        expect(f.workspace.historyNextCursor.value).toBe(historyNextCursor);
        expect(
          f.view
            .findAll('div')
            .some((node) => String(node.props.class).includes('pruned-history-notice'))
        ).toBe(historyNextCursor === null);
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

  it.each([false, true])(
    'keeps opening failures and retry progress inline (cached: %s)',
    async (cached) => {
      const f = await fixture();
      try {
        if (cached)
          f.workspace.selectConversation(first.nodeId, first.id, cachedSnapshot() as never);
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
        if (cached) expect(f.view.findAll('textarea')[0]?.props.readonly).toBe(true);
        f.connected.value = false;
        await flushComponent();
        expect(retry()).toBeUndefined();
        expect(f.busy()).toBe(false);
        const interrupted = translate('generated.workbenchSurface.connectionOffline');
        expect(
          f.view
            .findAll('div')
            .some((node) => node.props.role === 'status' && textContent(node).includes(interrupted))
        ).toBe(!cached);
        const reconnecting = translate('conversationActivity.reconnecting');
        expect(
          f.view
            .findAll('span')
            .some(
              (node) => node.props.role === 'status' && textContent(node).includes(reconnecting)
            )
        ).toBe(cached);
        f.connected.value = true;
        await flushComponent();
        expect(retry()?.props['aria-description']).toContain(error.message);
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
        if (cached) expect(f.view.findAll('textarea')[0]?.props.readonly).toBe(false);
      } finally {
        f.view.unmount();
      }
    }
  );
});
