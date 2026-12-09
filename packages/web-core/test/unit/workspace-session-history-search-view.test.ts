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

function fixture(openSession: WorkbenchSelectionView['openSession']) {
  const scope = effectScope();
  const workspace = ref({ nodeId: 'node-a', workspaceId: 'workspace-a' });
  const ready = ref(true);
  const http = {
    request: vi.fn(async (_path: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      return page(body.query.startsWith('zero') ? [] : [hit]);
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
  it('shows no results only after a successful zero-result search and omits unknown timestamps', async () => {
    localePreferenceService().setLocale('en-US');
    const viewState = fixture(vi.fn(async () => undefined));
    try {
      const searchLandmark = viewState.view
        .findAll('div')
        .find((element) => element.props.role === 'search');
      expect(searchLandmark).toBeDefined();
      expect(searchLandmark?.props['aria-label']).toBeTruthy();

      viewState.service.setSearchQuery('zero results');
      await flushComponent();
      expect(textContent(viewState.view.root)).not.toContain(
        'No matching messages found in main sessions.'
      );

      await viewState.service.search('zero results');
      await flushComponent();
      expect(textContent(viewState.view.root)).toContain(
        'No matching messages found in main sessions.'
      );

      viewState.service.setSearchQuery('needle');
      await flushComponent();
      expect(textContent(viewState.view.root)).not.toContain(
        'No matching messages found in main sessions.'
      );
      await viewState.service.search('needle');
      await flushComponent();

      expect(textContent(viewState.view.root)).toContain('Session A');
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
        historyAnchor: { segmentId: 'segment-a', itemId: 'item-a' },
        markReadAfterOpen: true,
        isHistoryHitCurrent: expect.any(Function)
      });
      const alerts = viewState.view
        .findAll('p')
        .filter((element) => element.props.role === 'alert');
      expect(alerts).toHaveLength(1);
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
        current = options?.isHistoryHitCurrent;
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
        viewState.view.findAll('p').filter((element) => element.props.role === 'alert')
      ).toHaveLength(0);
    } finally {
      viewState.view.unmount();
      viewState.scope.stop();
    }
  });
});
