import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import { NativeSessionProjectionService } from '../../src/session/native-session-projection-service.js';
import { SessionCatalogService } from '../../src/session/session-catalog-service.js';
import type { RunnerRegistry } from '../../src/runner/runner-registry.js';

function fixture() {
  const database = new NodeDatabase(':memory:', 'catalog-collection');
  for (const id of ['workspace-a', 'workspace-b'])
    database.saveWorkspace({ id, path: '/' + id, kind: 'DIRECTORY', gitSummary: null });
  const runtime = new NodeRuntimeState(
    () => 'node',
    (id) => database.getWorkspace(id),
    () => 1000
  );
  const aliases = new Map<string, string>();
  const runners = {
    require: () => ({ managedAliasId: (id: string) => aliases.get(id) })
  } as unknown as RunnerRegistry;
  const projection = new NativeSessionProjectionService({ runtime, runners } as never);
  const native: NodeAgentSession[] = [];
  const present = vi.fn((session: NodeAgentSession) => session);
  const discover = vi.fn(async () => native);
  const cachedWorkspace = vi.fn(async () => native);
  const history = vi.fn(async () => ({ turns: [], nextCursor: null }));
  const snapshot = vi.fn(async () => ({ sessions: native, partial: false }));
  const catalog = new SessionCatalogService({
    quickOpen: { snapshot, present: (session) => session },
    database: () => database,
    nodeId: () => 'node',
    runtime,
    runners,
    projection,
    runnerAvailable: () => true,
    cachedNative: () => native,
    cachedWorkspace,
    discoverWorkspace: discover,
    discoveryPending: () => false,
    present,
    nativeIds: () => new Set(),
    forget: () => undefined,
    refreshActivity: async () => undefined,
    externalActivity: () => undefined,
    isWatching: () => false,
    history,
    invalidateHistory: () => undefined,
    invalidateWorkspaceSessions: () => undefined,
    emitSession: () => undefined
  });
  const create = (workspaceId: string, externalSessionId?: string) =>
    runtime.createAgentSession({
      workspaceId,
      cwd: '/' + workspaceId,
      runner: 'claude-code',
      ...(externalSessionId === undefined
        ? {}
        : { externalSessionId, nativeControl: 'MAR_MANAGED' })
    });
  return {
    database,
    runtime,
    aliases,
    projection,
    catalog,
    snapshot,
    native,
    present,
    discover,
    cachedWorkspace,
    history,
    create
  };
}

describe('Session Catalog collection', () => {
  it('reads only requested titles from one Workspace without discovery or a catalog scan', async () => {
    const f = fixture();
    try {
      const list = f.catalog.operations()['session.list']!;
      const live = f.create('workspace-a', 'live');
      f.runtime.setRunnerTitleFromNative(live.id, 'Original');
      f.runtime.updateSessionMetadata({ sessionId: live.id, customTitle: 'Custom' });
      const foreign = f.create('workspace-b', 'foreign');
      f.runtime.updateSessionMetadata({ sessionId: foreign.id, customTitle: 'Private' });
      for (const id of ['saved', 'unrelated', 'foreign'])
        f.database.saveNativeSessionMetadata({
          workspaceId: id === 'foreign' ? 'workspace-b' : 'workspace-a',
          runner: 'claude-code',
          externalSessionId: id,
          runnerTitle: 'Stored'
        });
      const scan = vi.spyOn(f.database, 'listSessionRecords');
      const read = vi.spyOn(f.database, 'sessionRecordsById');
      const query = {
        view: 'titles',
        workspaceId: 'workspace-a',
        sessionIds: ['live', 'saved', 'foreign', 'live', 'missing']
      };
      expect(await list({ ...query, future: true })).toEqual({
        titles: [
          { id: 'live', title: 'Custom' },
          { id: 'saved', title: 'Stored' }
        ]
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(scan).not.toHaveBeenCalled();
      expect(f.discover).not.toHaveBeenCalled();
      expect(f.history).not.toHaveBeenCalled();
      await expect(list({ ...query, sessionIds: [''] })).rejects.toThrow('SESSION_INVALID');
    } finally {
      f.database.close();
    }
  });

  it('ranks Quick Open titles before limiting, scoped to the group and independent of loaded pages', async () => {
    const f = fixture();
    try {
      const create = (title: string, parentSessionId?: string, workspaceId = 'workspace-a') =>
        f.runtime.createAgentSession({
          workspaceId,
          cwd: '/' + workspaceId,
          runner: 'claude-code',
          externalSessionId: crypto.randomUUID(),
          customTitle: title,
          ...(parentSessionId ? { parentSessionId } : {})
        });
      const first = create('alpha ready');
      const child = create('alpha ready', first.id);
      create('alpha ready', undefined, 'workspace-b');
      for (let i = 0; i < 110; i++) create(`the alpha ready ${i}`);
      const search = (query: string, sessionGroup = 'MAIN') =>
        f.catalog.operations()['session.list']!({
          workspaceId: 'workspace-a',
          sessionGroup,
          view: 'quick-open',
          query,
          untitled: 'New session'
        });
      const result = (await search('alpha ready')) as { matches: unknown[] };
      expect(result.matches).toHaveLength(100);
      expect(result.matches[0]).toEqual({
        id: first.id,
        title: 'alpha ready',
        runner: 'claude-code',
        score: 1200
      });
      expect(result).toMatchObject({ truncated: true, partial: false });
      expect(await search('rdy apa', 'CHILD')).toMatchObject({
        matches: [{ id: child.id, score: 200 }],
        truncated: false
      });
      expect(await search('claude-code')).toMatchObject({ matches: [] });
      f.snapshot.mockResolvedValueOnce({ sessions: [], partial: true });
      expect(await search('alpha')).toMatchObject({ partial: true });
      expect(f.present).not.toHaveBeenCalled();
      expect(f.discover).not.toHaveBeenCalled();
      expect(f.history).not.toHaveBeenCalled();
    } finally {
      f.database.close();
    }
  });

  it('shares direct-child query rules without operation dispatch, discovery, or history reads', async () => {
    const f = fixture();
    const parent = f.create('workspace-a', 'parent');
    const child = f.runtime.createAgentSession({
      workspaceId: 'workspace-a',
      cwd: '/workspace-a',
      runner: 'claude-code',
      externalSessionId: 'child',
      parentSessionId: parent.id,
      customTitle: 'Child title'
    });
    f.runtime.createAgentSession({
      workspaceId: 'workspace-a',
      cwd: '/workspace-a',
      runner: 'claude-code',
      externalSessionId: 'grandchild',
      parentSessionId: child.id
    });
    f.runtime.createAgentSession({
      workspaceId: 'workspace-b',
      cwd: '/workspace-b',
      runner: 'claude-code',
      externalSessionId: 'foreign-child',
      parentSessionId: parent.id
    });
    f.database.saveNativeSessionMetadata({
      workspaceId: 'workspace-a',
      runner: 'claude-code',
      externalSessionId: 'persisted-child',
      parentSessionId: parent.id,
      runnerTitle: 'Persisted child'
    });
    try {
      const publicPage = await f.catalog.operations()['session.list']!({
        workspaceId: 'workspace-a',
        registeredOnly: true,
        parentSessionId: parent.id,
        limit: 100,
        view: 'marctl'
      });
      const dispatch = vi.spyOn(f.catalog, 'operations').mockImplementation(() => {
        throw new Error('INTERNAL_QUERY_MUST_NOT_DISPATCH');
      });
      const result = await f.catalog.listRegisteredChildren('workspace-a', parent.id);
      expect({ view: 'marctl', ...result }).toEqual(publicPage);
      expect(result.sessions.map(({ id }) => id)).toEqual([child.id, 'persisted-child']);
      expect(result.sessions[0]).toMatchObject({
        id: child.id,
        title: 'Child title',
        status: 'IDLE'
      });
      expect(result.sessions[0]).not.toHaveProperty('cwd');
      expect(result.nextCursor).toBeNull();
      expect(await f.catalog.listRegisteredChildren('workspace-a', 'missing-parent')).toEqual({
        sessions: [],
        nextCursor: null
      });
      await expect(
        f.catalog.listRegisteredChildren('missing-workspace', parent.id)
      ).rejects.toThrow('WORKSPACE_NOT_FOUND');
      expect(dispatch).not.toHaveBeenCalled();
      expect(f.discover).not.toHaveBeenCalled();
      expect(f.cachedWorkspace).not.toHaveBeenCalled();
      expect(f.history).not.toHaveBeenCalled();
    } finally {
      f.database.close();
    }
  });

  it('bounds internal child summaries to the same ordered page and truncation as the public view', async () => {
    const f = fixture();
    try {
      for (let index = 0; index < 101; index++)
        f.runtime.createAgentSession({
          workspaceId: 'workspace-a',
          cwd: '/workspace-a',
          runner: 'claude-code',
          externalSessionId: `child-${String(index).padStart(3, '0')}`,
          parentSessionId: 'parent'
        });
      const page = await f.catalog.listRegisteredChildren('workspace-a', 'parent');
      expect(page.sessions.map(({ id }) => id)).toEqual(
        Array.from({ length: 100 }, (_, index) => `child-${String(index).padStart(3, '0')}`)
      );
      expect(page.nextCursor).not.toBeNull();
      expect(
        await f.catalog.operations()['session.list']!({
          workspaceId: 'workspace-a',
          registeredOnly: true,
          parentSessionId: 'parent',
          limit: 100,
          view: 'marctl'
        })
      ).toEqual({ view: 'marctl', ...page });
    } finally {
      f.database.close();
    }
  });

  it('reads a bounded registered workspace page without native discovery or history', async () => {
    const f = fixture();
    try {
      for (let index = 0; index < 512; index++) {
        f.database.saveNativeSessionMetadata({
          runner: 'claude-code',
          externalSessionId: `session-${index}`,
          workspaceId: 'workspace-a',
          runnerTitle: `Reference ${index}`
        });
      }
      f.history.mockResolvedValue({
        turns: Array.from({ length: 2000 }, (_, index) => ({ id: `long-history-${index}` })),
        nextCursor: null
      } as never);
      const list = f.catalog.operations()['session.list']!;
      const result = (await list({
        workspaceId: 'workspace-a',
        registeredOnly: true,
        sessionGroup: 'MAIN',
        query: 'Reference',
        limit: 10
      })) as {
        sessions: NodeAgentSession[];
        nextCursor: string | null;
      };
      expect(result.sessions).toHaveLength(10);
      expect(result.nextCursor).not.toBeNull();
      expect(f.discover).not.toHaveBeenCalled();
      expect(f.cachedWorkspace).not.toHaveBeenCalled();
      expect(f.history).not.toHaveBeenCalled();
      await list({ workspaceId: 'workspace-a', query: 'Reference', limit: 10 });
      expect(f.discover).toHaveBeenCalledOnce();
    } finally {
      f.database.close();
    }
  });
  it('does not rebind a stale managed alias through an unrelated external ID fallback', () => {
    const f = fixture();
    try {
      f.runtime.adoptRun({
        runId: 'unrelated-run',
        sessionId: 'unrelated-managed',
        workspaceId: 'workspace-a',
        runner: 'claude-code',
        cwd: '/workspace-a',
        externalSessionId: 'retired-managed-id'
      });
      f.runtime.setNativeControl('unrelated-managed', 'MAR_MANAGED');
      const unrelated = f.runtime.getAgentSession('unrelated-managed')!;
      f.aliases.set('native-alias', 'retired-managed-id');
      const candidate = { ...unrelated, id: 'native:alias', externalSessionId: 'native-alias' };
      // General external-ID resolution remains available outside verified alias ownership.
      expect(f.runtime.getAgentSession('retired-managed-id')?.id).toBe('unrelated-managed');
      expect(f.projection.managedForNative(candidate)).toBeUndefined();
      expect(f.projection.projectionForNative(candidate)).toBeUndefined();
      expect(f.projection.projectionsForNative([candidate]).get(candidate)).toBeUndefined();
    } finally {
      f.database.close();
    }
  });

  it('keeps batch and single projections aligned across Workspace collisions and verified aliases', () => {
    const f = fixture();
    try {
      f.runtime.adoptRun({
        runId: 'run-a',
        sessionId: 'managed-a',
        workspaceId: 'workspace-a',
        runner: 'claude-code',
        cwd: '/workspace-a',
        externalSessionId: 'shared'
      });
      f.runtime.adoptRun({
        runId: 'run-b',
        sessionId: 'managed-b',
        workspaceId: 'workspace-b',
        runner: 'claude-code',
        cwd: '/workspace-b',
        externalSessionId: 'shared'
      });
      f.runtime.setNativeControl('managed-a', 'MAR_MANAGED');
      f.runtime.setNativeControl('managed-b', 'MAR_MANAGED');
      const b = f.runtime.getAgentSession('managed-b')!;
      const direct = { ...b, id: 'native:shared', nativeControl: 'EXTERNAL' as const };
      const aliasTarget = f.create('workspace-b');
      const previousId = aliasTarget.id;
      f.runtime.promoteSessionIdentity(previousId, 'promoted-target');
      f.aliases.set('verified-alias', previousId);
      const alias = { ...direct, id: 'native:alias', externalSessionId: 'verified-alias' };
      const wrongWorkspace = { ...alias, workspaceId: 'workspace-a' };
      const candidates = [direct, alias, wrongWorkspace, { ...direct, runner: 'codex' as const }];
      const batch = f.projection.projectionsForNative(candidates);
      expect(batch.get(direct)?.id).toBe('managed-b');
      expect(batch.get(alias)?.id).toBe('promoted-target');
      expect(batch.get(wrongWorkspace)).toBeUndefined();
      expect(batch.get(candidates[3]!)).toBeUndefined();
      for (const candidate of candidates)
        expect(f.projection.projectionForNative(candidate)).toEqual(batch.get(candidate));
    } finally {
      f.database.close();
    }
  });

  it('filters Workspace candidates before presentation and preserves first source and synchronized title', async () => {
    const f = fixture();
    try {
      const managed = f.create('workspace-a', 'managed');
      const foreign = f.create('workspace-b', 'foreign');
      f.native.push(
        {
          ...managed,
          id: 'native:first',
          runnerTitle: 'Official title',
          titleSource: 'RUNNER',
          pinnedAt: 1,
          pinOrder: 2
        },
        {
          ...managed,
          id: 'native:second',
          runnerTitle: 'Wrong later title',
          titleSource: 'RUNNER',
          pinOrder: 9
        },
        { ...foreign, id: 'native:foreign' }
      );
      const result = await f.catalog.operations()['session.list']!({
        workspaceId: 'workspace-a',
        registeredOnly: true
      });
      expect(result).toMatchObject({
        sessions: [{ id: managed.id, runnerTitle: 'Official title', pinOrder: 2 }]
      });
      expect(f.runtime.getAgentSession(managed.id)?.runnerTitle).toBe('Official title');
      expect(f.present.mock.calls.every(([session]) => session.workspaceId === 'workspace-a')).toBe(
        true
      );
      expect(f.discover).not.toHaveBeenCalled();
    } finally {
      f.database.close();
    }
  });

  it('keeps the mixed default list and counts active sessions before query, group, and paging', async () => {
    const f = fixture();
    const active = new Set(['main-active', 'child-active']);
    f.present.mockImplementation((session) => ({
      ...session,
      activity: active.has(session.id) ? 'RUNNING' : 'IDLE'
    }));
    const create = (
      id: string,
      parentSessionId: string | null,
      customTitle: string
    ): NodeAgentSession =>
      f.runtime.createAgentSession({
        workspaceId: 'workspace-a',
        cwd: '/workspace-a',
        runner: 'claude-code',
        externalSessionId: id,
        parentSessionId,
        customTitle
      });
    try {
      create('main-active', null, 'Hidden running main');
      create('child-active', 'missing-parent', 'Hidden running child');
      create('main-visible', null, 'Visible main');
      create('grandchild-visible', 'child-active', 'Visible child');

      const list = f.catalog.operations()['session.list']!;
      const mixed = (await list({ workspaceId: 'workspace-a', registeredOnly: true })) as {
        sessions: NodeAgentSession[];
        runningCounts: { MAIN: number; CHILD: number };
      };
      expect(mixed.sessions.map(({ id }) => id)).toHaveLength(4);
      expect(mixed.sessions.map(({ id }) => id)).toEqual(
        expect.arrayContaining([
          'main-active',
          'child-active',
          'main-visible',
          'grandchild-visible'
        ])
      );
      expect(mixed.runningCounts).toEqual({ MAIN: 1, CHILD: 1 });

      const mainPage = (await list({
        workspaceId: 'workspace-a',
        registeredOnly: true,
        query: 'visible',
        sessionGroup: 'MAIN',
        limit: 1
      })) as { sessions: NodeAgentSession[]; runningCounts: { MAIN: number; CHILD: number } };
      expect(mainPage.sessions.map(({ id }) => id)).toEqual(['main-visible']);
      expect(mainPage.runningCounts).toEqual({ MAIN: 1, CHILD: 1 });

      const childPage = (await list({
        workspaceId: 'workspace-a',
        registeredOnly: true,
        query: 'visible',
        sessionGroup: 'CHILD',
        limit: 1
      })) as { sessions: NodeAgentSession[] };
      expect(childPage.sessions.map(({ id }) => id)).toEqual(['grandchild-visible']);

      const workspacePage = await f.catalog.listWorkspacePage('workspace-a', 'CHILD');
      expect(workspacePage.sessions.map(({ id }) => id)).toEqual([
        'child-active',
        'grandchild-visible'
      ]);
      expect(workspacePage.runningCounts).toEqual({ MAIN: 1, CHILD: 1 });

      const marctl = (await list({
        workspaceId: 'workspace-a',
        registeredOnly: true,
        view: 'marctl',
        parentSessionId: 'missing-parent'
      })) as { view: string; sessions: NodeAgentSession[]; nextCursor: string | null };
      expect(Object.keys(marctl).sort()).toEqual(['nextCursor', 'sessions', 'view']);
      expect(marctl.sessions.map(({ id }) => id)).toEqual(['child-active']);
      expect(marctl.sessions[0]).not.toHaveProperty('sessionGroup');
      expect(marctl.sessions[0]).not.toHaveProperty('runningCounts');
    } finally {
      f.database.close();
    }
  });

  it('serves the Personal Agent directory from registered main sessions in activity order', async () => {
    const f = fixture();
    try {
      const pinnedOld = f.create('workspace-a', 'pinned-old');
      Object.assign(pinnedOld, {
        customTitle: 'Project old',
        lastActivityAt: 10,
        pinOrder: 0
      });
      const recent = f.create('workspace-a', 'recent');
      Object.assign(recent, { customTitle: 'Project recent', lastActivityAt: 20 });
      const child = f.create('workspace-a', 'child');
      Object.assign(child, {
        customTitle: 'Project child',
        lastActivityAt: 100,
        parentSessionId: recent.id
      });

      const request = {
        workspaceId: 'workspace-a',
        registeredOnly: true,
        view: 'personal-agent-directory',
        sessionGroup: 'MAIN',
        query: 'PROJECT',
        limit: 1
      };
      const list = f.catalog.operations()['session.list']!;
      await expect(
        list(
          projectPreparedExecution(
            'session.list',
            { ...request, __personalAgentRevision: 1 },
            undefined,
            undefined
          )
        )
      ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
      const result = (await list(
        projectPreparedExecution(
          'session.list',
          request,
          { dispatchHints: { personalAgentRevision: 1 } },
          undefined
        )
      )) as {
        view: string;
        sort: string;
        workspaceId: string;
        sessions: { sessionId: string; title: string; lastActivityAt: number }[];
        truncated: boolean;
      };

      expect(result).toEqual({
        view: 'personal-agent-directory',
        sort: 'activity',
        workspaceId: 'workspace-a',
        sessions: [
          {
            sessionId: recent.id,
            title: 'Project recent',
            runner: 'claude-code',
            lastActivityAt: 20
          }
        ],
        truncated: true
      });
      expect(f.discover).not.toHaveBeenCalled();
      expect(f.cachedWorkspace).not.toHaveBeenCalled();
      expect(child.id).not.toBe(result.sessions[0]?.sessionId);
    } finally {
      f.database.close();
    }
  });

  it.each([20, 80])(
    'builds one request-local lookup instead of scanning for each of %s candidates',
    (size) => {
      const f = fixture();
      try {
        let reads = 0;
        for (let index = 0; index < size; index++) {
          const session = f.create('workspace-a', 'external-' + index);
          const external = session.externalSessionId;
          Object.defineProperty(session, 'externalSessionId', {
            get() {
              reads++;
              return external;
            }
          });
          f.native.push({ ...session, id: 'native:' + index });
          f.native.push({
            ...session,
            id: 'missing:' + index,
            externalSessionId: 'missing-' + index
          });
        }
        reads = 0;
        const batch = f.projection.projectionsForNative(f.native);
        expect(batch.size).toBe(size * 2);
        expect([...batch.values()].filter(Boolean)).toHaveLength(size);
        expect(reads).toBeLessThan(size * 12);
      } finally {
        f.database.close();
      }
    }
  );
});
