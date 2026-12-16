import { nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionGroup } from '@myagentroam/protocol';
import type {
  RecentRun,
  WorkbenchNotificationView
} from '../../src/service/workbench-notification-service.js';
import WorkbenchRecentSessionList from '../../src/view/workbench/WorkbenchRecentSessionList.vue?unit-render';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';
import { mountSessionGroupTestComponent } from './support/session-group-tabs-renderer.js';

const originalLocale = localePreferenceService().locale.value;
const mountedApps: { unmount(): void }[] = [];

beforeEach(() => vi.stubGlobal('window', new EventTarget()));
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
  localePreferenceService().setLocale(originalLocale);
});

function run(
  sessionId: string,
  sessionGroup: SessionGroup,
  runIndex: number
): Exclude<RecentRun, { targetType: 'CONVERSATION' }> {
  return {
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    workspaceName: 'Workspace',
    runId: `run-${sessionId}-${runIndex}`,
    sessionId,
    sessionGroup,
    sessionTitle: sessionId,
    userMessage: `Message for ${sessionId}`,
    runner: 'codex',
    status: 'RUNNING',
    createdAt: 100,
    startedAt: 110,
    completedAt: null,
    sortAt: 110,
    updatedAt: 110,
    version: 1
  };
}

describe('Workbench recent session groups', () => {
  it('uses Chat titles and conversation unread state without Workspace identity', () => {
    localePreferenceService().setLocale('en-US');
    const conversationUnreadKind = vi.fn(() => 'urgent' as const);
    const sessionUnreadKind = vi.fn();
    const mounted = mountSessionGroupTestComponent(WorkbenchRecentSessionList, {
      runs: [
        {
          targetType: 'CONVERSATION',
          nodeId: 'n',
          conversationId: 'c',
          sessionTitle: 'Release',
          runId: 'r',
          status: 'RUNNING',
          runner: 'mar-agent',
          createdAt: 1,
          startedAt: 1,
          sortAt: 1,
          completedAt: null,
          updatedAt: 1,
          version: 1
        }
      ],
      sessionUnreadKind,
      conversationUnreadKind,
      runTime: () => 'now'
    });
    mountedApps.push(mounted.app);
    expect(mounted.container.textContent).toContain('Chat: Release');
    expect(conversationUnreadKind).toHaveBeenCalledWith('n', 'c');
    expect(sessionUnreadKind).not.toHaveBeenCalled();
  });
  it.each([
    { locale: 'en-US' as const, canceled: 'Canceled', interrupted: 'Interrupted' },
    { locale: 'zh-CN' as const, canceled: '已取消', interrupted: '已中断' }
  ])(
    'distinguishes user stops from other interruptions in $locale',
    ({ locale, canceled, interrupted }) => {
      localePreferenceService().setLocale(locale);
      const mounted = mountSessionGroupTestComponent(WorkbenchRecentSessionList, {
        runs: [
          {
            ...run('manual-stop', 'MAIN', 1),
            status: 'INTERRUPTED',
            interruptionReason: 'USER_STOP'
          },
          { ...run('other-interruption', 'MAIN', 2), status: 'INTERRUPTED' },
          { ...run('legacy-cancellation', 'MAIN', 3), status: 'CANCELLED' }
        ],
        conversationUnreadKind: () => undefined,
        sessionUnreadKind: () => undefined,
        runTime: () => 'Just now'
      });
      mountedApps.push(mounted.app);
      const list = mounted.container.findAll((node) => node.type === 'ul')[0]!;
      const tags = list.findAll(
        (node) => node.type === 'span' && node.props.get('class') === 'mar-ui-tag mar-activity-tag'
      );
      expect(tags.map((node) => node.textContent)).toEqual([canceled, interrupted, canceled]);
      expect(tags.map((node) => node.props.get('data-type'))).toEqual(['info', 'info', 'info']);
    }
  );

  it('keeps completed neutral, running green, and preserves other status semantics', () => {
    localePreferenceService().setLocale('en-US');
    const statuses: RecentRun['status'][] = [
      'RUNNING',
      'SUCCEEDED',
      'FAILED',
      'CANCELLING',
      'INTERRUPTED',
      'CANCELLED'
    ];
    const mounted = mountSessionGroupTestComponent(WorkbenchRecentSessionList, {
      runs: statuses.map((status, index) => ({ ...run(status, 'MAIN', index), status })),
      conversationUnreadKind: () => undefined,
      sessionUnreadKind: () => undefined,
      runTime: () => 'Just now'
    });
    mountedApps.push(mounted.app);
    const list = mounted.container.findAll((node) => node.type === 'ul')[0]!;
    const tags = list.findAll(
      (node) => node.type === 'span' && node.props.get('class') === 'mar-ui-tag mar-activity-tag'
    );
    expect(tags.map((node) => node.props.get('data-type'))).toEqual([
      'success',
      'info',
      'danger',
      'info',
      'info',
      'info'
    ]);
    expect(tags.map((node) => node.textContent)).toEqual([
      'Running',
      'Completed',
      'Failed',
      'Stopping',
      'Interrupted',
      'Canceled'
    ]);
  });

  it.each([
    { locale: 'en-US' as const, labels: ['Approval', 'Answer', 'Pending'], badge: 'Attention' },
    { locale: 'zh-CN' as const, labels: ['待审批', '待回答', '待处理'], badge: '请留意' }
  ])(
    'shows live request statuses separately from the unread badge in $locale',
    ({ locale, labels, badge }) => {
      localePreferenceService().setLocale(locale);
      const requests = ['APPROVAL', 'USER_INPUT', 'BOTH'] as const;
      const sessionUnreadKind: WorkbenchNotificationView['sessionUnreadKind'] = (
        _nodeId,
        _workspaceId,
        sessionId
      ) => (sessionId === 'BOTH' ? 'reviewRequested' : undefined);
      const mounted = mountSessionGroupTestComponent(WorkbenchRecentSessionList, {
        runs: requests.map((pendingAttention, index) => ({
          ...run(pendingAttention, 'MAIN', index),
          pendingAttention
        })),
        conversationUnreadKind: () => undefined,
        sessionUnreadKind,
        runTime: () => 'Just now'
      });
      mountedApps.push(mounted.app);
      const tags = mounted.container.findAll(
        (node) => node.type === 'span' && node.props.get('class') === 'mar-ui-tag mar-activity-tag'
      );
      expect(tags.map((tag) => tag.textContent)).toEqual(labels);
      expect(tags.map((tag) => tag.props.get('data-type'))).toEqual([
        'warning',
        'warning',
        'warning'
      ]);
      const bothRow = mounted.container.findAll((node) => node.type === 'li')[2]!;
      expect(
        bothRow.findAll((node) => node.props.get('class') === 'mar-unread-text')[0]?.textContent
      ).toBe(badge);
      expect(tags[2]?.textContent).not.toBe(badge);
    }
  );

  it('shows session-scoped unread labels and removes them after reading', async () => {
    localePreferenceService().setLocale('en-US');
    const unread = ref(true);
    const sessionUnreadKind = vi.fn((nodeId: string, workspaceId: string, sessionId: string) =>
      unread.value && nodeId === 'node-1' && workspaceId === 'workspace-1' && sessionId === 'unread'
        ? ('unread' as const)
        : undefined
    );
    const runs: RecentRun[] = [
      { ...run('unread', 'MAIN', 1), status: 'SUCCEEDED' },
      run('read', 'MAIN', 2),
      { ...run('unread', 'MAIN', 3), nodeId: 'other-node' },
      { ...run('unread', 'MAIN', 4), workspaceId: 'other-workspace' }
    ];
    const opened = vi.fn();
    const mounted = mountSessionGroupTestComponent(WorkbenchRecentSessionList, {
      runs,
      conversationUnreadKind: () => undefined,
      sessionUnreadKind,
      runTime: () => 'Just now',
      onOpenRecentRun: opened
    });
    mountedApps.push(mounted.app);
    const list = mounted.container.findAll((node) => node.type === 'ul')[0]!;
    const markers = () =>
      list.findAll((node) => node.props.get('class') === 'mar-unread-label recent-session-unread');
    expect(markers()).toHaveLength(1);
    expect(
      markers()[0]?.findAll((node) => node.props.get('class') === 'mar-unread-text')[0]?.textContent
    ).toBe('Unread');
    expect(sessionUnreadKind).toHaveBeenCalledWith(
      'other-node',
      'workspace-1',
      'unread',
      undefined
    );
    expect(sessionUnreadKind).toHaveBeenCalledWith(
      'node-1',
      'other-workspace',
      'unread',
      undefined
    );
    list.findAll((node) => node.type === 'button')[0]!.invoke('onClick');
    expect(opened).toHaveBeenCalledWith(runs[0]);
    unread.value = false;
    await nextTick();
    expect(markers()).toHaveLength(0);
    expect(list.findAll((node) => node.type === 'button')).toHaveLength(4);
  });
});
