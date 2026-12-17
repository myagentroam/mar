import { describe, expect, it, vi } from 'vitest';
import type { PersonalAgentCommand } from '@myagentroam/protocol';
import {
  listPersonalAgentSessions,
  PERSONAL_AGENT_DIRECTORY_TIMEOUT_MS
} from '../../src/personal-agent-directory.js';

type RecentCommand = Extract<PersonalAgentCommand, { action: 'recent' }>;
type Session = {
  sessionId: string;
  title: string;
  runner: 'mar-agent' | 'codex' | 'claude-code' | 'opencode';
  lastActivityAt: number;
};

function nodeDirectory(workspaceId: string, sessions: readonly Session[], truncated = false) {
  return {
    view: 'personal-agent-directory',
    sort: 'activity',
    workspaceId,
    sessions,
    truncated
  };
}

function fixtures() {
  const nodes = [
    { id: 'node-z', name: 'Z node', connected: true },
    { id: 'node-a', name: 'A node', connected: true }
  ];
  const workspaces = new Map([
    ['node-z', [{ id: 'workspace-z', displayName: 'Z workspace' }]],
    ['node-a', [{ id: 'workspace-a', displayName: 'A workspace' }]]
  ]);
  const directory = {
    nodes: vi.fn(async () => nodes),
    workspaces: vi.fn(async (_userId: number, nodeId: string) => workspaces.get(nodeId) ?? [])
  };
  return { directory, nodes, workspaces };
}

describe('Personal Agent session directory', () => {
  it('reads authorized Workspaces through registered MAIN directory views and globally sorts stably', async () => {
    const { directory } = fixtures();
    const calls: {
      nodeId: string;
      workspaceId: string;
      operation: string;
      data: Record<string, unknown>;
    }[] = [];
    const workCall =
      (nodeId: string, workspaceId: string) =>
      async (operation: string, data: Record<string, unknown>) => {
        calls.push({ nodeId, workspaceId, operation, data });
        if (nodeId === 'node-z')
          return {
            ...nodeDirectory('workspace-z', [
              { sessionId: 'z-session', title: 'Z session', runner: 'codex', lastActivityAt: 100 }
            ]),
            ignoredExtension: 'not projected'
          };
        return nodeDirectory('workspace-a', [
          {
            sessionId: 'a-session',
            title: 'A session',
            runner: 'claude-code',
            lastActivityAt: 100
          },
          { sessionId: 'older', title: 'Older', runner: 'mar-agent', lastActivityAt: 90 }
        ]);
      };

    const result = await listPersonalAgentSessions(
      42,
      { action: 'recent', query: 'Session', limit: 2 } as RecentCommand,
      directory,
      workCall
    );

    expect(directory.nodes).toHaveBeenCalledWith(42);
    expect(directory.workspaces).toHaveBeenCalledWith(42, 'node-z');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      nodeId: 'node-z',
      workspaceId: 'workspace-z',
      operation: 'session.list',
      data: {
        view: 'personal-agent-directory',
        sessionGroup: 'MAIN',
        registeredOnly: true,
        query: 'Session',
        limit: 2
      }
    });
    expect(result).toEqual({
      sessions: [
        {
          nodeId: 'node-a',
          nodeName: 'A node',
          workspaceId: 'workspace-a',
          workspaceName: 'A workspace',
          sessionId: 'a-session',
          title: 'A session',
          runner: 'claude-code',
          lastActivityAt: 100
        },
        {
          nodeId: 'node-z',
          nodeName: 'Z node',
          workspaceId: 'workspace-z',
          workspaceName: 'Z workspace',
          sessionId: 'z-session',
          title: 'Z session',
          runner: 'codex',
          lastActivityAt: 100
        }
      ],
      truncated: true,
      incompleteSources: 0,
      timedOut: false
    });
  });

  it('reports offline and older unsupported sources without mixing their ordinary pinned pages', async () => {
    const directory = {
      nodes: async () => [
        { id: 'offline', name: 'Offline', connected: false },
        { id: 'old', name: 'Old node', connected: true },
        { id: 'current', name: 'Current', connected: true }
      ],
      workspaces: async (_userId: number, nodeId: string) => [{ id: `${nodeId}-workspace` }]
    };
    const workCall = (nodeId: string, workspaceId: string) => async () => {
      if (nodeId === 'old') return { view: 'marctl', sessions: [], nextCursor: null };
      return nodeDirectory(workspaceId, [
        {
          sessionId: 'current-session',
          title: 'Current session',
          runner: 'opencode',
          lastActivityAt: 8
        }
      ]);
    };

    const result = await listPersonalAgentSessions(
      5,
      { action: 'recent' } as RecentCommand,
      directory,
      workCall
    );

    expect(result.sessions.map(({ sessionId }) => sessionId)).toEqual(['current-session']);
    expect(result).toMatchObject({ incompleteSources: 2, timedOut: false });
  });

  it('fails closed when every registered source fails and does not expose upstream errors', async () => {
    const { directory } = fixtures();
    await expect(
      listPersonalAgentSessions(
        42,
        { action: 'recent' } as RecentCommand,
        directory,
        () => async () => {
          throw new Error('private upstream detail');
        }
      )
    ).rejects.toThrow('PERSONAL_AGENT_DIRECTORY_UNAVAILABLE');
  });

  it('uses one global deadline and starts no queued Node reads after expiry', async () => {
    vi.useFakeTimers();
    const pending: (() => void)[] = [];
    const directory = {
      nodes: async () => [{ id: 'node', name: 'Node', connected: true }],
      workspaces: async () =>
        Array.from({ length: 7 }, (_, index) => ({ id: `workspace-${index}` }))
    };
    let calls = 0;
    const workCall = (_nodeId: string, workspaceId: string) => async () => {
      calls++;
      return new Promise((resolve) => {
        pending.push(() => resolve(nodeDirectory(workspaceId, [])));
      });
    };
    const result = listPersonalAgentSessions(
      42,
      { action: 'recent' } as RecentCommand,
      directory,
      workCall
    );
    const observed = result.catch((error: unknown) => error);

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(6);
      await vi.advanceTimersByTimeAsync(PERSONAL_AGENT_DIRECTORY_TIMEOUT_MS);
      expect(await observed).toMatchObject({ message: 'PERSONAL_AGENT_DIRECTORY_TIMEOUT' });
      for (const resolve of pending) resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
});
