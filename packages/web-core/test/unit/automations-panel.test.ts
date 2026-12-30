import { apiErrorFromResponse } from '../../src/util/api-error.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import { createAutomationSessionTitles } from '../../src/service/automation-session-titles.js';
import { automationClient } from '../../src/service/automation-client.js';
import type {
  AutomationCardSummary,
  AutomationInvalidation,
  AutomationLink
} from '../../src/service/automation-client.js';
import { i18n } from '../../src/service/locale-preference-service.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import AutomationsPanel from '../../src/view/automation/AutomationsPanel.vue?unit-render';
import {
  parseTriggerDraft,
  pickerDate,
  triggerDraft
} from '../../src/view/automation/scheduled-time-draft.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));

const originalLocale = i18n.global.locale.value;
beforeEach(() => {
  vi.mocked(showMessage).mockClear();
  i18n.global.locale.value = 'en-US';
  vi.stubGlobal('Document', class {});
  vi.stubGlobal('ShadowRoot', class {});
});
afterEach(() => {
  i18n.global.locale.value = originalLocale;
  vi.unstubAllGlobals();
});

const scope = { nodeId: 'a', workspaceId: 'work' };
const task = {
  ...scope,
  id: 'same-id',
  name: 'Task A',
  nodeName: 'Node A',
  workspaceName: 'project',
  sessionId: 'session',
  sessionTitle: 'Build session',
  targetKind: 'existing' as const,
  enabled: true,
  nextRunAt: null,
  mine: true,
  ownerName: 'Owner'
};
const history = {
  ...scope,
  nodeName: task.nodeName,
  workspaceName: task.workspaceName,
  taskId: task.id,
  occurrenceId: 'record',
  dueAt: 1000,
  state: 'SUCCEEDED',
  name: task.name,
  reason: null,
  startedAt: 1001,
  endedAt: 2000,
  run: null
};
const historyPage = (items: (typeof history)[], page = 1, total = items.length, pageSize = 20) => ({
  items,
  page,
  pageSize,
  total,
  hasMore: page * pageSize < total,
  unavailableNodeIds: []
});
const node = { id: 'a', name: 'Node A', connected: true, supported: true };
const taskPage = (
  items: AutomationCardSummary[],
  page = 1,
  total = items.length,
  pageSize = 20
) => ({
  items,
  nodes: [node],
  page,
  pageSize,
  total,
  hasMore: page * pageSize < total,
  unavailableNodeIds: []
});
const sessionContext = { scope: { ...scope, sessionId: 'session' }, title: 'Build checks' };
const button = (view: ReturnType<typeof renderComponent>, label: string) =>
  view.findAll('MarButton').find((item) => textContent(item).trim() === label)!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('Automations workbench', () => {
  it('resets task search, ignores late results and keeps the ownership filter', async () => {
    const slow = deferred<ReturnType<typeof taskPage>>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(taskPage([task]))
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(taskPage([]))
      .mockResolvedValueOnce(taskPage([task]));
    const view = renderComponent(AutomationsPanel, { request, section: 'mine', ownership: 'all' });
    try {
      await flushComponent();
      const search = view.findAll('MarInput')[0]!;
      await trigger(search, 'onUpdate:modelValue', ' Task ');
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      const params = new URL(request.mock.calls[1]![0], 'https://example.org').searchParams;
      expect(Object.fromEntries(params)).toMatchObject({ mine: 'false', q: 'Task', page: '1' });
      await trigger(search, 'onUpdate:modelValue', 'missing');
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
      expect(request.mock.calls[1]![1].signal.aborted).toBe(true);
      slow.resolve(taskPage([task]));
      await flushComponent();
      expect(view.findAll('h3')).toHaveLength(0);
      expect(view.findAll('p').map(textContent).join(' ')).toContain('No matching tasks');
      await trigger(search, 'onUpdate:modelValue', '');
      await flushComponent();
      expect(request.mock.calls[3]![0]).not.toContain('q=');
      expect(view.findAll('h3').map(textContent)).toEqual(['Task A']);
    } finally {
      view.unmount();
    }
  });

  it('labels task states independently of the displayed next execution time', async () => {
    const nextRunAt = new Date(2028, 1, 29, 0, 5, 42).getTime();
    const request = vi.fn().mockResolvedValue(
      taskPage([
        { ...task, id: 'enabled', nextRunAt },
        { ...task, id: 'paused', enabled: false },
        { ...task, id: 'finished' },
        { ...task, id: 'unbound', targetKind: 'unbound', enabled: false },
        { ...task, id: 'offline', offline: true, nextRunAt }
      ])
    );
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      expect(view.findAll('MarTag').map((tag) => [textContent(tag), tag.props.type])).toEqual([
        ['Enabled', 'success'],
        ['Paused', 'info'],
        ['Schedule finished', 'info'],
        ['Session needs rebinding', 'warning'],
        ['Offline', 'warning']
      ]);
      const times = view.findAll('time');
      expect(times.map(textContent)).toEqual(['2028-02-29 00:05', '2028-02-29 00:05']);
      expect(times.map((time) => time.props.datetime)).toEqual([
        new Date(nextRunAt).toISOString(),
        new Date(nextRunAt).toISOString()
      ]);
    } finally {
      view.unmount();
    }
  });

  it('batches 20 distinct titles in one Workspace without reading individual sessions', async () => {
    const sessionIds = Array.from({ length: 20 }, (_, i) => 's' + i);
    const request = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path.startsWith('/api/automations?'))
        return taskPage(
          sessionIds.map((id) => ({ ...task, id, sessionId: id, sessionTitle: null }))
        );
      if (path === '/api/agent-sessions/titles')
        return {
          titles: sessionIds
            .slice(1)
            .reverse()
            .map((id) => ({ id, title: 'Title ' + id }))
        };
      throw new Error('Unexpected single read');
    });
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      expect(request).toHaveBeenCalledTimes(2);
      const [path, init] = request.mock.calls[1]!;
      expect(path).toBe('/api/agent-sessions/titles');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ ...scope, sessionIds });
      expect(button(view, 'Title s19')).toBeDefined();
      expect(button(view, 'Existing session')).toBeDefined();
    } finally {
      view.unmount();
    }
  });

  it('does not fan out a batch when the compatibility flag is false', async () => {
    const client = automationClient(vi.fn().mockResolvedValue({ unsupported: false }));
    const single = vi.spyOn(client, 'sessionTitle');
    const queue = createAutomationSessionTitles(client);
    queue.load(['one', 'two'].map((id) => ({ ...task, id, sessionId: id, sessionTitle: null })));
    await flushComponent();
    expect(single).not.toHaveBeenCalled();
    queue.reset();
  });

  it.each([true, false])(
    'only retries individually on an explicit legacy response (legacy: %s)',
    async (legacy) => {
      const request = vi.fn(async (path: string) => {
        if (path.startsWith('/api/automations?'))
          return taskPage(
            ['one', 'two'].map((id) => ({ ...task, id, sessionId: id, sessionTitle: null }))
          );
        if (path === '/api/agent-sessions/titles') {
          if (legacy) return { unsupported: true };
          throw new Error('Node disconnected');
        }
        return { session: { ...scope, externalSessionId: 'one', customTitle: 'First' } };
      });
      const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
      try {
        await flushComponent();
        expect(request).toHaveBeenCalledTimes(legacy ? 4 : 2);
        expect(button(view, legacy ? 'First' : 'Existing session')).toBeDefined();
      } finally {
        view.unmount();
      }
    }
  );

  it('shares pending and completed title reads with appended pages and splits at 100 IDs', async () => {
    const response = deferred<{ titles: { id: string; title: string }[] }>();
    const client = automationClient(vi.fn());
    const read = vi.spyOn(client, 'sessionTitles').mockReturnValue(response.promise);
    const queue = createAutomationSessionTitles(client);
    const cards = Array.from({ length: 102 }, (_, i) => ({
      ...task,
      id: String(i),
      sessionId: String(i),
      sessionTitle: null
    }));
    const pending = { ...cards[0]!, id: 'pending' };
    const completed = { ...cards[0]!, id: 'completed' };
    queue.load(cards);
    queue.load([pending]);
    expect(read.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 2]);
    response.resolve({ titles: [{ id: '0', title: 'Updated' }] });
    await flushComponent();
    queue.load([completed]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(pending.sessionTitle).toBe('Updated');
    expect(completed.sessionTitle).toBe('Updated');
    queue.reset();
  });

  it('bounds title requests across workspaces and drops queued reads on unmount', async () => {
    const pending = Array.from({ length: 20 }, () => deferred<unknown>());
    const signals: AbortSignal[] = [];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/automations?'))
        return taskPage(
          pending.map((_, i) => ({
            ...task,
            id: String(i),
            workspaceId: 'w' + i,
            sessionTitle: null
          }))
        );
      const index = signals.length;
      signals.push(init!.signal!);
      return pending[index]!.promise;
    });
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      expect(signals).toHaveLength(4);
      pending[1]!.reject(new Error('Unavailable'));
      await flushComponent();
      expect(signals).toHaveLength(5);
    } finally {
      view.unmount();
    }
    for (const item of pending) item.resolve({});
    await flushComponent();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(signals).toHaveLength(5);
  });

  it('resolves online work titles once per binding and keeps failed lookups usable', async () => {
    const bound = { ...task, sessionTitle: null };
    const request = vi.fn(async (path: string) => {
      if (path === '/api/agent-sessions/session?nodeId=a&workspaceId=work')
        return {
          session: {
            ...scope,
            externalSessionId: 'session',
            customTitle: 'Nightly checks',
            runnerTitle: 'Original'
          }
        };
      if (path.startsWith('/api/agent-sessions/')) throw new Error('Session unavailable');
      return taskPage([
        bound,
        { ...bound, id: 'copy' },
        { ...bound, id: 'other', nodeId: 'b' },
        { ...bound, id: 'offline', offline: true, nodeId: 'c' }
      ]);
    });
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      expect(
        view.findAll('MarButton').filter((item) => textContent(item).trim() === 'Nightly checks')
      ).toHaveLength(2);
      expect(button(view, 'Existing session')).toBeDefined();
      expect(request).toHaveBeenCalledTimes(3);
      expect(showMessage).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it('keeps task details, history and deletion available when the Node is offline', async () => {
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/api/automation-runs?')) return historyPage([history]);
      if (path.startsWith('/api/automations/same-id?'))
        return { task: { ...task, revision: 7, triggers: [] }, proposals: [] };
      return { ...taskPage([{ ...task, offline: true }]), nodes: [{ ...node, connected: false }] };
    });
    const taskView = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      expect(button(taskView, 'Execution records')).toBeUndefined();
      await trigger(button(taskView, task.name), 'onClick');
      expect(button(taskView, 'Delete task').props.disabled).toBe(false);
      expect(button(taskView, 'Save').props.disabled).toBe(true);
      const reads = () =>
        request.mock.calls.filter(([path]) => path.startsWith('/api/automation-runs?'));
      expect(reads()).toHaveLength(0);
      const tabs = taskView.findAll('MarTabs')[0]!;
      await trigger(tabs, 'onUpdate:modelValue', 'history');
      expect(reads()).toHaveLength(1);
      expect(reads()[0]![0]).toContain('nodeId=a&workspaceId=work&taskId=same-id');
      expect(taskView.findAll('MarTable')[0]?.props.data).toMatchObject([history]);
      await trigger(tabs, 'onUpdate:modelValue', 'task');
      expect(taskView.findAll('MarTable')).toHaveLength(0);
      expect(button(taskView, 'Save').props.disabled).toBe(true);
    } finally {
      taskView.unmount();
    }
  });

  it('refreshes the creation catalog when reopening the same session scope', async () => {
    const request = vi.fn().mockResolvedValue(taskPage([]));
    const props = reactive({ request, section: 'mine', session: sessionContext });
    const view = renderComponent(AutomationsPanel, props);
    try {
      await flushComponent();
      expect(button(view, 'New automation').props.disabled).toBe(false);
      props.session = { ...sessionContext, scope: { ...sessionContext.scope } };
      await flushComponent();
      expect(button(view, 'New automation').props.disabled).toBe(false);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
    }
  });

  it('enables creation only after the target catalog includes an online supported node', async () => {
    const first = deferred<ReturnType<typeof taskPage>>();
    const second = deferred<ReturnType<typeof taskPage>>();
    const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      expect(button(view, 'New automation').props.disabled).toBe(true);
      first.resolve({
        ...taskPage([]),
        nodes: [
          { ...node, connected: false },
          { ...node, id: 'b', supported: false }
        ]
      });
      await flushComponent();
      expect(button(view, 'New automation').props.disabled).toBe(true);
      const refresh = trigger(button(view, 'Refresh'), 'onClick');
      second.resolve(taskPage([]));
      await refresh;
      expect(button(view, 'New automation').props.disabled).toBe(false);

      const pending = deferred<ReturnType<typeof taskPage>>();
      request.mockReturnValueOnce(pending.promise);
      const reloading = trigger(button(view, 'Refresh'), 'onClick');
      await flushComponent();
      expect(button(view, 'Refresh').props.disabled).toBe(true);
      expect(button(view, 'New automation').props.disabled).toBe(false);
      pending.resolve({ ...taskPage([]), nodes: [] });
      await reloading;
      expect(button(view, 'New automation').props.disabled).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['mine', 'owned', false, 'My automations', 'View and manage your automations.'],
    ['mine', 'all', false, 'My automations', 'View all automations you have access to.'],
    ['mine', 'owned', true, 'Session automations', 'Current session: Build checks'],
    ['history', 'all', true, 'Execution records', 'See when automations ran and how they ended.']
  ] as const)(
    'identifies the %s section and %s ownership with a title and summary (session context: %s)',
    async (section, ownership, sessionScoped, title, summary) => {
      const request = vi.fn().mockResolvedValue(taskPage([]));
      const onShowAllSchedules = vi.fn();
      const view = renderComponent(AutomationsPanel, {
        request,
        section,
        ownership,
        session: sessionScoped ? sessionContext : undefined,
        onShowAllSchedules
      });
      try {
        await flushComponent();
        const [header] = view.findAll('header');
        const [heading, description] = header!.children;
        expect(heading?.type).toBe('h2');
        expect(textContent(heading!)).toBe(title);
        expect(description?.type).toBe('p');
        expect(textContent(description!)).toBe(summary);
        expect(header!.parent?.props['aria-labelledby']).toBe(heading?.props.id);
        const globalFilters = view.findAll('div').filter((node) => node.props.role === 'search');
        expect(globalFilters).toHaveLength(section === 'mine' && !sessionScoped ? 1 : 0);
        if (section === 'mine') {
          const expectedQuery = sessionScoped
            ? 'nodeId=a&workspaceId=work&sessionId=session&mine=false&page=1'
            : `mine=${ownership === 'owned'}&page=1`;
          expect(request.mock.calls[0]?.[0]).toBe(`/api/automations?${expectedQuery}`);
        }
        if (section === 'mine' && sessionScoped) {
          const back = view
            .findAll('button')
            .find((node) => textContent(node) === 'View all automations');
          expect(back).toBeDefined();
          await trigger(back!, 'onClick');
          expect(onShowAllSchedules).toHaveBeenCalledOnce();
          expect(textContent(view.root)).toContain('No automations for this session.');
        }
      } finally {
        view.unmount();
      }
    }
  );

  it('keeps each run time independent and validates an unfinished selection', () => {
    const a = triggerDraft(1);
    a.kind = 'weekly';
    a.weekdays = [1, 3, 5];
    a.time = '10:00';
    const b = triggerDraft(2);
    b.date = new Date(2028, 1, 29);
    b.time = '14:30';
    expect(parseTriggerDraft(a)).toEqual({
      success: true,
      data: { kind: 'weekly', weekdays: [1, 3, 5], time: '10:00' }
    });
    expect(parseTriggerDraft(b)).toEqual({
      success: true,
      data: { kind: 'once', date: '2028-02-29', time: '14:30' }
    });
    a.time = null;
    b.date = null;
    expect(parseTriggerDraft(a).success).toBe(false);
    expect(parseTriggerDraft(b).success).toBe(false);
  });

  it('round-trips a civil date, using a node suggestion until the user picks a date', () => {
    const saved = { kind: 'once' as const, date: '2028-02-29', time: '00:00' };
    const draft = triggerDraft(1, saved);
    draft.suggestedDate = pickerDate('2028-02-28');
    expect(draft.date?.getDate()).toBe(29);
    expect(parseTriggerDraft(draft)).toEqual({ success: true, data: saved });
    draft.date = null;
    expect(parseTriggerDraft(draft)).toEqual({
      success: true,
      data: { ...saved, date: '2028-02-28' }
    });
    draft.kind = 'daily';
    expect(parseTriggerDraft(draft)).toEqual({
      success: true,
      data: { kind: 'daily', time: '00:00' }
    });
  });

  it('restores selected month days without mutating the saved trigger', () => {
    const saved = { kind: 'monthly' as const, time: '23:59', monthDays: [15, 31] };
    const draft = triggerDraft(1, saved);
    expect(parseTriggerDraft(draft)).toEqual({ success: true, data: saved });
    draft.monthDays.splice(0);
    expect(parseTriggerDraft(draft).success).toBe(false);
    expect(saved.monthDays).toEqual([15, 31]);
  });

  it('defaults hourly to the hour and round-trips multiple minutes without a clock field', () => {
    const draft = triggerDraft(1);
    draft.kind = 'hourly';
    draft.time = '10:30';
    expect(parseTriggerDraft(draft)).toEqual({
      success: true,
      data: { kind: 'hourly', minutes: [0] }
    });

    const saved = { kind: 'hourly' as const, minutes: [15, 45, 15] };
    const restored = triggerDraft(1, saved);
    expect(restored.minutes).toEqual([15, 45]);
    expect(parseTriggerDraft(restored)).toEqual({
      success: true,
      data: { kind: 'hourly', minutes: [15, 45] }
    });
    restored.minutes.splice(0);
    expect(parseTriggerDraft(restored).success).toBe(false);
    expect(saved.minutes).toEqual([15, 45, 15]);
  });

  it('addresses colliding task and occurrence IDs using their originating nodes', async () => {
    const request = vi.fn().mockResolvedValue({});
    const client = automationClient(request);
    const b = { ...scope, nodeId: 'b', id: 'same-id' };
    const read = new AbortController();
    await client.detail(task, read.signal);
    await client.update(b, 4, { objective: 'Only B changes' });
    await client.occurrence({ ...history, nodeId: 'b' }, read.signal);
    expect(request.mock.calls).toMatchObject([
      ['/api/automations/same-id?nodeId=a&workspaceId=work', { signal: read.signal }],
      ['/api/automations/same-id', { method: 'PUT' }],
      ['/api/automation-runs/record?nodeId=b&workspaceId=work', { signal: read.signal }]
    ]);
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
      nodeId: 'b',
      workspaceId: 'work',
      expectedRevision: 4,
      patch: { objective: 'Only B changes' }
    });
  });

  it('retains history on transient failure and retires it only on access loss', async () => {
    const error = new Error('History unavailable');
    const request = vi
      .fn()
      .mockResolvedValueOnce(historyPage([history], 1, 2, 1))
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(apiErrorFromResponse({}, 403))
      .mockResolvedValueOnce(historyPage([history]));
    const view = renderComponent(AutomationsPanel, { request, section: 'history' });
    try {
      await flushComponent();
      expect(view.findAll('MarPagination')).toHaveLength(1);
      await trigger(button(view, 'Refresh'), 'onClick');
      expect(view.findAll('MarTable')[0]?.props.data).toMatchObject([history]);
      expect(view.findAll('MarPagination')).toHaveLength(1);
      expect(showMessage).toHaveBeenCalledExactlyOnceWith('Refresh failed', 'error', error);
      await trigger(button(view, 'Refresh'), 'onClick');
      expect(view.findAll('MarTable')[0]?.props.data).toEqual([]);
      expect(view.findAll('MarPagination')).toHaveLength(0);
      expect(showMessage).toHaveBeenCalledTimes(1);
      expect(textContent(view.root)).not.toContain(error.message);
      await trigger(button(view, 'Retry'), 'onClick');
      expect(view.findAll('MarTable')[0]?.props.data).toMatchObject([history]);
    } finally {
      view.unmount();
    }
  });

  it('keeps the current history page on a failed load and retries only the selected task', async () => {
    const runs = vi
      .fn()
      .mockResolvedValueOnce(historyPage([history], 1, 2, 1))
      .mockRejectedValueOnce(new Error('Second page unavailable'))
      .mockResolvedValueOnce(
        historyPage([{ ...history, occurrenceId: 'another', name: 'Older record' }], 2, 2, 1)
      )
      .mockResolvedValueOnce(historyPage([history], 1, 2, 1));
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/api/automation-runs?')) return runs(path);
      if (path.startsWith('/api/automations/same-id?'))
        return { task: { ...task, triggers: [] }, proposals: [] };
      if (path.startsWith('/api/workspaces?')) return { workspaces: [] };
      if (path.startsWith('/api/agent-sessions?')) return { sessions: [], nextCursor: null };
      return taskPage([task]);
    });
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      await trigger(button(view, task.name), 'onClick');
      await trigger(view.findAll('MarTabs')[0]!, 'onUpdate:modelValue', 'history');
      expect(runs.mock.calls[0]?.[0]).toContain('taskId=same-id');
      expect(runs.mock.calls[0]?.[0]).toContain('mine=false');
      const pager = () => view.findAll('MarPagination').at(-1)!;
      expect(pager().props).toMatchObject({ currentPage: 1, total: 2, pageSize: 1 });
      await trigger(pager(), 'onCurrentChange', 2);
      expect(showMessage).toHaveBeenCalledExactlyOnceWith(
        'Second page unavailable',
        'error',
        expect.any(Error)
      );
      expect(view.findAll('MarTable')[0]?.props.data).toMatchObject([history]);
      expect(pager().props.currentPage).toBe(1);
      await trigger(pager(), 'onCurrentChange', 2);
      expect(runs.mock.calls[1]?.[0]).toEqual(runs.mock.calls[2]?.[0]);
      expect(runs.mock.calls[1]?.[0]).toContain('page=2');
      expect(view.findAll('MarTable')[0]?.props.data).toMatchObject([
        { occurrenceId: 'another', name: 'Older record' }
      ]);
      expect(pager().props).toMatchObject({ currentPage: 2, total: 2, pageSize: 1 });
      await trigger(pager(), 'onCurrentChange', 1);
      expect(runs.mock.calls[3]?.[0]).toEqual(runs.mock.calls[0]?.[0]);
      expect(view.findAll('MarTable')[0]?.props.data).toMatchObject([history]);
    } finally {
      view.unmount();
    }
  });

  it('replaces desktop cards and drops an obsolete page when the task scope changes', async () => {
    const second = { ...task, id: 'second', name: 'Task B' };
    const stale = deferred<ReturnType<typeof taskPage>>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(taskPage([task], 1, 2, 1))
      .mockResolvedValueOnce(taskPage([second], 2, 2, 1))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(taskPage([task]));
    const props = reactive<{
      request: typeof request;
      section: 'mine';
      ownership: 'owned' | 'all';
    }>({
      request,
      section: 'mine',
      ownership: 'owned'
    });
    const view = renderComponent(AutomationsPanel, props);
    try {
      await flushComponent();
      const pager = () => view.findAll('MarPagination')[0]!;
      const cards = () => view.findAll('h3').map(textContent);
      expect(cards()).toEqual([task.name]);
      await trigger(pager(), 'onCurrentChange', 2);
      expect(cards()).toEqual([second.name]);
      expect(pager().props.currentPage).toBe(2);
      await trigger(pager(), 'onCurrentChange', 1);
      props.ownership = 'all';
      await flushComponent();
      stale.resolve(taskPage([{ ...task, name: 'Stale' }]));
      await flushComponent();
      expect(request.mock.calls[2]?.[1].signal.aborted).toBe(true);
      expect(request.mock.calls.map(([path]) => path)).toEqual([
        '/api/automations?mine=true&page=1',
        '/api/automations?mine=true&page=2',
        '/api/automations?mine=true&page=1',
        '/api/automations?mine=false&page=1'
      ]);
      expect(cards()).toEqual([task.name]);
      expect(pager().props).toMatchObject({ currentPage: 1, total: 1 });
    } finally {
      view.unmount();
    }
  });

  it('retires cards and creation access on denial and recovers through retry', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(taskPage([task]))
      .mockRejectedValueOnce(apiErrorFromResponse({}, 403))
      .mockResolvedValueOnce(taskPage([task]));
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain(task.name);
      await trigger(button(view, 'Refresh'), 'onClick');
      await flushComponent();
      expect(textContent(view.root)).not.toContain(task.name);
      expect(button(view, 'New automation').props.disabled).toBe(true);
      await trigger(button(view, 'Retry'), 'onClick');
      await flushComponent();
      expect(textContent(view.root)).toContain(task.name);
    } finally {
      view.unmount();
    }
  });

  it('ignores a late list after unmount and never treats read failure as an empty create dialog', async () => {
    const read = deferred<unknown>();
    const request = vi
      .fn()
      .mockReturnValueOnce(read.promise)
      .mockRejectedValueOnce(new Error('Forbidden'));
    const first = renderComponent(AutomationsPanel, { request, section: 'mine' });
    first.unmount();
    expect(request.mock.calls[0]?.[1].signal.aborted).toBe(true);
    const second = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      read.resolve(taskPage([task]));
      await flushComponent();
      expect(textContent(second.root)).toContain('Failed to load');
      expect(button(second, 'Retry')).toBeDefined();
      expect(textContent(second.root)).not.toContain('Forbidden');
      expect(textContent(second.root)).not.toContain(task.name);
      expect(button(second, 'New automation').props.disabled).toBe(true);
    } finally {
      second.unmount();
    }
  });

  it('keeps the mobile card append target through a failed manual refresh', async () => {
    const second = { ...task, id: 'second', name: 'Second task' };
    const request = vi
      .fn()
      .mockResolvedValueOnce(taskPage([task], 1, 2, 1))
      .mockRejectedValueOnce(new Error('Append failed'))
      .mockRejectedValueOnce(new Error('Refresh failed'))
      .mockResolvedValueOnce(taskPage([second], 2, 2, 1));
    let notify: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const view = renderComponent(AutomationsPanel, { request, section: 'mine', mobile: true });
    try {
      await flushComponent();
      notify?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      await flushComponent();
      expect(button(view, 'Failed to load. Retry')).toBeDefined();
      await trigger(button(view, 'Refresh'), 'onClick');
      expect(showMessage).toHaveBeenCalledTimes(1);
      await trigger(button(view, 'Failed to load. Retry'), 'onClick');
      expect(
        request.mock.calls.map(([path]) =>
          new URL(path, 'https://test.invalid').searchParams.get('page')
        )
      ).toEqual(['1', '2', '1', '2']);
      expect(view.findAll('h3').map(textContent)).toEqual([task.name, second.name]);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('restarts mobile cards from the first page when the server clamps an append', async () => {
    const second = { ...task, id: 'second', name: 'Second task' };
    const current = { ...task, id: 'current', name: 'Current task' };
    const request = vi
      .fn()
      .mockResolvedValueOnce(taskPage([task], 1, 3, 1))
      .mockResolvedValueOnce(taskPage([second], 2, 3, 1))
      .mockResolvedValueOnce(taskPage([second], 2, 2, 1))
      .mockResolvedValueOnce(taskPage([current], 1, 2, 1));
    let notify: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const intersect = (isIntersecting: boolean) =>
      notify?.([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
    const view = renderComponent(AutomationsPanel, { request, section: 'mine', mobile: true });
    try {
      await flushComponent();
      intersect(true);
      await flushComponent();
      const cards = () => view.findAll('h3').map(textContent);
      expect(cards()).toEqual([task.name, second.name]);
      intersect(false);
      intersect(true);
      await flushComponent();
      expect(
        request.mock.calls.map(([path]) =>
          new URL(path, 'https://test.invalid').searchParams.get('page')
        )
      ).toEqual(['1', '2', '3', '1']);
      expect(cards()).toEqual([current.name]);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it.each(['mine', 'history'] as const)(
    'keeps the filtered %s page when the other source changes',
    async (section) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const request = vi.fn(async (path: string) => {
        const page = Number(new URL(path, 'https://test.invalid').searchParams.get('page'));
        return section === 'mine'
          ? taskPage([task], page, 2, 1)
          : historyPage([history], page, 2, 1);
      });
      const props = reactive({
        request,
        section,
        invalidation: undefined as AutomationInvalidation | undefined
      });
      const view = renderComponent(AutomationsPanel, props);
      try {
        await flushComponent();
        await trigger(
          view.findAll('input').find((node) => node.props.value === 'work')!,
          'onChange'
        );
        const pager = () => view.findAll('MarPagination')[0]!;
        await trigger(pager(), 'onCurrentChange', 2);
        expect(pager().props.currentPage).toBe(2);
        props.invalidation = { ...scope, workspaceId: '@conversation:7' };
        await flushComponent();
        await vi.runOnlyPendingTimersAsync();
        await flushComponent();
        expect(pager().props.currentPage).toBe(2);
        props.invalidation = scope;
        await flushComponent();
        await vi.runOnlyPendingTimersAsync();
        await flushComponent();
        expect(pager().props.currentPage).toBe(1);
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    }
  );

  it('does not reset global history for connection changes, but refreshes when records change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const request = vi
      .fn()
      .mockResolvedValueOnce(historyPage([history], 1, 2, 1))
      .mockResolvedValueOnce(historyPage([{ ...history, occurrenceId: 'second' }], 2, 2, 1))
      .mockResolvedValueOnce(historyPage([history], 1, 2, 1));
    const props = reactive({
      request,
      section: 'history' as const,
      invalidation: undefined as AutomationInvalidation | undefined
    });
    const view = renderComponent(AutomationsPanel, props);
    try {
      await flushComponent();
      const pager = () => view.findAll('MarPagination')[0]!;
      await trigger(pager(), 'onCurrentChange', 2);
      props.invalidation = { nodeId: 'b', verify: true, connectionOnly: true };
      await flushComponent();
      await vi.runOnlyPendingTimersAsync();
      expect(request).toHaveBeenCalledTimes(2);
      expect(pager().props.currentPage).toBe(2);
      props.invalidation = { ...scope, nodeId: 'b' };
      await flushComponent();
      await vi.runOnlyPendingTimersAsync();
      await flushComponent();
      expect(request).toHaveBeenCalledTimes(3);
      expect(pager().props.currentPage).toBe(1);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('does not lose a queued record refresh when the user changes page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pageTwo = deferred<unknown>();
    const fresh = { ...history, occurrenceId: 'fresh' };
    const request = vi
      .fn()
      .mockResolvedValueOnce(historyPage([history], 1, 2, 1))
      .mockReturnValueOnce(pageTwo.promise)
      .mockResolvedValueOnce(historyPage([fresh], 1, 3, 1));
    const props = reactive({
      request,
      section: 'history' as const,
      invalidation: undefined as AutomationInvalidation | undefined
    });
    const view = renderComponent(AutomationsPanel, props);
    try {
      await flushComponent();
      props.invalidation = scope;
      await flushComponent();
      await trigger(view.findAll('MarPagination')[0]!, 'onCurrentChange', 2);
      await vi.runOnlyPendingTimersAsync();
      pageTwo.resolve(historyPage([{ ...history, occurrenceId: 'older' }], 2, 2, 1));
      await flushComponent();
      expect(view.findAll('MarTable')[0]?.props.data).toMatchObject([fresh]);
      expect(view.findAll('MarPagination')[0]?.props).toMatchObject({ currentPage: 1, total: 3 });
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps mobile history when a clamped page needs a failed first-page reload', async () => {
    const older = { ...history, occurrenceId: 'older' };
    const request = vi
      .fn()
      .mockResolvedValueOnce(historyPage([history], 1, 3, 1))
      .mockResolvedValueOnce(historyPage([{ ...history, occurrenceId: 'second' }], 2, 3, 1))
      .mockResolvedValueOnce(historyPage([{ ...history, occurrenceId: 'second' }], 2, 2, 1))
      .mockRejectedValueOnce(new Error('Refresh unavailable'))
      .mockRejectedValueOnce(new Error('Manual refresh unavailable'))
      .mockResolvedValueOnce(historyPage([older]));
    let intersect: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersect = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const view = renderComponent(AutomationsPanel, {
      request,
      section: 'history',
      mobile: true
    });
    try {
      await flushComponent();
      intersect?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      await flushComponent();
      intersect?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      intersect?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      await flushComponent();
      const rows = () => view.findAll('MarTable')[0]?.props.data;
      expect(rows()).toMatchObject([history, { occurrenceId: 'second' }]);
      expect(showMessage).not.toHaveBeenCalled();
      expect(button(view, 'Failed to load. Retry')).toBeDefined();
      await trigger(button(view, 'Refresh'), 'onClick');
      expect(showMessage).toHaveBeenCalledTimes(1);
      expect(rows()).toMatchObject([history, { occurrenceId: 'second' }]);
      await trigger(button(view, 'Failed to load. Retry'), 'onClick');
      expect(
        request.mock.calls.map(([path]) =>
          new URL(path, 'https://test.invalid').searchParams.get('page')
        )
      ).toEqual(['1', '2', '3', '1', '1', '1']);
      expect(rows()).toMatchObject([older]);
      expect(button(view, 'Failed to load. Retry')).toBeUndefined();
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('shows a neutral task empty state without listing unavailable nodes', async () => {
    const request = vi.fn().mockResolvedValue({ ...taskPage([]), unavailableNodeIds: ['b'] });
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain('No automations to show.');
      expect(textContent(view.root)).not.toContain('Unavailable nodes');
    } finally {
      view.unmount();
    }
  });

  it('only reports an empty history list after a complete read', async () => {
    const empty = 'No execution records in this scope.';
    const result = historyPage([]);
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ...result, unavailableNodeIds: ['b'] })
      .mockResolvedValueOnce({ ...result, unavailableNodeIds: [] });
    const view = renderComponent(AutomationsPanel, { request, section: 'history' });
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain(
        'Some results may be missing. Unavailable nodes: 1.'
      );
      expect(textContent(view.root)).not.toContain(empty);
      await trigger(button(view, 'Refresh'), 'onClick');
      expect(textContent(view.root)).toContain(empty);
      expect(view.findAll('MarPagination')).toHaveLength(0);
      expect(textContent(view.root)).not.toContain('Unavailable nodes');
    } finally {
      view.unmount();
    }
  });

  it('opens another member’s online task for editing while keeping session navigation separate', async () => {
    const request = vi.fn(async (path: string) =>
      path.includes('/same-id?')
        ? {
            task: { ...task, triggers: [{ kind: 'daily', time: '08:00' }] },
            mine: false,
            proposals: []
          }
        : taskPage([
            { ...task, mine: false },
            { ...task, nodeId: 'b', name: 'Offline', offline: true },
            {
              ...task,
              id: 'new-session',
              name: 'New session',
              sessionId: null,
              targetKind: 'newSession'
            }
          ])
    );
    const onOpenTarget = vi.fn();
    const view = renderComponent(AutomationsPanel, {
      request,
      onOpenTarget,
      section: 'mine',
      ownership: 'all'
    });
    try {
      await flushComponent();
      const controls = (label: string) =>
        view.findAll('MarButton').filter((item) => textContent(item).trim() === label);
      expect(controls('project')).toHaveLength(0);
      expect(controls('Offline')).toHaveLength(1);
      expect(controls('Edit')).toHaveLength(0);
      expect(controls('New session')).toHaveLength(1);
      expect(controls('Build session')).toHaveLength(1);
      expect(controls('Task A')).toHaveLength(1);
      await trigger(controls('Build session')[0]!, 'onClick');
      expect(onOpenTarget).toHaveBeenCalledExactlyOnceWith({ ...scope, sessionId: 'session' });
      expect(request).toHaveBeenCalledTimes(1);
      await trigger(controls('Task A')[0]!, 'onClick');
      expect(request.mock.calls.map(([path]) => path)).toContain(
        '/api/automations/same-id?nodeId=a&workspaceId=work'
      );
      expect(onOpenTarget).toHaveBeenCalledTimes(1);
      expect(controls('Save')).toHaveLength(1);
      expect(controls('Delete task')).toHaveLength(1);
    } finally {
      view.unmount();
    }
  });

  it('restarts session search without the old cursor and ignores late pages', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const late = deferred<unknown>();
    const queries: URLSearchParams[] = [];
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/api/agent-sessions?')) {
        const params = new URL(path, 'https://test.invalid').searchParams;
        queries.push(params);
        if (params.has('cursor')) return late.promise;
        return { sessions: [{ id: params.get('query') ?? 'first' }], nextCursor: 'next' };
      }
      if (path.includes('/same-id?'))
        return { task: { ...task, triggers: [] }, mine: true, proposals: [] };
      return taskPage([task]);
    });
    const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
    try {
      await flushComponent();
      await trigger(button(view, task.name), 'onClick');
      const picker = () =>
        view.findAll('MarSelect').find((item) => item.props.modelValue === 'session')!;
      const page = trigger(picker(), 'onLoadMore');
      await trigger(picker(), 'onSearch', 'release');
      await trigger(picker(), 'onSearch', 'release & QA');
      await vi.runOnlyPendingTimersAsync();
      late.resolve({ sessions: [{ id: 'stale' }], nextCursor: null });
      await page;
      expect(queries.map((params) => [params.get('cursor'), params.get('query')])).toEqual([
        [null, null],
        ['next', null],
        [null, 'release & QA']
      ]);
      expect(Object.fromEntries(queries[2]!)).toMatchObject({
        ...scope,
        registeredOnly: 'true',
        sessionGroup: 'MAIN'
      });
      const options = view.findAll('MarOption').map((option) => option.props.value);
      expect(options).toContain('release & QA');
      expect(options).not.toContain('stale');
      expect(picker().props.modelValue).toBe('session');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps the editor bound to the latest title across a list replacement', async () => {
    const stale = deferred<unknown>();
    const title = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue({
        session: { ...scope, externalSessionId: task.sessionId, customTitle: 'Current' }
      });
    const props = reactive({
      mobile: false,
      section: 'mine' as const,
      request: async (path: string) => {
        if (path.startsWith('/api/agent-sessions/')) return title();
        if (path.startsWith('/api/agent-sessions?')) return { sessions: [], nextCursor: 'next' };
        if (path.startsWith('/api/workspaces?')) return { workspaces: [] };
        if (path.includes('/same-id?'))
          return { task: { ...task, triggers: [] }, mine: true, proposals: [] };
        return taskPage([{ ...task, sessionTitle: null }]);
      }
    });
    const view = renderComponent(AutomationsPanel, props);
    try {
      await flushComponent();
      await trigger(button(view, task.name), 'onClick');
      props.mobile = true;
      await flushComponent();
      stale.resolve({
        session: { ...scope, externalSessionId: task.sessionId, customTitle: 'Old' }
      });
      await flushComponent();
      expect(button(view, 'Current')).toBeDefined();
      expect(
        view.findAll('MarOption').find((item) => item.props.value === task.sessionId)?.props.label
      ).toBe('Current');
    } finally {
      view.unmount();
    }
  });

  it.each([false, true])(
    'applies late titles only to the original detail binding (changed: %s)',
    async (changed) => {
      const title = deferred<unknown>();
      const request = vi.fn(async (path: string) => {
        if (path.startsWith('/api/agent-sessions/')) return title.promise;
        if (path.startsWith('/api/agent-sessions?'))
          return { sessions: [{ id: 'other', customTitle: 'Other session' }], nextCursor: 'next' };
        if (path.startsWith('/api/workspaces?')) return { workspaces: [] };
        if (path.includes('/same-id?'))
          return { task: { ...task, triggers: [] }, mine: true, proposals: [] };
        return taskPage([{ ...task, sessionTitle: null }]);
      });
      const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
      try {
        await flushComponent();
        await trigger(button(view, task.name), 'onClick');
        const binding = () =>
          view.findAll('MarOption').find((option) => option.props.value === task.sessionId);
        expect(binding()).toBeDefined();
        if (changed) {
          const picker = view
            .findAll('MarSelect')
            .find((item) => item.props.modelValue === task.sessionId)!;
          await trigger(picker, 'onUpdate:modelValue', 'other');
        }
        title.resolve({
          session: { ...scope, externalSessionId: task.sessionId, runnerTitle: 'Late title' }
        });
        await flushComponent();
        if (changed) {
          expect(binding()).toBeUndefined();
          expect(view.findAll('MarSelect').some((item) => item.props.modelValue === 'other')).toBe(
            true
          );
        } else expect(binding()?.props.label).toBe('Late title');
        expect(
          request.mock.calls.filter(([path]) => path.startsWith('/api/agent-sessions/'))
        ).toHaveLength(1);
      } finally {
        view.unmount();
      }
    }
  );

  it.each([
    { sessionId: 'session', label: 'Build checks' },
    { sessionId: 'replacement', label: 'replacement' }
  ])(
    'labels the detail binding $sessionId without looking beyond the first session page',
    async ({ sessionId, label }) => {
      const request = vi.fn(async (path: string) => {
        if (path.startsWith('/api/agent-sessions?')) return { sessions: [], nextCursor: 'next' };
        if (path.startsWith('/api/workspaces?')) return { workspaces: [] };
        if (path.includes('/same-id?'))
          return { task: { ...task, sessionId, triggers: [] }, mine: true, proposals: [] };
        return taskPage([{ ...task, sessionTitle: 'Build checks' }]);
      });
      const view = renderComponent(AutomationsPanel, { request, section: 'mine' });
      try {
        await flushComponent();
        await trigger(button(view, 'Task A'), 'onClick');
        expect(
          view.findAll('MarOption').find((option) => option.props.value === sessionId)?.props.label
        ).toBe(label);
        expect(
          request.mock.calls.filter(([path]) => path.startsWith('/api/agent-sessions?'))
        ).toHaveLength(1);
      } finally {
        view.unmount();
      }
    }
  );

  it('keeps a scheduled refresh when a different Workspace changes and releases it on unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const request = vi.fn(async (path: string) =>
      path.startsWith('/api/automations/same-id?')
        ? { task: { ...task, triggers: [] }, proposals: [], offline: true }
        : path.startsWith('/api/automations')
          ? taskPage([{ ...task, offline: true }])
          : historyPage([])
    );
    const props = reactive({
      request,
      section: 'mine' as const,
      session: sessionContext,
      invalidation: undefined as typeof scope | undefined
    });
    const view = renderComponent(AutomationsPanel, props);
    let mounted = true;
    try {
      await flushComponent();
      await trigger(button(view, task.name), 'onClick');
      await trigger(view.findAll('MarTabs')[0]!, 'onUpdate:modelValue', 'history');
      props.invalidation = scope;
      await flushComponent();
      props.invalidation = { ...scope, workspaceId: 'other' };
      await flushComponent();
      await vi.runOnlyPendingTimersAsync();
      expect(
        request.mock.calls.filter(([path]) => path.startsWith('/api/automation-runs?'))
      ).toHaveLength(2);
      expect(
        request.mock.calls.filter(([path]) => path.startsWith('/api/automations?'))
      ).toHaveLength(2);
      props.invalidation = scope;
      await flushComponent();
      view.unmount();
      mounted = false;
      await vi.runOnlyPendingTimersAsync();
      expect(
        request.mock.calls.filter(([path]) => path.startsWith('/api/automation-runs?'))
      ).toHaveLength(2);
      expect(
        request.mock.calls.filter(([path]) => path.startsWith('/api/automations?'))
      ).toHaveLength(2);
    } finally {
      if (mounted) view.unmount();
      vi.useRealTimers();
    }
  });

  it('closes a locked creation form only when its Workspace authority needs revalidation', async () => {
    const request = vi.fn(async (path: string) =>
      path.startsWith('/api/workspaces?')
        ? { workspaces: [{ id: scope.workspaceId, path: '/project', kind: 'DIRECTORY' }] }
        : taskPage([])
    );
    const props = reactive({
      request,
      section: 'mine' as const,
      session: sessionContext,
      invalidation: undefined as AutomationInvalidation | undefined
    });
    const view = renderComponent(AutomationsPanel, props);
    try {
      await flushComponent();
      await trigger(button(view, 'New automation'), 'onClick');
      expect(view.findAll('MarDialog')).toHaveLength(1);
      props.invalidation = { ...scope, workspaceId: 'other', verify: true };
      await flushComponent();
      expect(view.findAll('MarDialog')).toHaveLength(1);
      props.invalidation = scope;
      await flushComponent();
      expect(view.findAll('MarDialog')).toHaveLength(1);
      props.invalidation = { ...scope, verify: true };
      await flushComponent();
      expect(view.findAll('MarDialog')).toHaveLength(0);
    } finally {
      view.unmount();
    }
  });

  it('invalidates a linked task outside the Workspace filter without reloading the filtered list', async () => {
    const linked = { nodeId: 'b', workspaceId: 'other', id: 'linked' };
    const detail = deferred<unknown>();
    const request = vi.fn((path: string, _init?: RequestInit) =>
      path.startsWith('/api/automations?')
        ? Promise.resolve({ ...taskPage([task]), workspaces: [task] })
        : detail.promise
    );
    const props = reactive({
      request,
      section: 'mine' as const,
      linkedTask: undefined as AutomationLink | undefined,
      invalidation: undefined as AutomationInvalidation | undefined
    });
    const view = renderComponent(AutomationsPanel, props);
    try {
      await flushComponent();
      await trigger(
        view.findAll('input').find((node) => node.props.value === 'work')!,
        'onChange'
      );
      expect(request.mock.calls[1]?.[0]).toContain('source=work');
      await trigger(view.findAll('MarSelect')[0]!, 'onUpdate:modelValue', '["a","work"]');
      expect(request.mock.calls[2]?.[0]).toContain('workspaceId=work');
      props.linkedTask = { ...linked, reference: { kind: 'proposal', id: 'proposal' } };
      await flushComponent();
      expect(request.mock.calls[3]?.[0]).toBe('/api/automations/linked?nodeId=b&workspaceId=other');
      expect(view.findAll('MarDialog')).toHaveLength(1);
      props.invalidation = { ...linked, verify: true };
      await flushComponent();
      expect(view.findAll('MarDialog')).toHaveLength(0);
      expect(request.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
      detail.reject(new Error('Stale result'));
      await flushComponent();
      expect(request).toHaveBeenCalledTimes(4);
      expect(textContent(view.root)).not.toContain('Stale result');
    } finally {
      view.unmount();
    }
  });

  it.each(['visible', 'pending'])(
    'retires a %s occurrence when history access is revoked',
    async (phase) => {
      const pending = Promise.withResolvers<unknown>();
      const detail = { ...history, snapshot: { objective: 'Frozen prompt' } };
      const request = vi
        .fn()
        .mockResolvedValueOnce(historyPage([history]))
        .mockReturnValueOnce(pending.promise)
        .mockRejectedValueOnce(new Error('Offline'))
        .mockRejectedValueOnce(apiErrorFromResponse({}, 403));
      const view = renderComponent(AutomationsPanel, { request, section: 'history' });
      try {
        await flushComponent();
        const opening = trigger(button(view, task.name), 'onClick', new Event('click'));
        if (phase === 'visible') pending.resolve(detail);
        await flushComponent();
        await trigger(button(view, 'Refresh'), 'onClick');
        expect(view.findAll('MarDialog')).toHaveLength(1);
        if (phase === 'visible') expect(textContent(view.root)).toContain('Frozen prompt');
        await trigger(button(view, 'Refresh'), 'onClick');
        expect(view.findAll('MarDialog')).toHaveLength(0);
        expect(request.mock.calls[1]![1].signal.aborted).toBe(true);
        pending.resolve(detail);
        await opening;
        expect(textContent(view.root)).not.toContain('Frozen prompt');
      } finally {
        pending.resolve(detail);
        view.unmount();
      }
    }
  );

  it('rechecks a linked run in its own node and navigates to the authorized session only', async () => {
    const run = { runId: 'run-1', sessionId: 'execution-session' };
    const record = { ...history, nodeId: 'b', run };
    let runWorkspace = 'other-workspace';
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/api/automation-runs?'))
        return { ...historyPage([history]), items: [record] };
      if (path.startsWith('/api/automation-runs/record?'))
        return { ...record, snapshot: { objective: 'Frozen prompt' } };
      if (path.startsWith('/api/agent-runs/run-1?'))
        return {
          run: {
            id: run.runId,
            sessionId: run.sessionId,
            workspaceId: runWorkspace,
            status: 'SUCCEEDED'
          }
        };
      throw new Error(`Unexpected request: ${path}`);
    });
    const onOpenTarget = vi.fn();
    const view = renderComponent(AutomationsPanel, {
      request,
      onOpenTarget,
      section: 'history',
      session: sessionContext
    });
    try {
      await flushComponent();
      expect(request.mock.calls[0]?.[0]).toBe('/api/automation-runs?mine=false&page=1');
      await trigger(button(view, 'Task A'), 'onClick', new Event('click'));
      expect(textContent(view.root)).toContain('Frozen prompt');
      expect(button(view, 'Open run’s session')).toBeUndefined();
      expect(textContent(view.root)).not.toContain('run-1');
      runWorkspace = record.workspaceId;
      await trigger(button(view, 'Task A'), 'onClick', new Event('click'));
      expect(textContent(view.root)).toContain('run-1');
      await trigger(button(view, 'Open run’s session'), 'onClick');
      expect(request.mock.calls.filter(([path]) => path.startsWith('/api/agent-runs/'))).toEqual([
        ['/api/agent-runs/run-1?nodeId=b&workspaceId=work', expect.anything()],
        ['/api/agent-runs/run-1?nodeId=b&workspaceId=work', expect.anything()]
      ]);
      expect(onOpenTarget).toHaveBeenCalledExactlyOnceWith({
        ...scope,
        nodeId: 'b',
        sessionId: run.sessionId
      });
    } finally {
      view.unmount();
    }
  });

  it('refreshes the history query when a record disappears without switching to task cards', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(historyPage([history]))
      .mockRejectedValueOnce(new Error('SCHEDULE_NOT_FOUND'))
      .mockResolvedValueOnce(historyPage([]));
    const view = renderComponent(AutomationsPanel, { request, section: 'history' });
    try {
      await flushComponent();
      await trigger(button(view, task.name), 'onClick', new Event('click'));
      expect(request.mock.calls.map(([path]) => path)).toEqual([
        '/api/automation-runs?mine=false&page=1',
        '/api/automation-runs/record?nodeId=a&workspaceId=work',
        '/api/automation-runs?mine=false&page=1'
      ]);
      expect(view.findAll('MarTable')[0]?.props.data).toEqual([]);
      expect(view.findAll('MarDialog')).toHaveLength(1);
    } finally {
      view.unmount();
    }
  });

  it('opens a proposal notification by task address without falling back to creation', async () => {
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/api/automations?')) return taskPage([task]);
      throw new Error('Linked task is no longer available');
    });
    const view = renderComponent(AutomationsPanel, {
      request,
      section: 'mine',
      linkedTask: { ...scope, nodeId: 'b', id: task.id, reference: { kind: 'proposal', id: 'p' } }
    });
    try {
      await flushComponent();
      expect(request.mock.calls.map(([path]) => path)).toContain(
        '/api/automations/same-id?nodeId=b&workspaceId=work'
      );
      expect(textContent(view.root)).toContain('Linked task is no longer available');
      expect(view.findAll('AutomationEditor')).toHaveLength(0);
    } finally {
      view.unmount();
    }
  });

  it.each([true, false])(
    'opens only an occurrence that belongs to the linked task (matches: %s)',
    async (matches) => {
      const reference = { kind: 'occurrence', id: history.occurrenceId };
      const request = vi.fn(async (path: string) => {
        if (path.startsWith('/api/automation-runs?')) return historyPage([]);
        return {
          ...history,
          taskId: matches ? task.id : 'another-task',
          snapshot: { objective: 'Recorded prompt' }
        };
      });
      const view = renderComponent(AutomationsPanel, {
        request,
        section: 'history',
        linkedTask: { ...scope, nodeId: 'b', id: task.id, reference }
      });
      try {
        await flushComponent();
        expect(request.mock.calls.map(([path]) => path)).toContain(
          '/api/automation-runs/record?nodeId=b&workspaceId=work'
        );
        expect(textContent(view.root).includes('Recorded prompt')).toBe(matches);
        expect(view.findAll('AutomationEditor')).toHaveLength(0);
      } finally {
        view.unmount();
      }
    }
  );
});
