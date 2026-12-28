import { isConversationAutomationScope, sessionDisplayTitle } from '@myagentroam/protocol';
import type {
  AutomationWebhookChannel,
  ManagementPageMetadata,
  NotificationTarget,
  ScheduledNewSession,
  ScheduledTarget,
  ScheduledTaskTargetKind,
  ScheduledTrigger
} from '@myagentroam/protocol';
import type { RunnerProfile, Session, Workspace } from '../model/workbench.js';
import { agentSessionPathId } from '../util/workbench-presentation.js';

export type AutomationRequest = <T>(path: string, init?: RequestInit) => Promise<T>;
export type AutomationSource = 'all' | 'work' | 'chat';
export interface AutomationInvalidation {
  nodeId?: string;
  workspaceId?: string;
  verify?: boolean;
  connectionOnly?: true;
}
export function affectsAutomationSource(source: AutomationSource, change: AutomationInvalidation) {
  if (source === 'all' || !change.workspaceId) return true;
  return source === (isConversationAutomationScope(change.workspaceId) ? 'chat' : 'work');
}
export interface AutomationScope {
  nodeId: string;
  workspaceId: string;
}
export interface AutomationWorkspaceOption extends AutomationScope {
  nodeName: string;
  workspaceName: string;
}
export interface AutomationSessionScope extends AutomationScope {
  sessionId: string;
}
export interface AutomationKey extends AutomationScope {
  id: string;
}
export interface AutomationLink extends AutomationKey {
  reference: Extract<NotificationTarget, { targetType: 'SCHEDULED_TASK' }>['reference'];
}
export interface AutomationNode {
  id: string;
  name: string;
  connected: boolean;
  supported?: boolean;
  newSessionSupported?: boolean;
  hourlySupported?: boolean;
  webhookSupported?: boolean;
  webhookContextSupported?: boolean;
}
export interface AutomationCardSummary extends AutomationKey {
  name: string;
  nodeName: string;
  workspaceName: string;
  sessionTitle?: string | null;
  sessionId: string | null;
  targetKind: ScheduledTaskTargetKind;
  mine: boolean;
  ownerName: string | null;
  enabled: boolean;
  webhookEnabled?: boolean;
  nextRunAt: number | null;
  objectivePreview?: string;
  offline?: boolean;
}
export interface Automation {
  id: string;
  name: string;
  objective: string;
  triggers: ScheduledTrigger[];
  timezone: string;
  sessionId: string | null;
  newSession: ScheduledNewSession | null;
  revision: number;
  enabled: boolean;
  webhookEnabled?: boolean;
  webhookContextEnabled?: boolean;
  notifyOnTerminal: boolean;
  graceMinutes: number;
}
export interface AutomationProposal {
  id: string;
  baseRevision: number;
  name: string | null;
  objective: string | null;
  triggers: ScheduledTrigger[] | null;
}
export interface AutomationDetail {
  task: Automation;
  mine: boolean;
  proposals: AutomationProposal[];
}
export interface AutomationRun extends AutomationScope {
  nodeName: string;
  workspaceName: string;
  occurrenceId: string;
  taskId: string;
  name: string | null;
  dueAt: number;
  webhookChannel?: AutomationWebhookChannel;
  state: string;
  reason: string | null;
  startedAt: number | null;
  endedAt: number | null;
  run: { sessionId: string; runId: string } | null;
}
export interface AutomationRunDetail extends Omit<
  AutomationRun,
  'nodeId' | 'workspaceId' | 'nodeName' | 'workspaceName'
> {
  snapshot: {
    name?: string;
    revision?: number;
    objective?: string;
    matchedTriggers?: number[];
  } | null;
}
export interface AutomationRunReceipt {
  id: string;
  status: string;
}
export interface AutomationWebhookSecret {
  id: string;
  name: string | null;
  createdAt: number;
}
export interface AutomationDraft {
  name: string;
  objective: string;
  triggers: ScheduledTrigger[];
  target: ScheduledTarget;
  enabled: boolean;
  webhookEnabled?: boolean;
  webhookContextEnabled?: boolean;
  notifyOnTerminal: boolean;
  graceMinutes: number;
}
/** Encodes resource addresses and keeps HTTP DTOs out of the editor and panel. */
export function automationClient(request: AutomationRequest) {
  const tasks = '/api/automations';
  const occurrences = '/api/automation-runs';
  const query = (input: Record<string, string | boolean | undefined>) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input))
      if (value !== undefined) params.set(key, String(value));
    return params.size ? `?${params}` : '';
  };
  const scope = ({ nodeId, workspaceId }: AutomationScope) => ({ nodeId, workspaceId });
  const taskPath = (id: string) => `${tasks}/${encodeURIComponent(id)}`;
  const secretsPath = (key: AutomationKey, suffix = '') =>
    `${taskPath(key.id)}/webhook/secrets${suffix}${query(scope(key))}`;
  const json = (method: string, body: object): RequestInit => ({
    method,
    body: JSON.stringify(body)
  });
  return {
    sessionIndicators: (
      target: AutomationScope,
      sessionIds: readonly string[],
      signal: AbortSignal
    ) =>
      request<{ sessionIds: string[]; automationSessionIds?: string[] }>(
        `${tasks}/session-indicators`,
        {
          ...json('POST', { ...scope(target), sessionIds }),
          signal
        }
      ),
    list: (
      filters: {
        mine: boolean;
        q?: string;
        page: number;
        source?: AutomationSource;
        target?: AutomationScope & { sessionId?: string };
      },
      signal: AbortSignal
    ) =>
      request<
        ManagementPageMetadata & {
          items: AutomationCardSummary[];
          unavailableNodeIds: string[];
          canCreateConversation?: boolean;
          nodes: AutomationNode[];
          workspaces?: AutomationWorkspaceOption[];
        }
      >(
        `${tasks}${query({ ...filters.target, q: filters.q, source: filters.source === 'all' ? undefined : filters.source, mine: filters.mine, page: String(filters.page) })}`,
        {
          signal
        }
      ),
    detail: (key: AutomationKey, signal: AbortSignal) =>
      request<AutomationDetail>(`${taskPath(key.id)}${query(scope(key))}`, { signal }),
    history: (
      filters: {
        task?: AutomationKey;
        workspace?: AutomationScope;
        page: number;
        source?: AutomationSource;
      },
      signal: AbortSignal
    ) =>
      request<
        ManagementPageMetadata & {
          items: AutomationRun[];
          unavailableNodeIds: string[];
          workspaces?: AutomationWorkspaceOption[];
        }
      >(
        `${occurrences}${query({ ...(filters.task ? { ...scope(filters.task), taskId: filters.task.id } : filters.workspace ? scope(filters.workspace) : {}), source: filters.source === 'all' ? undefined : filters.source, mine: false, page: String(filters.page) })}`,
        { signal }
      ),
    occurrence: (item: AutomationScope & { occurrenceId: string }, signal: AbortSignal) =>
      request<AutomationRunDetail>(
        `${occurrences}/${encodeURIComponent(item.occurrenceId)}${query(scope(item))}`,
        { signal }
      ),
    async runReceipt(
      target: AutomationScope,
      run: { runId: string; sessionId: string },
      signal: AbortSignal
    ): Promise<AutomationRunReceipt | undefined> {
      try {
        const result = await request<{
          run: { id: string; sessionId: string; workspaceId: string; status: string };
        }>(`/api/agent-runs/${encodeURIComponent(run.runId)}${query(scope(target))}`, {
          signal
        });
        if (
          result.run.id === run.runId &&
          result.run.sessionId === run.sessionId &&
          result.run.workspaceId === target.workspaceId
        )
          return { id: result.run.id, status: result.run.status };
      } catch {
        // The occurrence remains useful even when its original Run cannot be read.
      }
    },
    workspaces: (nodeId: string, signal: AbortSignal) =>
      request<{ workspaces: Workspace[] }>(`/api/workspaces${query({ nodeId })}`, { signal }),
    sessionTitles: (target: AutomationScope, sessionIds: string[], signal: AbortSignal) =>
      request<{ titles: { id: string; title: string }[] } | { unsupported: true }>(
        '/api/agent-sessions/titles',
        {
          ...json('POST', { ...scope(target), sessionIds }),
          signal
        }
      ),
    async sessionTitle(target: AutomationSessionScope, signal: AbortSignal) {
      const { session } = await request<{ session: Session }>(
        `/api/agent-sessions/${agentSessionPathId(target.sessionId)}${query(scope(target))}`,
        { signal }
      );
      if (
        session.workspaceId === target.workspaceId &&
        (session.externalSessionId ?? session.id) === target.sessionId
      )
        return sessionDisplayTitle(session);
    },
    sessions: (target: AutomationScope, signal: AbortSignal, cursor?: string, search?: string) =>
      request<{ sessions: Session[]; nextCursor: string | null }>(
        `/api/agent-sessions${query({ ...scope(target), registeredOnly: true, sessionGroup: 'MAIN', limit: '50', cursor, query: search || undefined })}`,
        { signal }
      ),
    profiles: (target: AutomationScope, signal: AbortSignal) =>
      request<{ profiles: RunnerProfile[] }>(`/api/runner-profiles${query(scope(target))}`, {
        signal
      }),
    preview: (
      target: AutomationScope,
      fields: {
        triggers?: ScheduledTrigger[] | undefined;
        taskId?: string | undefined;
        suggestTime?: string | undefined;
      },
      signal: AbortSignal
    ) =>
      request<{ timezone: string; times: { dueAt: number }[]; suggestedDate?: string }>(
        `${tasks}/preview`,
        {
          ...json('POST', { ...scope(target), ...fields }),
          signal
        }
      ),
    secrets: (key: AutomationKey, signal: AbortSignal) =>
      request<{ secrets: AutomationWebhookSecret[] }>(secretsPath(key), { signal }),
    createSecret: (key: AutomationKey, name: string) =>
      request<AutomationWebhookSecret>(secretsPath(key), json('POST', { name })),
    revealSecret: (key: AutomationKey, secretId: string, signal: AbortSignal) =>
      request<{ secret: string }>(secretsPath(key, `/${encodeURIComponent(secretId)}/reveal`), {
        method: 'POST',
        signal
      }),
    revokeSecret: (key: AutomationKey, secretId: string) =>
      request<void>(secretsPath(key, `/${encodeURIComponent(secretId)}`), { method: 'DELETE' }),
    create: (target: AutomationScope, draft: AutomationDraft) =>
      request<{ task: Automation }>(tasks, json('POST', { ...scope(target), ...draft })),
    update: (key: AutomationKey, expectedRevision: number, patch: Partial<AutomationDraft>) =>
      request(taskPath(key.id), json('PUT', { ...scope(key), expectedRevision, patch })),
    remove: (key: AutomationKey, expectedRevision: number) =>
      request(taskPath(key.id), json('DELETE', { ...scope(key), expectedRevision })),
    resolve: (key: AutomationKey, proposalId: string, accept: boolean) =>
      request(
        `${taskPath(key.id)}/proposals/${encodeURIComponent(proposalId)}/resolve`,
        json('POST', { ...scope(key), accept })
      )
  };
}
