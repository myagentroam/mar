import { executeWorkspaceSession } from '../../../src/workspace-session-commands.js';
import Fastify from 'fastify';
import type { Pool } from 'mysql2/promise';
import { afterEach, vi } from 'vitest';
import { registerMarctlSessionRoutes } from '../../../src/marctl-session-routes.js';
import { MarctlUserCredentials } from '../../../src/marctl-user-credentials.js';
import type { ConversationAuditObserver } from '../../../src/conversation-audit.js';
import type {
  MarAgentModelService,
  MarAgentRuntimeModelService
} from '../../../src/session-run-contracts.js';
import type { UserNodeAuthorization } from '../../../src/node-access-contracts.js';
import type { MarctlSessionDependencies } from '../../../src/marctl-session-routes.js';
const apps: ReturnType<typeof Fastify>[] = [];

export const scheduleTriggers = [
  { kind: 'weekly', time: '09:00', weekdays: [1, 5] },
  { kind: 'once', time: '14:30', date: '2035-02-12' }
];
const scheduleA = {
  taskId: 'task-a',
  name: 'Build',
  revision: 1,
  state: 'SCHEDULED',
  nextRunAt: 100
};
const scheduleB = {
  taskId: 'task-b',
  name: 'Review',
  revision: 3,
  state: 'SCHEDULED',
  nextRunAt: 200
};

export const scheduleResults: Record<string, Record<string, unknown>> = {
  list: { tasks: [scheduleA, scheduleB], nextCursor: 'cursor' },
  get: {
    task: { ...scheduleB, objective: 'Check tests', triggers: scheduleTriggers, timezone: 'UTC' }
  },
  runs: {
    occurrences: [{ dueAt: 200, state: 'SUCCEEDED', runId: 'run-b' }],
    occurrencePage: 1,
    occurrenceTotal: 1
  },
  create: { taskId: 'task-c', revision: 1, nextRunAt: 300, timezone: 'UTC' },
  update: { proposalId: 'proposal', baseRevision: 3 }
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

export async function fixture(
  scoped = true,
  scheduled = true,
  options: {
    session?: Record<string, unknown>;
    profiles?: Record<string, unknown>;
    authorizedNode?: boolean;
    ownsConnection?: boolean;
    executionSource?: string;
    channel?: boolean;
    marAgentRuntimeModels?: Pick<MarAgentRuntimeModelService, 'prepare'>;
    marAgentModels?: MarAgentModelService;
    audits?: ConversationAuditObserver;
    searchBackendAvailable?: () => boolean;
  } = {}
) {
  const credentials = new MarctlUserCredentials(
    { execute: async () => [[{ id: 7, username: 'owner' }]] } as unknown as Pool,
    Buffer.alloc(32, 7)
  );
  const scope = { nodeId: 'node', workspaceId: 'workspace' };
  const token = credentials.issue(
    {
      userId: 7,
      ...(scheduled ? {} : { sessionHash: 'a'.repeat(43) }),
      ...(options.channel === true ? { channel: true } : {})
    },
    scoped ? scope : undefined,
    options.executionSource === undefined
      ? { type: 'terminal' }
      : { type: 'execution', sessionId: options.executionSource, executionId: 'execution-1' }
  );
  const requestNode = vi.fn(
    async (
      _node: string,
      operation: string,
      data: Record<string, unknown>,
      _user?: UserNodeAuthorization,
      _timeout?: number,
      _signal?: AbortSignal
    ): Promise<unknown> => {
      if (operation === 'session.cli.context')
        return { workspace: { id: 'workspace', path: '/fixture' }, session: null, run: null };
      if (operation === 'session.get')
        return {
          ...(data.view === 'marctl'
            ? { view: 'marctl', workspaceId: options.session?.workspaceId ?? 'workspace' }
            : {}),
          session: {
            id: data.sessionId,
            externalSessionId: data.sessionId,
            workspaceId: 'workspace',
            runner: 'codex',
            modelId: 'test-model',
            ...options.session
          }
        };
      if (operation === 'runner.profiles.list')
        return options.profiles ?? { profiles: [], defaults: [] };
      if (operation === 'session.list') return { view: 'marctl', sessions: [], nextCursor: null };
      if (operation === 'session.runs') return { runs: [] };
      if (operation === 'workspace.queue.get') return { queue: { items: [] } };
      if (operation === 'session.goal.get') return { goal: null };
      if (operation === 'session.start')
        return { session: { id: 'native-new' }, run: { id: 'new-run' } };
      if (operation === 'session.command.execute') return { accepted: true };
      return { accepted: true };
    }
  );
  const secrets = { resolve: vi.fn(async () => ({ FIXTURE_SECRET: 'not-public' })) };
  const automation = vi.fn<NonNullable<MarctlSessionDependencies['automation']>>(
    async (_scope, command, resolveTarget) => {
      if (command.action === 'create') await resolveTarget(command.target);
      return scheduleResults[command.action];
    }
  );
  const instructions = { forWorkspace: vi.fn(async () => ({ common: 'Account rule' })) };
  const authorizedNode = vi.fn(async () => options.authorizedNode ?? true);
  const ownsWorkbenchConnection = vi.fn(
    (_sessionHash: string, connectionId: string) =>
      options.ownsConnection === true && connectionId === 'connection-owned'
  );
  const app = Fastify();
  apps.push(app);
  const collaboration = vi.fn(async (_source: unknown, _command: unknown) => ({ bound: true }));
  const routeOptions: Parameters<typeof registerMarctlSessionRoutes>[0] = {
    collaboration,
    app,
    credentials,
    publicOrigin: 'https://server.test',
    authorizedNode,
    canUseWorkspace: async (user, node, workspace) =>
      user === 7 && node === 'other' && workspace === 'target',
    requestNode,
    automation,
    secrets,
    personalInstructions: instructions,
    ...(options.marAgentRuntimeModels === undefined
      ? {}
      : { marAgentRuntimeModels: options.marAgentRuntimeModels }),
    ...(options.marAgentModels === undefined ? {} : { marAgentModels: options.marAgentModels }),
    ...(options.audits === undefined ? {} : { audits: options.audits }),
    ...(options.searchBackendAvailable === undefined
      ? {}
      : { searchBackendAvailable: options.searchBackendAvailable }),
    ownsWorkbenchConnection
  };
  registerMarctlSessionRoutes(routeOptions);
  const relay = executeWorkspaceSession.bind(undefined, routeOptions);
  const headers = { authorization: `Bearer ${token}` };
  return {
    app,
    relay,
    collaboration,
    credentials,
    headers,
    scope,
    requestNode,
    automation,
    secrets,
    instructions,
    authorizedNode,
    ownsWorkbenchConnection
  };
}
