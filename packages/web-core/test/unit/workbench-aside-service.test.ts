import { describe, expect, it } from 'vitest';
import { nextTick, ref } from 'vue';
import type { NodeWorkbenchManifest, Workspace } from '../../src/model/workbench.js';
import {
  asideViewMode,
  createWorkbenchAsideService
} from '../../src/service/workbench-aside-service.js';

describe('Workspace Aside metadata', () => {
  it('exposes history-only Search without a Manifest and removes it when readiness is revoked', async () => {
    const service = createWorkbenchAsideService();
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const historyReady = ref(false);
    service.observeCapabilities({
      workspace: ref(target),
      manifest: ref<NodeWorkbenchManifest | undefined>(undefined),
      selectedWorkspace: ref<Workspace | undefined>({
        id: target.workspaceId,
        path: '/workspace',
        kind: 'DIRECTORY'
      }),
      sessionHistorySearchReady: historyReady
    });

    await nextTick();
    expect(service.current(target).tools).not.toContain('search');

    historyReady.value = true;
    await nextTick();
    expect(service.current(target).tools).toContain('search');

    historyReady.value = false;
    await nextTick();
    expect(service.current(target).tools).not.toContain('search');
  });

  it('retains the selected file search until replacement capabilities arrive', async () => {
    const service = createWorkbenchAsideService();
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const manifest = ref<NodeWorkbenchManifest | undefined>({
      files: { available: true }
    } as NodeWorkbenchManifest);
    service.observeCapabilities({
      workspace: ref(target),
      manifest,
      selectedWorkspace: ref(undefined),
      sessionHistorySearchReady: ref(false)
    });
    service.selectTool(target, 'search');
    manifest.value = undefined;
    await nextTick();
    expect(service.current(target).active).toEqual({ kind: 'tool', id: 'search' });
    manifest.value = { files: { available: false } } as NodeWorkbenchManifest;
    await nextTick();
    expect(service.current(target).tools).not.toContain('search');
  });

  it('keeps the desktop collapse preference when selecting content in the mobile surface', () => {
    const mobileViewport = ref(true);
    const service = createWorkbenchAsideService({ mobileViewport });
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const session = { ...target, sessionId: 'session' };
    service.ensure(target, ['files', 'search', 'node-browser']);
    service.setCollapsed(target, true);

    service.selectTool(target, 'search');
    expect(service.current(target).collapsed).toBe(true);
    service.openSession(session);
    service.openSession(session);
    expect(service.current(target).collapsed).toBe(true);
    service.selectTool(target, 'node-browser');
    expect(service.current(target).collapsed).toBe(true);
    service.selectTool(target, 'files');
    service.selectTool(target, 'node-browser');
    expect(service.current(target).collapsed).toBe(true);
    expect(service.current(target).active).toEqual({ kind: 'tool', id: 'node-browser' });

    mobileViewport.value = false;
    service.selectTool(target, 'node-browser');
    expect(service.current(target).collapsed).toBe(false);
  });

  it('remembers desktop collapse per open Workspace without including it in snapshots', () => {
    const service = createWorkbenchAsideService();
    const a = { nodeId: 'node', workspaceId: 'a' };
    const b = { nodeId: 'node', workspaceId: 'b' };
    service.ensure(a, ['files', 'search', 'node-browser']);
    service.ensure(b, ['files']);
    service.selectTool(a, 'search');
    service.setCollapsed(a, true);
    service.ensure(a, ['files', 'search', 'node-browser']);
    expect(service.current(a).collapsed).toBe(true);
    expect(service.current(b).collapsed).toBeFalsy();
    expect(service.snapshot(a)).not.toHaveProperty('collapsed');
    service.setCollapsed(a, false);
    expect(service.current(a).active).toEqual({ kind: 'tool', id: 'search' });

    service.setCollapsed(a, true);
    service.selectTool(a, 'node-browser');
    expect(service.current(a).collapsed).toBeFalsy();
    service.setCollapsed(a, true);
    service.removeWorkspace(a);
    service.ensure(a, ['files', 'search', 'node-browser']);
    expect(service.current(a).collapsed).toBeFalsy();
  });

  it('reveals the already active Terminal on an explicit toggle before switching away', () => {
    const service = createWorkbenchAsideService();
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const { toggleTerminal } = service.createInteraction({
      workspace: ref(target),
      mobileSurface: ref('conversation'),
      saveSession: () => undefined,
      openMobile: () => undefined
    });
    service.ensure(target, ['files', 'terminal']);
    toggleTerminal();
    service.setCollapsed(target, true);
    toggleTerminal();
    expect(service.current(target).collapsed).toBeFalsy();
    expect(service.current(target).active).toEqual({ kind: 'tool', id: 'terminal' });
    toggleTerminal();
    expect(service.current(target).active).toEqual({ kind: 'tool', id: 'files' });
  });

  it('opens Terminal on demand and removes only that workspace tab when closed', () => {
    const service = createWorkbenchAsideService();
    const workspace = { nodeId: 'node', workspaceId: 'a' };
    const other = { ...workspace, workspaceId: 'b' };
    service.ensure(workspace, ['files', 'terminal', 'node-browser']);
    service.ensure(other, ['terminal']);
    expect(service.current(other).active).toBeUndefined();
    expect(service.current(workspace).terminalOpen).toBeFalsy();
    service.selectTool(workspace, 'node-browser');
    service.toggleTerminal(workspace);
    expect(service.current(workspace).terminalOpen).toBe(true);
    service.toggleTerminal(workspace);
    expect(service.current(workspace).active).toEqual({ kind: 'tool', id: 'node-browser' });
    expect(service.current(workspace).terminalOpen).toBe(true);
    service.selectTool(other, 'terminal');
    service.selectTool(workspace, 'terminal');
    service.closeTerminal(workspace);
    expect(service.current(workspace)).toMatchObject({
      active: { kind: 'tool', id: 'node-browser' },
      terminalOpen: false,
      terminalReturn: undefined
    });
    expect(service.current(other).terminalOpen).toBe(true);
  });

  it('releases the complete Workspace, Node and page scope independently', () => {
    const service = createWorkbenchAsideService();
    const a = { nodeId: 'node-a', workspaceId: 'a' };
    const b = { nodeId: 'node-a', workspaceId: 'b' };
    const c = { nodeId: 'node-b', workspaceId: 'c' };
    for (const target of [a, b, c]) {
      service.ensure(target, ['files', 'node-browser']);
      service.openSession({ ...target, sessionId: 'session' });
      service.selectTool(target, 'node-browser');
    }
    service.removeWorkspace(a);
    expect(service.current(a)).toEqual({ tools: [], sessions: [] });
    expect(service.current(b).active).toEqual({ kind: 'tool', id: 'node-browser' });
    service.removeNode('node-a');
    expect(service.current(b)).toEqual({ tools: [], sessions: [] });
    expect(service.current(c).sessions).toEqual(['session']);
    service.clear();
    expect(service.current(c)).toEqual({ tools: [], sessions: [] });
  });

  it('exposes a single Browser tool independently of Files and clears a revoked Terminal return', () => {
    const service = createWorkbenchAsideService();
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    service.ensure(workspace, ['search', 'terminal']);
    expect(service.selectTool(workspace, 'node-browser')).toBe(false);
    service.ensure(workspace, ['search', 'terminal', 'node-browser']);
    expect(service.selectTool(workspace, 'node-browser')).toBe(true);
    expect(asideViewMode(service.current(workspace).active)).toBe('content');
    service.toggleTerminal(workspace);
    expect(service.current(workspace).terminalReturn).toEqual({ kind: 'tool', id: 'node-browser' });
    service.ensure(workspace, ['search', 'terminal']);
    expect(service.current(workspace).active).toEqual({ kind: 'tool', id: 'terminal' });
    expect(service.current(workspace).terminalReturn).toBeUndefined();
    service.toggleTerminal(workspace);
    expect(service.current(workspace).active).toEqual({ kind: 'tool', id: 'search' });
  });
  it('closes only the Browser content tab and selects a remaining session or fixed tool', () => {
    const service = createWorkbenchAsideService();
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    const session = { ...workspace, sessionId: 'session' };
    service.ensure(workspace, ['files', 'node-browser']);
    expect(service.current(workspace).browserOpen).toBeFalsy();
    service.openSession(session);
    service.selectTool(workspace, 'node-browser');
    expect(service.snapshot(workspace).browserOpen).toBe(true);
    service.closeBrowser(workspace);
    expect(service.current(workspace)).toMatchObject({
      active: { kind: 'session', sessionId: session.sessionId },
      browserOpen: false,
      sessions: [session.sessionId]
    });
    service.closeSession(session);
    service.selectTool(workspace, 'node-browser');
    service.closeBrowser(workspace);
    expect(service.current(workspace).active).toEqual({ kind: 'tool', id: 'files' });
  });
  it('replaces the sole session tab without removing tools or retaining a stale Terminal return', () => {
    const service = createWorkbenchAsideService();
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    service.ensure(workspace, ['files', 'search', 'terminal']);
    service.selectTool(workspace, 'search');
    service.openSession({ ...workspace, sessionId: 'a' });
    service.toggleTerminal(workspace);
    service.openSession({ ...workspace, sessionId: 'b' });
    service.openSession({ ...workspace, sessionId: 'b' });
    expect(service.current(workspace)).toMatchObject({
      tools: ['files', 'search', 'terminal'],
      sessions: ['b'],
      active: { kind: 'session', sessionId: 'b' },
      terminalReturn: undefined
    });
    expect(service.activateSession({ ...workspace, sessionId: 'a' })).toBe(false);
    service.toggleTerminal(workspace);
    service.toggleTerminal(workspace);
    expect(service.current(workspace).active).toEqual({ kind: 'session', sessionId: 'b' });
    service.closeSession({ ...workspace, sessionId: 'a' });
    expect(service.current(workspace).sessions).toEqual(['b']);
    service.closeSession({ ...workspace, sessionId: 'b' });
    expect(service.current(workspace).active).toEqual({ kind: 'tool', id: 'search' });
  });

  it.each([
    { active: { kind: 'session' as const, sessionId: 'a' }, sessionId: 'a' },
    {
      active: { kind: 'tool' as const, id: 'terminal' as const },
      terminalOpen: true,
      terminalReturn: { kind: 'session' as const, sessionId: 'b' },
      sessionId: 'b'
    },
    { active: { kind: 'tool' as const, id: 'files' as const }, sessionId: 'c' }
  ])('limits restored metadata while preserving the current target: $sessionId', (saved) => {
    const service = createWorkbenchAsideService();
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    service.restore(workspace, { ...saved, sessions: ['a', 'b', 'c', 'a'] }, ['files', 'terminal']);
    expect(service.current(workspace).sessions).toEqual([saved.sessionId]);
    expect(service.current(workspace).active).toEqual(saved.active);
    expect(service.snapshot(workspace).sessions).toEqual([saved.sessionId]);
  });

  it('can raise the capacity without changing the tab model or selection operations', () => {
    const service = createWorkbenchAsideService({ sessionTabLimit: 2 });
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    service.ensure(workspace, ['files']);
    for (const sessionId of ['a', 'b', 'c']) service.openSession({ ...workspace, sessionId });
    expect(service.current(workspace).sessions).toEqual(['b', 'c']);
    service.activateSession({ ...workspace, sessionId: 'b' });
    expect(service.current(workspace).sessions).toEqual(['b', 'c']);
    service.closeSession({ ...workspace, sessionId: 'b' });
    expect(service.current(workspace).active).toEqual({ kind: 'session', sessionId: 'c' });
  });

  it('keeps a valid Terminal return when the restored active session is no longer present', () => {
    const service = createWorkbenchAsideService();
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    service.restore(
      workspace,
      {
        sessions: ['a', 'b', 'c'],
        active: { kind: 'session', sessionId: 'missing' },
        terminalReturn: { kind: 'session', sessionId: 'b' }
      },
      ['files', 'terminal']
    );
    expect(service.current(workspace).sessions).toEqual(['b']);
    expect(service.current(workspace).active).toEqual({ kind: 'tool', id: 'files' });
    expect(service.current(workspace).terminalReturn).toEqual({ kind: 'session', sessionId: 'b' });
    expect(service.activateSession({ ...workspace, sessionId: 'b' })).toBe(true);
  });

  it('keeps independent session tabs and chooses neighboring sessions before the latest tool', () => {
    const service = createWorkbenchAsideService({ sessionTabLimit: 3 });
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    service.ensure(workspace, ['files', 'search', 'terminal']);
    service.selectTool(workspace, 'search');
    service.openSession({ ...workspace, sessionId: 'a' });
    service.openSession({ ...workspace, sessionId: 'b' });
    service.openSession({ ...workspace, sessionId: 'c' });
    service.closeSession({ ...workspace, sessionId: 'b' });
    expect(service.current(workspace).active).toEqual({ kind: 'session', sessionId: 'c' });
    service.closeSession({ ...workspace, sessionId: 'c' });
    expect(service.current(workspace).active).toEqual({ kind: 'session', sessionId: 'a' });
    service.closeSession({ ...workspace, sessionId: 'a' });
    expect(service.current(workspace).active).toEqual({ kind: 'tool', id: 'search' });
  });

  it('restores metadata without duplicate sessions and toggles Terminal to its valid prior target', () => {
    const service = createWorkbenchAsideService();
    const a = { nodeId: 'node', workspaceId: 'a' };
    const b = { nodeId: 'node', workspaceId: 'b' };
    service.ensure(a, ['files', 'terminal']);
    service.ensure(b, ['terminal']);
    service.openSession({ ...a, sessionId: 'one' });
    service.openSession({ ...a, sessionId: 'one' });
    service.toggleTerminal(a);
    const saved = service.snapshot(a);
    expect(saved.sessions).toEqual(['one']);
    const restored = createWorkbenchAsideService();
    restored.restore(a, saved, ['files', 'terminal']);
    expect(restored.current(a).active).toEqual({ kind: 'tool', id: 'terminal' });
    restored.toggleTerminal(a);
    expect(restored.current(a).active).toEqual({ kind: 'session', sessionId: 'one' });
    restored.closeSession({ ...a, sessionId: 'one' });
    expect(restored.current(a).active).toEqual({ kind: 'tool', id: 'files' });
    expect(service.current(b).sessions).toEqual([]);
    service.removeWorkspace(a);
    expect(service.current(a).sessions).toEqual([]);
    expect(service.current(b).active).toBeUndefined();
  });

  it('removes only authoritatively missing sessions without dropping other Workspace tabs', () => {
    const service = createWorkbenchAsideService({ sessionTabLimit: 3 });
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    service.ensure(workspace, ['files']);
    for (const sessionId of ['a', 'b', 'c']) service.openSession({ ...workspace, sessionId });
    service.activateSession({ ...workspace, sessionId: 'b' });
    service.removeMissing(workspace, ['b', 'unrelated']);
    expect(service.current(workspace).sessions).toEqual(['a', 'c']);
    expect(service.current(workspace).active).toEqual({ kind: 'session', sessionId: 'a' });
  });
});
