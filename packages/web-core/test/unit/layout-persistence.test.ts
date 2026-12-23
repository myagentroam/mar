import { ref } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchLayoutService } from '../../src/service/workbench-layout-service.js';
import type { WorkspaceTab } from '../../src/model/workbench.js';

afterEach(() => vi.unstubAllGlobals());

function storage() {
  const data = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      data.set(key, value);
    })
  };
}

function fixture() {
  const session = storage();
  const local = storage();
  vi.stubGlobal('sessionStorage', session);
  vi.stubGlobal('localStorage', local);
  const options = {
    sidebarCollapsed: ref(true),
    expandedNodeIds: ref<readonly string[]>(['node']),
    nodeOrder: ref<readonly string[]>(['node']),
    workspaceOrderByNode: ref({ node: ['w'] }),
    workspaceTabs: ref<readonly WorkspaceTab[]>([
      {
        id: 'node:w',
        nodeId: 'node',
        workspaceId: 'w',
        label: 'W',
        lastActiveAt: 2,
        selectedSessionId: 'native'
      }
    ]),
    maxWorkspaceTabs: 1,
    restoreTree: vi.fn(),
    restoreTabs: vi.fn()
  };
  return { service: createWorkbenchLayoutService(options), options, session, local };
}

describe('Public Workbench Layout Persistence', () => {
  it('persists independent bounded panel widths locally and restores them without tabs', () => {
    const f = fixture();
    expect(f.service.panelWidths.value).toEqual({});
    f.service.setPanelWidth('sidebar', 330.4);
    f.service.setPanelWidth('compact', 510);
    f.service.setPanelWidth('content', 760);
    expect(JSON.parse(f.local.getItem('mar.workbench.panel-widths.v1')!)).toEqual({
      sidebar: 330,
      compact: 510,
      content: 760
    });
    f.service.setPanelWidth('sidebar', -10);
    f.service.setPanelWidth('compact', 10000);
    f.service.restore();
    expect(f.service.panelWidths.value).toEqual({ sidebar: 220, compact: 600, content: 760 });
    expect(f.session.getItem('mar.workbench.panel-widths.v1')).toBeNull();
  });

  it('sanitizes width preferences and falls back independently on corrupt or blocked storage', () => {
    const f = fixture();
    for (const value of ['{', 'null', '[]', '{"sidebar":"330","inspector":null}']) {
      f.local.setItem('mar.workbench.panel-widths.v1', value);
      f.service.restore();
      expect(f.service.panelWidths.value).toEqual({});
    }
    f.local.setItem('mar.workbench.panel-widths.v1', '{"sidebar":900,"inspector":-1}');
    f.service.restore();
    expect(f.service.panelWidths.value).toEqual({ sidebar: 420, compact: 275 });
    expect(JSON.parse(f.local.getItem('mar.workbench.panel-widths.v1')!)).toEqual({
      sidebar: 420,
      compact: 275
    });
    f.local.setItem.mockImplementation(() => {
      throw new Error('full');
    });
    expect(() => f.service.setPanelWidth('sidebar', 300)).not.toThrow();
    f.service.setPanelWidth('sidebar', NaN);
    f.service.setPanelWidth('compact', Infinity);
    expect(f.service.panelWidths.value).toEqual({ sidebar: 300, compact: 275 });
    f.local.getItem.mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => f.service.restore()).not.toThrow();
    expect(f.service.panelWidths.value).toEqual({});
  });

  it('keeps mode preferences across temporary container constraints and migrates legacy width once', () => {
    const f = fixture();
    f.local.setItem('mar.workbench.panel-widths.v1', '{"sidebar":300,"inspector":510}');
    f.local.setItem.mockClear();
    f.service.restore();
    expect(f.service.panelWidths.value).toEqual({ sidebar: 300, compact: 510 });
    expect(f.local.setItem).toHaveBeenCalledTimes(1);
    expect(f.service.asideWidth('content', 1200, 360)).toBe(640);
    f.service.setPanelWidth('content', 760);
    expect(f.service.asideWidth('content', 1000, 360)).toBe(640);
    expect(f.service.asideWidth('content', 1300, 360)).toBe(760);
    expect(f.service.asideWidth('content', 800, 360)).toBeUndefined();
    f.local.setItem.mockClear();
    f.service.restore();
    expect(f.local.setItem).not.toHaveBeenCalled();
    expect(f.service.panelWidths.value.content).toBe(760);
    expect(f.service.panelWidths.value.compact).toBe(510);
    f.service.setPanelWidth('content', 1500);
    expect(f.service.asideWidth('content', 1800, 360)).toBe(1280);
    expect(f.service.asideWidth('content', 1384, 360)).toBe(1024);
    expect(f.service.asideWidth('compact', 1800, 360)).toBe(510);
  });

  it('restores pins beyond the normal quota and rejects malformed pin flags', () => {
    const f = fixture();
    const first = f.options.workspaceTabs.value[0]!;
    const pin = { ...first, id: 'node:pinned', workspaceId: 'pinned', pinned: true };
    f.local.setItem(
      'mar.workbench.tabs.v1',
      JSON.stringify([
        first,
        { ...first, id: 'node:extra', workspaceId: 'extra' },
        pin,
        { ...first, id: 'node:bad-pin', workspaceId: 'bad-pin', pinned: 'true' }
      ])
    );
    f.service.restore();
    expect(f.options.restoreTabs).toHaveBeenCalledWith([pin, first]);
    f.options.workspaceTabs.value = [pin, first];
    f.service.persist();
    expect(JSON.parse(f.local.getItem('mar.workbench.tabs.v1')!)).toEqual([pin, first]);
  });

  it('restores pinned conversations and one unpinned draft within the shared quota', () => {
    const f = fixture();
    const chat = {
      nodeId: 'node',
      conversationId: 'id',
      id: 'chat/node/id',
      label: 'Notes',
      pinned: true,
      lastActiveAt: 3
    };
    const draft = { nodeId: '', conversationId: '', id: 'chat', label: '', lastActiveAt: 4 };
    f.local.setItem(
      'mar.workbench.tabs.v1',
      JSON.stringify([
        { ...draft, pinned: true },
        draft,
        chat,
        chat,
        { ...f.options.workspaceTabs.value[0], id: draft.id },
        { ...f.options.workspaceTabs.value[0], id: chat.id },
        f.options.workspaceTabs.value[0]
      ])
    );
    f.service.restore();
    expect(f.options.restoreTabs).toHaveBeenCalledWith([chat, draft]);
  });

  it('Writes layout to sessionStorage and tab and native-session selection to localStorage', () => {
    const f = fixture();
    f.service.persist();
    expect(JSON.parse(f.session.getItem('mar.workbench.layout.v1')!)).toEqual({
      sidebarCollapsed: true,
      expandedNodeIds: ['node'],
      nodeOrder: ['node'],
      workspaceOrderByNode: { node: ['w'] }
    });
    expect(JSON.parse(f.local.getItem('mar.workbench.tabs.v1')!)).toEqual(
      f.options.workspaceTabs.value
    );
    expect(f.session.getItem('mar.workbench.tabs.v1')).toBeNull();
    expect(f.local.getItem('mar.workbench.layout.v1')).toBeNull();
  });

  it('Ignores corrupted layout data without affecting valid tab order, selection restoration, or the tab limit', () => {
    const f = fixture();
    f.session.setItem('mar.workbench.layout.v1', '{');
    const first = f.options.workspaceTabs.value[0]!;
    f.local.setItem(
      'mar.workbench.tabs.v1',
      JSON.stringify([{}, first, { ...first, id: 'node:second', workspaceId: 'second' }])
    );
    f.service.restore();
    expect(f.options.restoreTree).toHaveBeenCalledWith([], {}, []);
    expect(f.options.restoreTabs).toHaveBeenCalledWith([first]);
  });

  it('Supports legacy sidebar fields and filters out non-string Node IDs', () => {
    const f = fixture();
    f.session.setItem(
      'mar.workbench.layout.v1',
      JSON.stringify({
        explorerCollapsed: true,
        expandedNodeIds: ['node', null, 42]
      })
    );
    f.options.sidebarCollapsed.value = false;
    f.service.restore();
    expect(f.options.sidebarCollapsed.value).toBe(true);
    expect(f.options.restoreTree).toHaveBeenCalledWith(['node'], {}, []);
  });

  it('Restores Node order from session layout and rejects malformed positions', () => {
    const f = fixture();
    f.session.setItem('mar.workbench.layout.v1', JSON.stringify({ nodeOrder: ['b', null, 'a'] }));
    f.service.restore();
    expect(f.options.restoreTree).toHaveBeenLastCalledWith([], {}, ['b', 'a']);
    f.session.setItem('mar.workbench.layout.v1', JSON.stringify({ nodeOrder: {} }));
    f.service.restore();
    expect(f.options.restoreTree).toHaveBeenLastCalledWith([], {}, []);
  });

  it('Continues persisting to the other storage when one is disabled and safely clears failed reads', () => {
    const f = fixture();
    f.session.setItem.mockImplementation(() => {
      throw new Error('disabled');
    });
    expect(() => f.service.persist()).not.toThrow();
    expect(f.local.setItem).toHaveBeenCalledOnce();
    f.local.getItem.mockImplementation(() => {
      throw new Error('disabled');
    });
    f.service.restore();
    expect(f.options.restoreTabs).toHaveBeenCalledWith([]);
  });
});
