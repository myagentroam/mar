import { describe, expect, it } from 'vitest';
import {
  personalAgentSessionDirectory,
  type PersonalAgentDirectoryCandidate
} from '../../src/session/personal-agent-directory.js';

function candidate(
  id: string,
  title: string,
  lastActivityAt: number,
  options: Partial<PersonalAgentDirectoryCandidate> = {}
): PersonalAgentDirectoryCandidate {
  return {
    id,
    workspaceId: 'workspace-a',
    parentSessionId: null,
    customTitle: title,
    runnerTitle: null,
    runner: 'claude-code',
    lastActivityAt,
    ...options
  };
}

describe('Personal Agent session directory', () => {
  it('filters children and other Workspaces before activity sorting and truncation', () => {
    const result = personalAgentSessionDirectory(
      [
        candidate('z-pinned-old', 'Alpha old pinned', 10),
        candidate('b-tie', 'Alpha B', 50),
        candidate('a-tie', 'Alpha A', 50),
        candidate('child-recent', 'Alpha child', 100, { parentSessionId: 'parent' }),
        candidate('foreign-recent', 'Alpha foreign', 200, { workspaceId: 'workspace-b' })
      ],
      { workspaceId: 'workspace-a', query: 'Ａlpha', limit: 2 }
    );

    expect(result).toEqual({
      view: 'personal-agent-directory',
      sort: 'activity',
      workspaceId: 'workspace-a',
      sessions: [
        { sessionId: 'a-tie', title: 'Alpha A', runner: 'claude-code', lastActivityAt: 50 },
        { sessionId: 'b-tie', title: 'Alpha B', runner: 'claude-code', lastActivityAt: 50 }
      ],
      truncated: true
    });
  });

  it('uses the default limit and rejects invalid limits or oversized queries', () => {
    const sessions = Array.from({ length: 11 }, (_, index) =>
      candidate(`session-${index}`, 'Session', index)
    );
    expect(personalAgentSessionDirectory(sessions, { workspaceId: 'workspace-a' })).toMatchObject({
      sessions: expect.arrayContaining([expect.objectContaining({ sessionId: 'session-10' })]),
      truncated: true
    });
    expect(() =>
      personalAgentSessionDirectory(sessions, { workspaceId: 'workspace-a', limit: 21 })
    ).toThrow('SESSION_INVALID');
    expect(() =>
      personalAgentSessionDirectory(sessions, {
        workspaceId: 'workspace-a',
        query: 'x'.repeat(257)
      })
    ).toThrow('SESSION_INVALID');
  });
});
