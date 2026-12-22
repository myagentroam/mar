import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, h, nextTick, ref, shallowReactive, toRaw } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import WorkspaceGitChanges from '../../src/view/workspace/WorkspaceGitChanges.vue?unit-render';
import { renderComponent, textContent, trigger } from './support/component-renderer.js';
import type { WorkspaceWatchTopicStatus } from '../../src/service/workspace-watch-service.js';
import { changeEntries, changeRepositories } from '../../src/util/workspace-git.js';

vi.mock('../../src/view/workspace/FileTypeIcon.vue?unit-render', () => ({
  default: { render: () => null }
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function gitServiceFixture() {
  return {
    changes: ref<unknown>({}),
    repositories: ref([
      {
        repositoryPath: '',
        repositoryName: 'root',
        source: 'ROOT',
        current: true,
        branch: 'main',
        locked: false,
        prunable: false,
        changes: Array.from({ length: 450 }, (_, index) => ({
          repositoryPath: '',
          repositoryName: 'root',
          source: 'ROOT',
          path: `file-${index}.ts`,
          state: 'UNSTAGED',
          change: 'MODIFIED',
          diffAvailable: true
        }))
      }
    ]),
    worktrees: ref([]),
    worktreesTruncated: ref(false),
    discoveryErrors: ref([]),
    changesRefreshing: ref(false),
    changesError: ref(false),
    changesFailureCause: ref<unknown>(new Error('Read failed')),
    changesFetchFailed: ref(false),
    restoringPath: ref(undefined),
    syncingRepositories: new Set<string>(),
    loadChanges: vi.fn(),
    retryChanges: vi.fn()
  };
}

it.each([
  [2, 0],
  [0, 1],
  [2, 1]
])('uses a normal sync confirmation for ↑ %i ↓ %i', async (ahead, behind) => {
  const service = gitServiceFixture();
  Object.assign(service.repositories.value[0]!, {
    worktreePath: 'root',
    head: 'a'.repeat(40),
    tracking: { upstream: 'origin/main', upstreamHead: 'b'.repeat(40), ahead, behind }
  });
  const confirm = vi.spyOn(MarMessageBox, 'confirm').mockRejectedValue('cancel');
  const syncRepository = vi.fn();
  const props = shallowReactive({
    service: {
      ...service,
      syncSupported: ref(true),
      syncRepository
    },
    target: { nodeId: 'node', workspaceId: 'workspace' }
  });
  const view = renderComponent(WorkspaceGitChanges, props);
  let nextSignal: AbortSignal | undefined;
  try {
    const sync = view.findAll('button').find((node) => node.props.class === 'repository-sync-tag');
    await trigger(sync!, 'onClick');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(syncRepository).not.toHaveBeenCalled();
    const message = confirm.mock.calls[0]![0];
    const html = await renderToString(createSSRApp({ render: () => message }));
    expect(html.match(/>root</g)).toHaveLength(1);
    const options = confirm.mock.calls[0]![2];
    expect(options?.type).toBeUndefined();
    expect(options?.signal?.aborted).toBe(false);
    props.target = { nodeId: 'node', workspaceId: 'other' };
    await nextTick();
    expect(options?.signal?.aborted).toBe(true);
    const nextSync = view
      .findAll('button')
      .find((node) => node.props.class === 'repository-sync-tag');
    await trigger(nextSync!, 'onClick');
    expect(confirm).toHaveBeenCalledTimes(2);
    nextSignal = confirm.mock.calls[1]![2]?.signal;
    expect(nextSignal?.aborted).toBe(false);
  } finally {
    view.unmount();
    confirm.mockRestore();
  }
  expect(nextSignal?.aborted).toBe(true);
});

it('keeps the same-named root and sibling actionable while a submodule syncs', async () => {
  const service = gitServiceFixture();
  const root = service.repositories.value[0]!;
  root.changes = [];
  Object.assign(root, {
    head: 'a'.repeat(40),
    tracking: { upstream: 'origin/main', upstreamHead: 'b'.repeat(40), ahead: 1, behind: 0 }
  });
  for (const repositoryPath of ['root', 'nested/root']) {
    service.repositories.value.push({
      ...root,
      source: 'SUBMODULE',
      repositoryPath,
      current: false
    });
  }
  const syncingRepositories = shallowReactive(new Set<string>());
  const syncRepository = vi.fn((_selection: unknown, key: string) => {
    syncingRepositories.add(key);
  });
  const confirm = vi.spyOn(MarMessageBox, 'confirm').mockResolvedValue('confirm');
  const view = renderComponent(WorkspaceGitChanges, {
    service: { ...service, syncSupported: ref(true), syncingRepositories, syncRepository },
    target: { nodeId: 'node', workspaceId: 'workspace' }
  });
  const buttons = () =>
    view.findAll('button').filter((node) => node.props.class === 'repository-sync-tag');
  try {
    await trigger(buttons()[1]!, 'onClick');
    expect(buttons().map(({ props }) => props.disabled)).toEqual([false, true, false]);
    expect(buttons().map(({ props }) => props['aria-busy'])).toEqual([false, true, false]);
    await trigger(buttons()[1]!, 'onClick');
    await trigger(buttons()[0]!, 'onClick');
    await trigger(buttons()[2]!, 'onClick');
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(syncRepository.mock.calls.map(([selection]) => selection)).toMatchObject([
      { repositoryPath: 'root' },
      { repositoryPath: '' },
      { repositoryPath: 'nested/root' }
    ]);
  } finally {
    view.unmount();
    confirm.mockRestore();
  }
});

it('keeps the global refresh in the root repository title row', async () => {
  const service = gitServiceFixture();
  const root = service.repositories.value[0]!;
  service.repositories.value.push({ ...root, repositoryPath: 'child', source: 'SUBMODULE' });
  const view = renderComponent(WorkspaceGitChanges, {
    service,
    target: { nodeId: 'node', workspaceId: 'workspace' }
  });
  try {
    const refresh = view
      .findAll('button')
      .filter((node) => String(node.props.class).includes('changes-refresh-button'));
    expect(refresh).toHaveLength(1);
    expect(refresh[0]?.parent?.props.class).toBe('repository-title-row');
    expect(textContent(refresh[0]!.parent!)).toContain('root');
    await trigger(refresh[0]!, 'onClick');
    expect(service.loadChanges).toHaveBeenCalledWith(true);
  } finally {
    view.unmount();
  }
});

it('appends only at the repository boundary inside the scroll root without a loading delay', async () => {
  const observers: {
    callback: IntersectionObserverCallback;
    options: IntersectionObserverInit | undefined;
    disconnect: ReturnType<typeof vi.fn>;
  }[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observers.push({ callback, options, disconnect: this.disconnect });
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
  );
  const service = gitServiceFixture();
  const root = service.repositories.value[0]!;
  service.repositories.value = [
    { ...root, changes: root.changes.slice(0, 300) },
    {
      ...root,
      repositoryPath: 'child',
      repositoryName: 'child',
      source: 'SUBMODULE',
      changes: root.changes.slice(300).map((entry) => ({
        ...entry,
        repositoryPath: 'child',
        repositoryName: 'child',
        source: 'SUBMODULE'
      }))
    }
  ];
  const view = renderComponent(WorkspaceGitChanges, {
    service,
    target: { nodeId: 'node', workspaceId: 'workspace' }
  });
  try {
    await nextTick();
    const rows = () =>
      view
        .findAll('li')
        .filter((node) => String(node.props.class).split(/\s+/u).includes('change-entry'));
    const boundary = () =>
      view.findAll('li').find((node) => node.props.class === 'change-append-state');
    expect(rows()).toHaveLength(100);
    expect(boundary()?.parent).toBe(view.findAll('ul')[0]);
    expect(toRaw(observers[0]?.options?.root)).toBe(view.findAll('section')[0]);
    const intersect = (index: number, isIntersecting = true) =>
      observers[index]!.callback(
        [{ isIntersecting } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
    intersect(0, false);
    expect(rows()).toHaveLength(100);
    intersect(0);
    await nextTick();
    expect(rows()).toHaveLength(200);
    expect(observers[0]?.disconnect).toHaveBeenCalled();
    intersect(0);
    await nextTick();
    expect(rows()).toHaveLength(200);
    service.repositories.value = [...service.repositories.value];
    await nextTick();
    expect(rows()).toHaveLength(100);
    expect(observers[1]?.disconnect).toHaveBeenCalled();
    intersect(1);
    await nextTick();
    expect(rows()).toHaveLength(100);
    for (const count of [200, 300, 400, 450]) {
      intersect(observers.length - 1);
      await nextTick();
      expect(rows()).toHaveLength(count);
    }
    expect(boundary()).toBeUndefined();
    expect(
      view.findAll('svg').some((node) => node.props['data-mar-icon'] === 'loading-action')
    ).toBe(false);
    service.repositories.value = [...service.repositories.value];
    await nextTick();
    expect(rows()).toHaveLength(100);
  } finally {
    view.unmount();
  }
  expect(observers.every((observer) => observer.disconnect.mock.calls.length > 0)).toBe(true);
});

it.each(['http', 'watch'] as const)(
  'shows %s initial reads in the same content state and refreshes in place',
  async (source) => {
    const service = gitServiceFixture();
    const repositories = service.repositories.value;
    service.changes.value = undefined;
    service.repositories.value = [];
    const props = shallowReactive({
      service,
      target: undefined,
      watchStatus: 'ready' as WorkspaceWatchTopicStatus
    });
    if (source === 'http') service.changesRefreshing.value = true;
    else props.watchStatus = 'loading';
    const view = renderComponent(WorkspaceGitChanges, props);
    try {
      await nextTick();
      const statuses = () => view.findAll('p').filter((node) => node.props.role === 'status');
      expect(statuses()).toHaveLength(1);
      expect(String(statuses()[0]?.parent?.props.class)).toContain('mar-region-status--center');
      expect(view.findAll('p').some((node) => node.props.class === 'empty')).toBe(false);
      service.repositories.value = repositories;
      service.changes.value = {};
      service.changesRefreshing.value = false;
      props.watchStatus = 'ready';
      await nextTick();
      const refresh = view
        .findAll('button')
        .find(
          (node) =>
            node.props['aria-label'] ===
            i18n.global.t('generated.workspaceInspector.refreshGitChanges')
        )!;
      let finishRefresh!: () => void;
      service.loadChanges.mockImplementation(async () => {
        service.changesRefreshing.value = true;
        await new Promise<void>((resolve) => (finishRefresh = resolve));
        service.changesRefreshing.value = false;
        service.changesError.value = false;
      });
      service.changesError.value = true;
      await nextTick();
      expect(
        view
          .findAll('button')
          .some((node) => textContent(node).includes(i18n.global.t('common.loadFailedRetry')))
      ).toBe(false);
      const refreshing = trigger(refresh, 'onClick');
      await nextTick();
      expect(statuses()).toHaveLength(0);
      expect(
        view
          .findAll('button')
          .some((node) => textContent(node).includes(i18n.global.t('common.loadFailedRetry')))
      ).toBe(false);
      expect(refresh.props.disabled).toBe(true);
      expect(refresh.props['aria-busy']).toBe(true);
      let ancestor = refresh.parent;
      let insideScrollList = false;
      while (ancestor) {
        if (ancestor.props.class === 'change-list') insideScrollList = true;
        ancestor = ancestor.parent;
      }
      expect(insideScrollList).toBe(true);
      expect(
        refresh.children.some((node) => node.props['data-mar-icon'] === 'loading-action')
      ).toBe(true);
      expect(
        view.findAll('svg').filter((node) => node.props['data-mar-icon'] === 'loading-action')
      ).toHaveLength(1);
      finishRefresh();
      await refreshing;
      await nextTick();
      expect(statuses()).toHaveLength(0);
      expect(refresh.props.disabled).toBe(false);
      expect(refresh.children.some((node) => node.props['data-mar-icon'] === 'refresh')).toBe(true);
    } finally {
      view.unmount();
    }
  }
);

it.each(['http', 'watch'] as const)(
  'retries a failed %s read in place without duplicating busy indicators',
  async (source) => {
    const service = gitServiceFixture();
    service.changes.value = undefined;
    service.repositories.value = [];
    service.changesError.value = source === 'http';
    const retryWatch = vi.fn();
    const props = shallowReactive({
      service,
      target: { nodeId: 'node', workspaceId: 'workspace' },
      watchStatus: (source === 'watch' ? 'failed' : 'ready') as WorkspaceWatchTopicStatus,
      onRetryWatch: retryWatch
    });
    const view = renderComponent(WorkspaceGitChanges, props);
    try {
      await nextTick();
      const retry = view
        .findAll('MarButton')
        .find((node) => textContent(node).includes(i18n.global.t('common.loadFailedRetry')))!;
      expect(String(retry.parent?.props.class)).toContain('changes-read-state');
      await trigger(retry, 'onClick');
      expect(source === 'http' ? service.retryChanges : retryWatch).toHaveBeenCalledTimes(1);
      if (source === 'http') service.changesRefreshing.value = true;
      else props.watchStatus = 'loading';
      await nextTick();
      expect(view.findAll('MarButton').includes(retry)).toBe(true);
      expect(textContent(retry)).toContain(i18n.global.t('generated.workspaceInspector.loading'));
      expect(retry.props['aria-busy']).toBe(true);
      expect(
        view.findAll('svg').filter((node) => node.props['data-mar-icon'] === 'loading-action')
      ).toHaveLength(1);
      await trigger(retry, 'onClick');
      expect(source === 'http' ? service.retryChanges : retryWatch).toHaveBeenCalledTimes(1);
      if (source === 'watch') {
        props.target = { nodeId: 'node', workspaceId: 'other-workspace' };
        await nextTick();
        expect(view.findAll('MarButton').includes(retry)).toBe(false);
      }
      service.changesError.value = false;
      service.changesRefreshing.value = false;
      props.watchStatus = 'ready';
      await nextTick();
      expect(view.findAll('MarButton').includes(retry)).toBe(false);
      service.changesRefreshing.value = true;
      await nextTick();
      expect(
        view
          .findAll('MarButton')
          .filter((node) => String(node.parent?.props.class).includes('changes-read-state'))
      ).toHaveLength(0);
    } finally {
      view.unmount();
    }
  }
);

it.each(['ready', 'failed'] as const)(
  'prioritizes Watch recovery for simultaneous failures when the retry becomes %s',
  async (status) => {
    const service = gitServiceFixture();
    service.changesError.value = true;
    const retryWatch = vi.fn();
    const props = shallowReactive({
      service,
      target: { nodeId: 'node', workspaceId: 'workspace' },
      watchStatus: 'failed' as WorkspaceWatchTopicStatus,
      onRetryWatch: retryWatch
    });
    retryWatch.mockImplementation(() => {
      props.watchStatus = 'loading';
    });
    const view = renderComponent(WorkspaceGitChanges, props);
    try {
      await nextTick();
      const retry = view
        .findAll('MarButton')
        .find((node) => textContent(node).includes(i18n.global.t('common.loadFailedRetry')))!;
      await trigger(retry, 'onClick');
      expect(props.onRetryWatch).toHaveBeenCalledOnce();
      expect(service.retryChanges).not.toHaveBeenCalled();
      expect(retry.props['aria-busy']).toBe(true);
      await trigger(retry, 'onClick');
      expect(props.onRetryWatch).toHaveBeenCalledOnce();

      props.watchStatus = status;
      if (status === 'ready') service.changesError.value = false;
      await nextTick();
      if (status === 'ready') {
        expect(view.findAll('MarButton').includes(retry)).toBe(false);
      } else {
        expect(view.findAll('MarButton').includes(retry)).toBe(true);
        expect(retry.props['aria-busy']).toBeUndefined();
        expect(props.onRetryWatch).toHaveBeenCalledOnce();
        await trigger(retry, 'onClick');
        expect(props.onRetryWatch).toHaveBeenCalledTimes(2);
        expect(retry.props['aria-busy']).toBe(true);
      }
      expect(service.retryChanges).not.toHaveBeenCalled();
      expect(service.loadChanges).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  }
);

describe.each(['zh-CN', 'en-US'] as const)('Git changes in %s', (locale) => {
  it('renders a directory-only Git result without file actions or a clean empty state', async () => {
    localePreferenceService().setLocale(locale);
    const result = {
      changes: [],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'project',
          source: 'ROOT',
          branch: 'develop',
          status: 'DIRTY',
          changes: [],
          untrackedDirectories: ['modules/leftover']
        }
      ]
    };
    const service = { ...gitServiceFixture(), repositories: ref(changeRepositories(result)) };
    const view = renderComponent(WorkspaceGitChanges, {
      service,
      target: { nodeId: 'node', workspaceId: 'workspace' }
    });
    try {
      const row = view
        .findAll('li')
        .find((item) => textContent(item).includes('modules/leftover/'));
      expect(row).toBeDefined();
      expect(textContent(row!)).toContain(
        locale === 'zh-CN' ? '未跟踪目录' : 'Untracked directory'
      );
      expect(textContent(row!)).toContain(
        locale === 'zh-CN'
          ? '此目录在当前仓库中没有文件 Diff。'
          : 'This directory has no file diff in the current repository.'
      );
      expect(view.findAll('button').filter((node) => node.parent === row)).toHaveLength(0);
      expect(view.findAll('li').map(textContent).join(' ')).not.toContain(
        i18n.global.t('generated.workspaceInspector.noUncommittedChanges')
      );
      expect(changeEntries(result)).toEqual([]);
    } finally {
      view.unmount();
    }
  });

  it('renders Git worktree status in the selected locale', async () => {
    localePreferenceService().setLocale(locale);
    const service = {
      changes: ref({}),
      repositories: ref([
        {
          repositoryPath: '',
          repositoryName: 'project',
          source: 'ROOT',
          current: true,
          branch: 'main',
          locked: false,
          prunable: false,
          changes: Array.from({ length: 450 }, (_, index) => ({
            repositoryPath: '',
            repositoryName: 'project',
            source: 'ROOT',
            path: `src/file-${index}.ts`,
            state: 'UNSTAGED',
            change: 'MODIFIED',
            diffAvailable: true
          }))
        },
        {
          repositoryPath: 'limited',
          repositoryName: 'limited',
          source: 'SUBMODULE',
          current: false,
          branch: 'main',
          locked: false,
          prunable: false,
          changesTruncated: true,
          changes: []
        }
      ]),
      worktrees: ref([
        {
          directoryName: 'linked',
          branch: 'feature/test',
          head: 'a'.repeat(40),
          current: false,
          status: 'CLEAN',
          locked: false,
          prunable: false
        }
      ]),
      worktreesTruncated: ref(false),
      discoveryErrors: ref([]),
      changesRefreshing: ref(false),
      changesError: ref(undefined),
      changesFetchFailed: ref(false),
      restoringPath: ref(undefined),
      syncingRepositories: new Set<string>(),
      loadChanges: vi.fn(async () => undefined)
    };
    const app = createSSRApp({
      render: () => h(WorkspaceGitChanges, { service: service as never, target: undefined })
    });
    app.directive('tooltip', {});
    app.use(i18n);
    const html = await renderToString(app);
    expect(html).toContain('linked');
    expect(html).toContain('feature/test');
    expect(html).toContain(i18n.global.t('gitWorktrees.title'));
    expect(html).toContain(i18n.global.t('gitWorktrees.clean'));
    expect(html.match(/class="(?:[^"]*\s)?change-entry(?:\s[^"]*)?"/gu)).toHaveLength(100);
    expect(html).toContain('class="change-append-state"');
    expect(html).not.toContain(i18n.global.t('generated.workspaceInspector.loadMore'));
    expect(html).toContain(i18n.global.t('gitWorktrees.changesTruncated'));
    expect(html).not.toContain(i18n.global.t('generated.workspaceInspector.noUncommittedChanges'));
  });
});
