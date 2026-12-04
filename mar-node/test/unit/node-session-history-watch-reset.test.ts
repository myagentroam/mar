import { describe, expect, it, vi } from 'vitest';
import type { NodeAgentSession } from '../../src/database.js';
import { createTestSessionWatch } from './support/conversation-watch.js';

describe('Session history Watch reset', () => {
  it('does not publish a pre-reset initial read into the replacement lease', async () => {
    const session = {
      id: 'session-reset',
      workspaceId: 'workspace-reset',
      runner: 'codex',
      externalSessionId: 'native-reset'
    } as NodeAgentSession;
    const stale = Promise.withResolvers<{ turns: [{ id: string }] }>();
    const readPage = vi
      .fn()
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValue({ turns: [] });
    const frames: Array<Record<string, unknown>> = [];
    const watch = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => session,
      readPage,
      projectInitialPage: (_session, page) => page,
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (frame) => frames.push(frame as Record<string, unknown>)
    });
    try {
      await watch.operations()['session.watch']!({
        sessionId: session.id,
        workspaceId: session.workspaceId,
        workbenchConnectionId: 'connection-page',
        watchId: 'watch-page',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      await vi.waitFor(() => expect(readPage).toHaveBeenCalledTimes(1));
      watch.invalidate(session.id);
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      stale.resolve({ turns: [{ id: 'deleted-turn' }] });
      await stale.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(frames).toEqual([
        expect.objectContaining({
          historyReset: true,
          payload: expect.objectContaining({ turns: [] })
        })
      ]);
    } finally {
      watch.clear();
    }
  });

  it('keeps both page leases and pushes reset snapshots without waiting for renewal', async () => {
    const session = {
      id: 'session-reset',
      workspaceId: 'workspace-reset',
      runner: 'codex',
      externalSessionId: 'native-reset'
    } as NodeAgentSession;
    const frames: Array<Record<string, unknown>> = [];
    let removed = false;
    let lastActivityAt = 1;
    const present = () => ({ ...session, lastActivityAt });
    const emitSession = vi.fn();
    const watch = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present,
      readPage: async () => ({ turns: removed ? [] : [{ id: 'removed-turn' }] }),
      projectInitialPage: (_session, page) => ({ ...page, session: present() }),
      emitSession,
      emitPage: vi.fn(),
      emitWatchEvent: (frame) => frames.push(frame as Record<string, unknown>)
    });
    const inputs = ['page-one', 'page-two'].map((page) => ({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      workbenchConnectionId: `connection-${page}`,
      watchId: `watch-${page}`,
      mode: 'initial',
      unit: 'SEGMENT'
    }));
    try {
      await Promise.all(inputs.map((input) => watch.operations()['session.watch']!(input)));
      await vi.waitFor(() => expect(frames).toHaveLength(2));
      frames.length = 0;
      removed = true;
      lastActivityAt = 2;
      watch.invalidate(session.id);
      await vi.waitFor(() => expect(frames).toHaveLength(2));
      expect(frames).toEqual(
        inputs.map((input) =>
          expect.objectContaining({
            type: 'watch.session.snapshot',
            workbenchConnectionId: input.workbenchConnectionId,
            watchId: input.watchId,
            historyReset: true,
            payload: expect.objectContaining({ turns: [], session: present() })
          })
        )
      );
      for (const input of inputs)
        await expect(
          watch.operations()['session.watch']!({ ...input, mode: 'renew' })
        ).resolves.toMatchObject({ accepted: true });
      await watch.refresh(session.id);
      expect(emitSession).not.toHaveBeenCalled();
      lastActivityAt = 3;
      await watch.refresh(session.id);
      expect(emitSession).toHaveBeenCalledExactlyOnceWith({ ...session, lastActivityAt: 3 });
    } finally {
      watch.clear();
    }
  });

  it('still publishes an activity change discovered by the initial Segment Watch read', async () => {
    const session = {
      id: 'session-external',
      workspaceId: 'workspace-reset',
      runner: 'codex',
      externalSessionId: 'native-external'
    } as NodeAgentSession;
    let activity = 'IDLE';
    const present = () => ({ ...session, activity });
    const emitSession = vi.fn();
    const emitWatchEvent = vi.fn();
    const watch = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => {
        activity = 'RUNNING';
      },
      present,
      readPage: async () => ({ turns: [] }),
      projectInitialPage: (_session, page) => ({ ...page, session: present() }),
      emitSession,
      emitPage: vi.fn(),
      emitWatchEvent
    });
    try {
      await watch.operations()['session.watch']!({
        sessionId: session.id,
        workspaceId: session.workspaceId,
        workbenchConnectionId: 'connection-external',
        watchId: 'watch-external',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      await vi.waitFor(() =>
        expect(emitWatchEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            payload: expect.objectContaining({ session: { ...session, activity: 'RUNNING' } })
          })
        )
      );
      await watch.refresh(session.id);
      expect(emitSession).toHaveBeenCalledExactlyOnceWith({ ...session, activity: 'RUNNING' });
    } finally {
      watch.clear();
    }
  });
});
