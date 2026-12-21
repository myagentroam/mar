import { afterEach, describe, expect, it, vi } from 'vitest';
import { ref, type Ref } from 'vue';
import { parseWorkbenchRoute, type WorkbenchView } from '../../src/util/workbench-route.js';
import { unboundAccountStorage } from '../../src/service/account-storage-service.js';
import { createWorkbenchRouteService } from '../../src/service/workbench-route-service.js';

describe('Shared workbench routes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['?view=conversations&node=n&conversation=c', { nodeId: 'n', conversationId: 'c' }],
    ['?view=nodes&node=n&conversation=c', undefined],
    ['?view=automations&node=n&conversation=c', undefined],
    ['?view=conversations&node=n', undefined],
    ['?view=conversations&node=&conversation=c', undefined],
    ['?view=unknown&node=n&conversation=c', undefined]
  ])('restores only a complete Hosted target: %s', (search, expected) => {
    expect(parseWorkbenchRoute({ search }).conversation).toEqual(expected);
  });

  it('does not interpret product management identifiers', () => {
    for (const section of ['users', 'organizations', 'oauth', 'audit', 'conversation-templates']) {
      expect(parseWorkbenchRoute({ search: `?view=management&management=${section}` })).toEqual({
        view: 'management'
      });
      expect(parseWorkbenchRoute({ search: `?view=${section}` }).view).toBeUndefined();
    }
    expect(parseWorkbenchRoute({ search: '?node=n&workspace=w&session=s' })).toEqual({
      nodeId: 'n',
      workspaceId: 'w',
      sessionId: 's'
    });
  });

  it('opens the Automations page from an existing schedule bookmark', () => {
    expect(parseWorkbenchRoute({ search: '?view=schedules' })).toEqual({ view: 'automations' });
  });

  function modeService(view: Ref<WorkbenchView>) {
    return createWorkbenchRouteService({
      storage: unboundAccountStorage,
      view,
      nodes: ref([]),
      sessions: ref([]),
      workspaceTarget: ref(),
      selectedSessionId: ref(),
      draftInput: ref(''),
      managementSection: ref('users'),
      activateWorkspace: vi.fn(),
      openSession: vi.fn(),
      lookupSession: vi.fn(),
      openDraft: vi.fn(),
      notice: vi.fn()
    });
  }

  it('records a mode re-entered after another tab changed the preference, not background syncs', () => {
    const location = new URL('https://example.test/console');
    vi.stubGlobal('window', { location, history: { replaceState: vi.fn() } });
    const view = ref<WorkbenchView>('nodes');
    const service = modeService(view);
    let saved = 'conversations';
    const storage = {
      ...unboundAccountStorage,
      getItem: () => saved,
      setItem: (_key: string, value: string) => {
        saved = value;
      }
    };
    service.bindStorage(storage);
    saved = 'nodes';
    service.sync();
    expect(saved).toBe('nodes');
    view.value = 'settings';
    service.sync();
    expect(saved).toBe('nodes');
    expect(service.workMode()).toBe('conversations');
    view.value = 'conversations';
    service.sync();
    expect(saved).toBe('conversations');
  });

  it('does not let a delayed default Work sync overwrite a newer choice in another tab', () => {
    vi.stubGlobal('window', {
      location: new URL('https://example.test/console'),
      history: { replaceState: vi.fn() }
    });
    const service = modeService(ref<WorkbenchView>('nodes'));
    const setItem = vi.fn();
    service.bindStorage({ ...unboundAccountStorage, setItem });
    service.sync();
    expect(setItem).not.toHaveBeenCalled();
  });

  it.each([
    ['', 'invalid', 'nodes'],
    ['', 'blocked', 'nodes'],
    ['', 'conversations', 'conversations'],
    ['?view=nodes', 'conversations', 'nodes'],
    ['?view=conversations&node=n&conversation=c', 'nodes', 'conversations'],
    ['?view=settings', 'conversations', 'settings'],
    ['?view=automations', 'nodes', 'automations'],
    ['?view=management', 'conversations', 'management']
  ])('resolves %s before saved mode %s', (search, saved, expected) => {
    const location = new URL('https://example.test/console' + search);
    vi.stubGlobal('window', { location, history: { replaceState: vi.fn() } });
    const view = ref<WorkbenchView>(parseWorkbenchRoute(location).view ?? 'nodes');
    const storage = {
      ...unboundAccountStorage,
      getItem: () => {
        if (saved === 'blocked') throw new Error('blocked');
        return saved;
      },
      setItem: vi.fn()
    };
    const service = modeService(view);
    service.bindStorage(storage);
    expect(view.value).toBe(expected);
    expect(service.workMode()).toBe(
      expected === 'nodes' || expected === 'conversations' ? expected : saved
    );
    if (search && (expected === 'nodes' || expected === 'conversations')) {
      expect(storage.setItem).toHaveBeenCalledWith('mar.workbench.mode.v1', expected);
    } else expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('synchronizes all primary views without losing unrelated URL or history fields', () => {
    let url = new URL(
      'https://example.test/console?view=conversations&node=n&conversation=c&skill=old&keep=1#anchor'
    );
    const replaceState = vi.fn((_state: unknown, _title: string, value: string) => {
      url = new URL(value, url);
    });
    vi.stubGlobal('window', {
      get location() {
        return url;
      },
      history: { replaceState, state: { __marMobileMenu: 'menu-existing', unrelated: 'keep' } }
    });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
    const view = ref<WorkbenchView>('conversations');
    const selectedConversationNodeId = ref<string | undefined>('node / one');
    const selectedConversationId = ref<string | undefined>('conversation&two');
    const service = createWorkbenchRouteService({
      nodes: ref([]),
      sessions: ref([]),
      workspaceTarget: ref(),
      selectedSessionId: ref(),
      draftInput: ref(''),
      view,
      managementSection: ref('custom-section'),
      selectedConversationNodeId,
      selectedConversationId,
      activateWorkspace: vi.fn(async () => true),
      openSession: vi.fn(async () => undefined),
      lookupSession: vi.fn(async () => undefined),
      openDraft: vi.fn(),
      notice: vi.fn()
    });
    const blocked = {
      ...unboundAccountStorage,
      setItem: () => {
        throw new Error('blocked');
      }
    };
    service.bindStorage(blocked);
    expect(service.conversationRoute).toEqual({ nodeId: 'n', conversationId: 'c' });
    service.sync();
    expect(url.searchParams.get('node')).toBe('node / one');
    expect(url.searchParams.get('conversation')).toBe('conversation&two');
    expect(url.searchParams.has('skill')).toBe(false);
    selectedConversationId.value = undefined;
    service.sync();
    expect(url.searchParams.has('node')).toBe(false);
    expect(url.searchParams.has('conversation')).toBe(false);
    view.value = 'management';
    service.sync();
    expect(url.searchParams.get('management')).toBe('custom-section');
    view.value = 'automations';
    service.sync();
    expect(parseWorkbenchRoute(url)).toEqual({ view: 'automations' });
    view.value = 'settings';
    service.sync();
    expect(url.searchParams.has('management')).toBe(false);
    view.value = 'nodes';
    service.sync();
    expect(url.pathname + url.search + url.hash).toBe('/console?keep=1#anchor');
    expect(replaceState).toHaveBeenCalledTimes(6);
    expect(
      replaceState.mock.calls.every(
        ([state]) => (state as Record<string, unknown>)?.['__marMobileMenu'] === 'menu-existing'
      )
    ).toBe(true);
  });
});
