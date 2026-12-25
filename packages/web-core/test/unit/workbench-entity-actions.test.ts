import { workspaceTargetRef } from './support/workspace-fixture.js';
import { useDialogSubmission } from '../../src/service/dialog-submission.js';
import { ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const dialogs = vi.hoisted(() => ({ prompt: vi.fn(), confirm: vi.fn() }));
vi.mock('../../src/service/message-box-service.js', () => ({ MarMessageBox: dialogs }));
import { createWorkbenchEntityService } from '../../src/service/workbench-entity-service.js';
import { createWorkbenchEntityController } from '../../src/service/workbench-entity-controller.js';
import { createWorkbenchSubmissionOwner } from '../../src/service/workbench-submission-service.js';
import { createWorkspaceViewCacheService } from '../../src/service/workspace-view-cache-service.js';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';
import { ApiError } from '../../src/util/api-error.js';
import type { NodeSummary, Session } from '../../src/model/workbench.js';

async function confirmWrite(
  _message: unknown,
  _title: unknown,
  options: { submit: () => Promise<void> }
) {
  await options.submit();
  return 'confirm';
}
const node = { id: 'node', displayName: 'before' } as NodeSummary;
function state(
  request: ReturnType<typeof vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>>
) {
  const renewCsrfToken = vi.fn().mockResolvedValue('renewed');
  const notice = vi.fn();
  const canDeleteSession = vi.fn(() => true);
  const submissions = createWorkbenchSubmissionOwner();
  const bindSession = (sessionId: string) =>
    submissions.bind(() =>
      submissions.forTarget({
        kind: 'session',
        nodeId: 'node',
        workspaceId: 'workspace',
        sessionId
      })
    );
  const selected = bindSession('selected');
  const workspaceId = ref('workspace');
  const service = createWorkbenchEntityService({
    workspaceTarget: workspaceTargetRef(ref('node'), workspaceId),
    request: async <T>(path: string, init?: RequestInit) => (await request(path, init)) as T,
    renewCsrfToken,
    sessionPathId: encodeURIComponent,
    nodeLabel: (value) => value.id,
    sessionTitle: (value) => value.id,
    canDeleteSession,
    submissions,
    notice,
    errorMessage: String
  });
  return {
    workspaceId,
    service,
    loading: service.loading,
    renewCsrfToken,
    notice,
    canDeleteSession,
    bindSession,
    selected
  };
}

beforeEach(() => vi.resetAllMocks());
const originalLocale = localePreferenceService().locale.value;
afterEach(() => localePreferenceService().setLocale(originalLocale));

describe('Public workbench entity actions', () => {
  it('moves a dragged pinned session in one request and refreshes once', async () => {
    const request = vi.fn().mockResolvedValue({ moved: true });
    const current = state(request);
    const sessions = ref(
      ['one', 'two', 'three'].map((id, pinOrder) => ({ id, pinOrder }) as Session)
    );
    const refreshSessions = vi.fn().mockResolvedValue(undefined);
    const controller = createWorkbenchEntityController({
      actions: current.service,
      sessions,
      refreshSessions
    } as never);
    await controller.movePinnedSessionTo(sessions.value[0]!, sessions.value[2]!, 'after');
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/agent-sessions/one/pin-order', {
      method: 'PATCH',
      body: JSON.stringify({
        nodeId: 'node',
        direction: 'down',
        targetSessionId: 'three',
        position: 'after'
      })
    });
    expect(refreshSessions).toHaveBeenCalledOnce();
    expect(current.loading.value).toBe(false);
  });

  it('reports a rejected pinned move and refreshes the authoritative order', async () => {
    const error = new Error('offline');
    const request = vi.fn().mockRejectedValue(error);
    const current = state(request);
    const sessions = ref(['one', 'two'].map((id, pinOrder) => ({ id, pinOrder }) as Session));
    const refreshSessions = vi.fn().mockResolvedValue(undefined);
    const controller = createWorkbenchEntityController({
      actions: current.service,
      sessions,
      refreshSessions
    } as never);
    await controller.movePinnedSessionTo(sessions.value[1]!, sessions.value[0]!, 'before');
    expect(request).toHaveBeenCalledOnce();
    expect(current.notice).toHaveBeenCalledWith(expect.any(String), 'error', error);
    expect(refreshSessions).toHaveBeenCalledOnce();
    expect(current.loading.value).toBe(false);
  });

  it('keeps a filtered drag anchored to the visible target instead of a hidden pinned row', async () => {
    const request = vi.fn().mockResolvedValue({ moved: true });
    const current = state(request);
    const sessions = ref(
      ['one', 'hidden-child', 'two', 'three'].map((id, pinOrder) => ({ id, pinOrder }) as Session)
    );
    const refreshSessions = vi.fn().mockResolvedValue(undefined);
    const controller = createWorkbenchEntityController({
      actions: current.service,
      sessions,
      refreshSessions
    } as never);
    // The hidden child must not be used as an anchor for the filtered list.
    await controller.movePinnedSessionTo(sessions.value[0]!, sessions.value[3]!, 'before');
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/agent-sessions/one/pin-order', {
      method: 'PATCH',
      body: JSON.stringify({
        nodeId: 'node',
        direction: 'down',
        targetSessionId: 'three',
        position: 'before'
      })
    });
  });

  it('moves pinned search results that are not in the loaded page without replaying local indexes', async () => {
    const request = vi.fn().mockResolvedValue({ moved: true });
    const current = state(request);
    const controller = createWorkbenchEntityController({
      actions: current.service,
      sessions: ref([]),
      refreshSessions: vi.fn().mockResolvedValue(undefined)
    } as never);
    await controller.movePinnedSessionTo(
      { id: 'search-source', pinOrder: 3 } as Session,
      { id: 'search-target', pinOrder: 0 } as Session,
      'after'
    );
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/agent-sessions/search-source/pin-order', {
      method: 'PATCH',
      body: JSON.stringify({
        nodeId: 'node',
        direction: 'up',
        targetSessionId: 'search-target',
        position: 'after'
      })
    });
  });

  it('does not remove a same-ID session on another Node after deletion returns', async () => {
    const nodeId = ref('node-a');
    const session = {
      id: 'same-id',
      workspaceId: 'workspace',
      runner: 'codex',
      externalSessionId: 'native'
    } as Session;
    const sessions = ref([session]);
    const selectedSessionId = ref<string | undefined>(session.id);
    const caches = createWorkspaceViewCacheService(
      (nodeId, workspaceId) => `${nodeId}:${workspaceId}`
    );
    caches.activate('node-a', session.workspaceId);
    caches.captureActive(
      {
        sessions: [session],
        selectedSessionId: session.id,
        detail: {
          sessionId: session.id,
          runs: [],
          turns: [],
          nextCursor: null,
          contextUsage: null,
          lastAccessedAt: 1
        }
      },
      2
    );
    const openDraft = vi.fn();
    const releaseSessionDraft = vi.fn();
    const controller = createWorkbenchEntityController({
      workspaceTarget: workspaceTargetRef(nodeId),
      actions: {
        deleteSession: async (_session: Session, onDeleted: () => void) => {
          nodeId.value = 'node-b';
          onDeleted();
          return true;
        }
      },
      sessions,
      selectedSessionId,
      caches,
      openDraft,
      releaseSessionDraft,
      replaceUrl: vi.fn()
    } as never);
    await controller.deleteSession(session);
    expect(caches.detail('node-a', session.workspaceId, session.id)).toBeUndefined();
    expect(releaseSessionDraft).toHaveBeenCalledWith('node-a', session.workspaceId, session.id);
    expect(caches.view('node-a', session.workspaceId).selectedSessionId).toBeUndefined();
    expect(sessions.value).toEqual([session]);
    expect(selectedSessionId.value).toBe(session.id);
    expect(openDraft).not.toHaveBeenCalled();
  });

  it('does not apply a pending session rename after switching workspaces on the same node', async () => {
    const request = vi.fn();
    const current = state(request);
    dialogs.prompt.mockImplementationOnce(async () => {
      current.workspaceId.value = 'other';
      return { value: 'new title' };
    });
    await current.service.renameSession({ id: 'session', workspaceId: 'workspace' } as Session);
    expect(request).not.toHaveBeenCalled();
    expect(dialogs.prompt.mock.lastCall?.[2].signal.aborted).toBe(true);
  });

  it('settles deletion in the original workspace without reporting success to its replacement', async () => {
    const response = Promise.withResolvers<void>();
    const request = vi.fn(() => response.promise);
    const current = state(request);
    const cleanup = vi.fn();
    dialogs.confirm.mockImplementation(confirmWrite);
    const pending = current.service.deleteSession(
      { id: 'session', workspaceId: 'workspace', runner: 'mar-agent' } as Session,
      cleanup
    );
    expect(request).toHaveBeenCalledOnce();
    current.workspaceId.value = 'other';
    response.resolve();
    expect(await pending).toBe(false);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(current.notice).not.toHaveBeenCalled();
    expect(current.loading.value).toBe(false);
  });

  it.each(['before', 'during'] as const)(
    'rejects session deletion when Working starts %s confirmation',
    async (timing) => {
      const request = vi.fn();
      const current = state(request);
      if (timing === 'before') current.canDeleteSession.mockReturnValue(false);
      dialogs.confirm.mockImplementation(async (message, title, options) => {
        current.canDeleteSession.mockReturnValue(false);
        return confirmWrite(message, title, options);
      });
      expect(
        await current.service.deleteSession({ id: 'session', runner: 'mar-agent' } as Session)
      ).toBe(false);
      if (timing === 'before') expect(dialogs.confirm).not.toHaveBeenCalled();
      else expect(dialogs.confirm).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalled();
      expect(current.loading.value).toBe(false);
    }
  );

  it('cleans the original session once when deletion succeeds after the dialog deadline', async () => {
    vi.useFakeTimers();
    const response = Promise.withResolvers<void>();
    const request = vi.fn(() => response.promise);
    const current = state(request);
    const releaseSessionDraft = vi.fn();
    const removeSession = vi.fn();
    const removeSessionId = vi.fn();
    const nodeId = ref('node');
    dialogs.confirm.mockImplementation((_message, _title, options) =>
      useDialogSubmission().run(options.submit)
    );
    const controller = createWorkbenchEntityController({
      actions: current.service,
      workspaceTarget: workspaceTargetRef(nodeId),
      caches: { removeSession },
      releaseSessionDraft,
      removeSessionId
    } as never);
    try {
      const deletion = controller.deleteSession({
        id: 'session',
        workspaceId: 'workspace',
        runner: 'mar-agent'
      } as Session);
      await vi.advanceTimersByTimeAsync(30_000);
      await deletion;
      expect(releaseSessionDraft).not.toHaveBeenCalled();
      nodeId.value = 'other';
      response.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledOnce();
      for (const cleanup of [removeSession, releaseSessionDraft]) {
        expect(cleanup).toHaveBeenCalledExactlyOnceWith('node', 'workspace', 'session');
      }
      expect(removeSessionId).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('blocks submissions only for the deleted session and releases its gate after eight seconds', async () => {
    vi.useFakeTimers();
    dialogs.confirm.mockImplementation(confirmWrite);
    const response = Promise.withResolvers<void>();
    const request = vi.fn(() => response.promise);
    const current = state(request);
    const target = current.bindSession('session');
    const deletion = current.service.deleteSession({
      id: 'session',
      workspaceId: 'workspace',
      runner: 'mar-agent'
    } as Session);
    try {
      await Promise.resolve();
      expect(request).toHaveBeenCalledOnce();
      expect(current.selected.pending.value).toBe(false);
      expect(target.begin('session:session')).toBeUndefined();
      vi.advanceTimersByTime(7_999);
      expect(target.pending.value).toBe(true);
      vi.advanceTimersByTime(1);
      expect(target.pending.value).toBe(false);
      expect(current.loading.value).toBe(true);
    } finally {
      response.resolve();
      await deletion;
      vi.useRealTimers();
    }
    expect(await deletion).toBe(true);
    expect(current.loading.value).toBe(false);
  });

  it('does not delete a session while its own submission gate is occupied', async () => {
    dialogs.confirm.mockImplementation(confirmWrite);
    const request = vi.fn();
    const current = state(request);
    const finish = current.bindSession('session').begin('session:session')!;
    try {
      expect(
        await current.service.deleteSession({
          id: 'session',
          workspaceId: 'workspace',
          runner: 'mar-agent'
        } as Session)
      ).toBe(false);
      expect(request).not.toHaveBeenCalled();
    } finally {
      finish();
    }
  });

  it.each([
    ['zh-CN', '已有对话将无法访问'],
    ['en-US', 'no longer be accessible']
  ] as const)(
    'warns about lost conversation access and sends nothing on cancel (%s)',
    async (locale, warning) => {
      localePreferenceService().setLocale(locale);
      dialogs.confirm.mockRejectedValue('cancel');
      const request = vi.fn();
      const current = state(request);
      expect(await current.service.deleteNode(node)).toBe(false);
      expect(dialogs.confirm.mock.lastCall?.[0]).toContain(warning);
      expect(request).not.toHaveBeenCalled();
      expect(current.loading.value).toBe(false);
    }
  );

  it('renews CSRF once and preserves the rename payload', async () => {
    dialogs.prompt.mockResolvedValue({ value: ' after ' });
    const updated = { ...node, displayName: 'after' };
    const request = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('CSRF_INVALID', 'Invalid CSRF token.'))
      .mockResolvedValueOnce({ node: updated });
    const current = state(request);
    expect(await current.service.renameNode(node)).toEqual(updated);
    expect(current.renewCsrfToken).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
    expect(request.mock.calls[0]?.[1]).toEqual({
      method: 'PATCH',
      body: JSON.stringify({ displayName: 'after' })
    });
    expect(current.loading.value).toBe(false);
  });

  it('reports non-CSRF failure without retrying or leaving loading set', async () => {
    dialogs.prompt.mockResolvedValue({ value: 'after' });
    const error = new Error('offline');
    const request = vi.fn().mockRejectedValue(error);
    const current = state(request);
    expect(await current.service.renameNode(node)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(current.renewCsrfToken).not.toHaveBeenCalled();
    expect(current.notice).toHaveBeenCalledWith(expect.stringContaining('offline'), 'error', error);
    expect(current.loading.value).toBe(false);
  });

  it.each([
    ['en-US', '“session/1”', 'all of its child sessions', 'cannot be undone', 'Session deleted.'],
    ['zh-CN', '「session/1」', '所有子会话', '无法撤销', '会话已删除。']
  ] as const)(
    'explains what session deletion removes and confirms success (%s)',
    async (locale, title, childSessions, irreversible, success) => {
      localePreferenceService().setLocale(locale);
      dialogs.confirm.mockImplementation(confirmWrite);
      const request = vi.fn().mockResolvedValue(undefined);
      const current = state(request);

      await expect(
        current.service.deleteSession({ id: 'session/1', runner: 'codex' } as Session)
      ).resolves.toBe(true);

      const [message] = dialogs.confirm.mock.calls[0]!;
      expect(message).toContain(title);
      expect(message).toContain(childSessions);
      expect(message).toContain(irreversible);
      expect(message).not.toMatch(/原生|native/iu);
      expect(request).toHaveBeenCalledWith('/api/agent-sessions/session%2F1?nodeId=node', {
        method: 'DELETE'
      });
      expect(current.notice).toHaveBeenCalledWith(success, 'success');
      expect(current.loading.value).toBe(false);
    }
  );

  it('clears only the parent relationship after confirmation and reports request failures', async () => {
    dialogs.confirm.mockImplementation(confirmWrite);
    const child = {
      id: 'session/child',
      workspaceId: 'workspace',
      runner: 'mar-agent',
      sessionGroup: 'CHILD'
    } as Session;
    const moved = { ...child, sessionGroup: 'MAIN' } as Session;
    const request = vi.fn().mockResolvedValue({ session: moved });
    const current = state(request);

    await expect(current.service.moveSessionToMain(child)).resolves.toBe(moved);
    expect(request).toHaveBeenCalledWith('/api/agent-sessions/session%2Fchild/metadata', {
      method: 'PATCH',
      body: JSON.stringify({ nodeId: 'node', clearParent: true })
    });
    expect(current.notice).toHaveBeenCalledWith(expect.any(String), 'success');
    expect(current.loading.value).toBe(false);

    const error = new Error('offline');
    const failed = state(vi.fn().mockRejectedValue(error));
    await expect(failed.service.moveSessionToMain(child)).resolves.toBeUndefined();
    expect(failed.notice).toHaveBeenCalledWith(expect.any(String), 'error', error);
    expect(failed.loading.value).toBe(false);
  });

  it('ignores a duplicate move while confirmation is pending', async () => {
    let resolveConfirmation!: (value: string) => void;
    dialogs.confirm.mockImplementation(async (message, title, options) => {
      await new Promise<string>((resolve) => (resolveConfirmation = resolve));
      return confirmWrite(message, title, options);
    });
    const moved = {
      id: 'child',
      workspaceId: 'workspace',
      runner: 'codex',
      sessionGroup: 'MAIN'
    } as Session;
    const request = vi.fn().mockResolvedValue({ session: moved });
    const current = state(request);
    const child = { ...moved, sessionGroup: 'CHILD' } as Session;

    const pending = current.service.moveSessionToMain(child);
    await expect(current.service.moveSessionToMain(child)).resolves.toBeUndefined();
    expect(dialogs.confirm).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    resolveConfirmation('confirm');
    await expect(pending).resolves.toBe(moved);
    expect(request).toHaveBeenCalledOnce();
  });

  it('waits for the move response before replacing the session and refreshing without changing its body', async () => {
    let resolveMove!: (session: Session) => void;
    const child = {
      id: 'child',
      workspaceId: 'workspace',
      runner: 'codex',
      sessionGroup: 'CHILD'
    } as Session;
    const moved = { ...child, sessionGroup: 'MAIN' } as Session;
    const sessions = ref([child]);
    const turns = ref([{ id: 'turn-1', body: 'Existing response' }]);
    const bodyBefore = turns.value;
    const replaceSession = vi.fn((previousId: string, replacement: Session) => {
      sessions.value = sessions.value.map((session) =>
        session.id === previousId ? replacement : session
      );
    });
    const refreshSessions = vi.fn(async () => undefined);
    const controller = createWorkbenchEntityController({
      actions: {
        moveSessionToMain: () => new Promise<Session>((resolve) => (resolveMove = resolve))
      },
      sessions,
      turns,
      replaceSession,
      refreshSessions
    } as never);

    const moving = controller.moveSessionToMain(child);
    expect(sessions.value).toEqual([child]);
    expect(replaceSession).not.toHaveBeenCalled();
    expect(refreshSessions).not.toHaveBeenCalled();

    resolveMove(moved);
    await moving;
    expect(replaceSession).toHaveBeenCalledWith('child', moved);
    expect(sessions.value).toEqual([moved]);
    expect(refreshSessions).toHaveBeenCalledOnce();
    expect(turns.value).toBe(bodyBefore);
  });
});
