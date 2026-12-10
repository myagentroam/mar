import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
import type { SessionHistorySearchHit, SessionHistorySearchPage } from '@myagentroam/protocol';
import type { ScopedHttpService } from '../../src/service/scoped-http-service.js';
import type { WorkbenchSelectionView } from '../../src/service/workbench-session-selection-service.js';
import { createWorkspaceSessionHistorySearchService } from '../../src/service/workspace-session-history-search-service.js';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';
import { ApiError } from '../../src/util/api-error.js';
import Search from '../../src/view/workspace/WorkspaceSessionHistorySearch.vue?unit-render';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

const originalLocale = localePreferenceService().locale.value;
const hit: SessionHistorySearchHit = {
  sessionId: 'session-a',
  title: 'Session A',
  segmentId: 'segment-a',
  itemId: 'item-a',
  timestamp: null,
  snippet: { before: 'before ', match: 'needle', after: ' after' }
};
const page = (matches: readonly SessionHistorySearchHit[]): SessionHistorySearchPage => ({
  matches: [...matches],
  nextCursor: null,
  partial: false
});

afterEach(() => localePreferenceService().setLocale(originalLocale));

function fixture(
  openSession: WorkbenchSelectionView['openSession'],
  resolvePage: (body: {
    query: string;
    cursor?: string;
  }) => SessionHistorySearchPage | Promise<SessionHistorySearchPage> = (body) =>
    page(body.query.startsWith('zero') ? [] : [hit])
) {
  const scope = effectScope();
  const workspace = ref({ nodeId: 'node-a', workspaceId: 'workspace-a' });
  const ready = ref(true);
  const http = {
    request: vi.fn(async (_path: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return body.scan?.cancel ? page([]) : resolvePage(body);
    })
  } as unknown as ScopedHttpService;
  const service = scope.run(() =>
    createWorkspaceSessionHistorySearchService({ http, workspace, ready })
  )!;
  const view = renderComponent(Search, {
    service,
    enabled: true,
    active: true,
    openSession
  });
  return { scope, service, view };
}

function resultButton(view: ReturnType<typeof renderComponent>) {
  return view
    .findAll('button')
    .find((button) => String(button.props.class).includes('session-history-search__result'))!;
}

describe('Workspace session history search view', () => {
  it('ignores empty or whitespace-only submissions without field validation', async () => {
    const viewState = fixture(vi.fn(async () => undefined));
    const search = vi.spyOn(viewState.service, 'search');
    try {
      const input = viewState.view
        .findAll('MarInput')
        .find((node) => node.props.role === 'searchbox');
      expect(input).toBeDefined();
      expect(input?.props.required).toBeFalsy();
      const form = viewState.view.findAll('form')[0]!;
      for (const query of ['', '   ']) {
        viewState.service.setSearchQuery(query);
        await flushComponent();
        await trigger(form, 'onSubmit', { preventDefault: vi.fn() });
      }
      expect(search).not.toHaveBeenCalled();
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });

  it('uses the shared loading status for the first request and automatic continuation', async () => {
    localePreferenceService().setLocale('en-US');
    const first = Promise.withResolvers<SessionHistorySearchPage>();
    const next = Promise.withResolvers<SessionHistorySearchPage>();
    const viewState = fixture(
      vi.fn(async () => undefined),
      ({ cursor }) => (cursor === undefined ? first.promise : next.promise)
    );
    const statuses = () =>
      [...viewState.view.findAll('p'), ...viewState.view.findAll('span')].filter(
        (node) => node.props.role === 'status'
      );
    const expectSearchStatus = () => {
      const nodes = statuses();
      expect(nodes.map((status) => textContent(status).trim())).toEqual(['Loading…']);
      for (let ancestor = nodes[0]!.parent; ancestor !== null; ancestor = ancestor.parent)
        expect(ancestor.props['aria-busy']).not.toBe(true);
    };
    try {
      const searching = viewState.service.search('needle');
      await flushComponent();
      expectSearchStatus();
      first.resolve({ ...page([hit]), nextCursor: 'more' });
      await searching;

      const continuing = viewState.service.loadMore();
      await flushComponent();
      expectSearchStatus();
      expect(resultButton(viewState.view).props.disabled).toBe(false);
      next.resolve(page([]));
      await continuing;
      await flushComponent();
      expect(statuses()).toHaveLength(0);
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });

  it('keeps the initial read retry in place while it loads', async () => {
    localePreferenceService().setLocale('en-US');
    const next = Promise.withResolvers<SessionHistorySearchPage>();
    let attempts = 0;
    const viewState = fixture(
      vi.fn(async () => undefined),
      () => {
        if (++attempts === 1) throw new ApiError('SESSION_HISTORY_UNAVAILABLE', 'Try again.');
        return next.promise;
      }
    );
    const retryButton = () =>
      viewState.view
        .findAll('button')
        .find((element) => String(element.props.class).includes('mar-region-retry-action'));
    try {
      await viewState.service.search('needle');
      await flushComponent();
      const retry = retryButton()!;
      expect(textContent(retry)).toContain('Failed to load. Retry');
      expect(retry.props['aria-description']).toContain('SESSION_HISTORY_UNAVAILABLE');

      const pending = trigger(retry, 'onClick');
      await flushComponent();
      expect(attempts).toBe(2);
      expect(retryButton()).toBe(retry);
      expect(retry.props['aria-busy']).toBe(true);
      expect(textContent(retry)).toContain('Loading…');
      next.resolve(page([hit]));
      await pending;
      expect(retryButton()).toBeUndefined();
      expect(resultButton(viewState.view)).toBeDefined();
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });

  it.each([{ matches: [] }, { matches: [hit] }])(
    'keeps legacy continuation silent until the last page arrives ($matches.length hits)',
    async ({ matches }) => {
      localePreferenceService().setLocale('en-US');
      const viewState = fixture(
        vi.fn(async () => undefined),
        ({ cursor }) =>
          cursor === undefined
            ? { ...page([]), nextCursor: 'more', partial: true }
            : { ...page(matches), partial: true }
      );
      try {
        await viewState.service.search('needle');
        await flushComponent();
        const initial = textContent(viewState.view.root);
        expect(initial).not.toContain('Load more results');
        expect(
          viewState.view
            .findAll('div')
            .some((node) => String(node.props.class).includes('mar-list-append-state'))
        ).toBe(true);
        expect(initial).not.toContain('Some session history could not be searched');
        expect(initial).not.toContain('No matching messages');

        await viewState.service.loadMore();
        await flushComponent();
        const final = textContent(viewState.view.root);
        expect(final).not.toContain('Load more results');
        expect(final).toContain(
          matches.length > 0 ? 'Session A' : 'No matches in the history searched.'
        );
        expect(final).not.toContain('Some session history could not be searched');
      } finally {
        viewState.view.unmount();
        viewState.scope.stop();
      }
    }
  );

  it('shows the display limit but no separate coverage warning', async () => {
    localePreferenceService().setLocale('en-US');
    const progress = Promise.withResolvers<SessionHistorySearchPage>();
    const refresh = Promise.withResolvers<SessionHistorySearchPage>();
    let request = 0;
    const viewState = fixture(
      vi.fn(async () => undefined),
      () => {
        if (++request === 2) return progress.promise;
        if (request === 3) return refresh.promise;
        return { ...page([hit]), partial: true, scan: { offset: 1, done: true, truncated: true } };
      }
    );
    const warning = () =>
      viewState.view.findAll('div').find((node) => node.props['data-type'] === 'warning');
    try {
      await viewState.service.search('needle');
      await flushComponent();
      const result = textContent(viewState.view.root);
      expect(result).toContain('Session A');
      expect(result).not.toContain('Some session history could not be searched');
      expect(result).toContain('Showing only 100 matches.');
      const originalWarning = warning();
      expect(originalWarning).toBeDefined();
      expect(
        viewState.view.findAll('svg').some((node) => node.props['data-mar-icon'] === 'warning')
      ).toBe(true);

      const refreshing = viewState.service.search('needle');
      await flushComponent();
      expect(resultButton(viewState.view)).toBeDefined();
      expect(warning()).toBe(originalWarning);
      progress.resolve({ ...page([]), scan: { offset: 0, done: false } });
      await flushComponent();
      expect(viewState.service.scanning.value).toBe(true);
      expect(warning()).toBe(originalWarning);

      refresh.resolve({ ...page([hit]), scan: { offset: 1, done: true } });
      await refreshing;
      await flushComponent();
      expect(warning()).toBeUndefined();
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });

  it('shows no results only after a successful zero-result search and omits unknown timestamps', async () => {
    localePreferenceService().setLocale('en-US');
    const viewState = fixture(vi.fn(async () => undefined));
    try {
      const searchLandmark = viewState.view
        .findAll('form')
        .find((element) => element.props.role === 'search');
      expect(searchLandmark).toBeDefined();
      expect(searchLandmark?.props['aria-label']).toBeTruthy();

      viewState.service.setSearchQuery('zero results');
      await flushComponent();
      expect(textContent(viewState.view.root)).not.toContain('No matches in the history searched.');

      await viewState.service.search('zero results');
      await flushComponent();
      expect(textContent(viewState.view.root)).toContain('No matches in the history searched.');

      viewState.service.setSearchQuery('needle');
      await flushComponent();
      expect(textContent(viewState.view.root)).not.toContain('No matches in the history searched.');
      await viewState.service.search('needle');
      await flushComponent();

      expect(textContent(viewState.view.root)).toContain('Session A');
      expect(textContent(viewState.view.root)).not.toContain(
        'Some session history could not be searched'
      );
      expect(viewState.view.findAll('time')).toHaveLength(0);
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });

  it('shows one localized inline error when opening a hit rejects', async () => {
    localePreferenceService().setLocale('en-US');
    const failure = new ApiError(
      'SESSION_HISTORY_ANCHOR_NOT_FOUND',
      'The requested history anchor no longer exists.'
    );
    const openSession = vi.fn(async () => {
      throw failure;
    });
    const viewState = fixture(openSession);
    try {
      await viewState.service.search('needle');
      await flushComponent();

      await trigger(resultButton(viewState.view), 'onClick');

      expect(openSession).toHaveBeenCalledWith('session-a', {
        message: {
          anchor: { segmentId: 'segment-a', itemId: 'item-a' },
          match: 'needle',
          isCurrent: expect.any(Function)
        },
        markReadAfterOpen: true
      });
      const alerts = viewState.view
        .findAll('div')
        .filter((element) => element.props.role === 'alert');
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.props['data-type']).toBe('error');
      expect(textContent(alerts[0]!)).toContain(
        'This message can no longer be located. Search again.'
      );
      expect(textContent(alerts[0]!)).toContain('SESSION_HISTORY_ANCHOR_NOT_FOUND');
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });

  it('ignores a late open failure after the query changes', async () => {
    let rejectOpen!: (failure: unknown) => void;
    let current: (() => boolean) | undefined;
    const openSession = vi.fn(
      (...[, options]: Parameters<WorkbenchSelectionView['openSession']>) => {
        current = options?.message?.isCurrent;
        return new Promise<void>((_resolve, reject) => {
          rejectOpen = reject;
        });
      }
    );
    const viewState = fixture(openSession);
    try {
      await viewState.service.search('needle');
      await flushComponent();

      const pendingOpen = trigger(resultButton(viewState.view), 'onClick');
      expect(openSession).toHaveBeenCalledOnce();
      expect(current?.()).toBe(true);
      viewState.service.setSearchQuery('a newer draft');
      expect(current?.()).toBe(false);
      rejectOpen(new Error('stale history anchor'));
      await pendingOpen;
      await flushComponent();

      expect(
        viewState.view.findAll('div').filter((element) => element.props.role === 'alert')
      ).toHaveLength(0);
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });
});
