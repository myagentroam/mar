import { sessionDisplayTitle } from '@myagentroam/protocol';
import type { NodeAgentSession } from './contracts.js';
import { sessionGroup } from './session-presentation-service.js';

export interface PersonalAgentSessionDirectoryQuery {
  readonly workspaceId: string;
  readonly query?: string;
  readonly limit?: number;
}

export interface PersonalAgentSessionDirectoryResult {
  readonly view: 'personal-agent-directory';
  readonly sort: 'activity';
  readonly workspaceId: string;
  readonly sessions: readonly {
    readonly sessionId: string;
    readonly title: string;
    readonly runner: NodeAgentSession['runner'];
    readonly lastActivityAt: number;
  }[];
  readonly truncated: boolean;
}

export type PersonalAgentDirectoryCandidate = Pick<
  NodeAgentSession,
  | 'id'
  | 'workspaceId'
  | 'parentSessionId'
  | 'customTitle'
  | 'runnerTitle'
  | 'runner'
  | 'lastActivityAt'
>;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;

/** Projects only registered Workspace main sessions for the Personal Agent directory. */
export function personalAgentSessionDirectory(
  candidates: readonly PersonalAgentDirectoryCandidate[],
  input: PersonalAgentSessionDirectoryQuery
): PersonalAgentSessionDirectoryResult {
  const limit = input.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw new Error('SESSION_INVALID');
  if (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 256))
    throw new Error('SESSION_INVALID');

  const query = input.query?.trim().normalize('NFKC').toLocaleLowerCase() ?? '';
  const sessions = candidates.flatMap((session) => {
    if (session.workspaceId !== input.workspaceId || sessionGroup(session) !== 'MAIN') return [];
    const title = sessionDisplayTitle(session) ?? 'Untitled session';
    if (query.length > 0 && !title.normalize('NFKC').toLocaleLowerCase().includes(query)) return [];
    return [
      {
        sessionId: session.id,
        title,
        runner: session.runner,
        lastActivityAt: session.lastActivityAt
      }
    ];
  });
  sessions.sort(
    (left, right) =>
      right.lastActivityAt - left.lastActivityAt ||
      (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0)
  );

  return {
    view: 'personal-agent-directory',
    sort: 'activity',
    workspaceId: input.workspaceId,
    sessions: sessions.slice(0, limit),
    truncated: sessions.length > limit
  };
}
