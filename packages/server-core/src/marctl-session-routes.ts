import { executeSessionCommand } from './workspace-session-commands.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { type PersonalAgentCommand } from '@myagentroam/protocol';
import { isAllowedOrigin } from './auth.js';
import { sendError } from './http-errors.js';
import { databaseError } from './domain-errors.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import { SessionInputService } from './session-input-service.js';

import { listWorkResources, type WorkDirectory } from './work-directory.js';
import {
  commandSchema,
  startSource,
  explicitTarget,
  SessionRejection,
  isManagedCommand,
  isObject,
  type WorkspaceSessionOptions,
  type SessionDependencies
} from './workspace-session.js';
export interface MarctlSessionDependencies extends WorkspaceSessionOptions {
  readonly collaboration?: (
    source: { nodeId: string; workspaceId: string; sessionId?: string; userId: number },
    command: PersonalAgentCommand
  ) => Promise<unknown>;
  readonly workDirectory?: WorkDirectory;
}
type HttpDependencies = MarctlSessionDependencies &
  SessionDependencies & {
    readonly app: FastifyInstance;
    readonly authorizedNode: (user: UserNodeAuthorization, nodeId: string) => Promise<boolean>;
    readonly onError?: (reply: FastifyReply, error: unknown) => FastifyReply;
  };
export function registerMarctlSessionRoutes(input: HttpDependencies) {
  const sessionInputs = new SessionInputService({
    ...input,
    userCredentials: input.credentials,
    nodeControl: {
      requestNode: (nodeId, operation, data, user) =>
        input.requestNode(nodeId, operation, data as Record<string, unknown>, user)
    }
  });
  input.app.post(
    '/api/marctl/sessions',
    { bodyLimit: 15 * 1024 * 1024 },
    async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      if (request.headers.origin !== undefined && !isAllowedOrigin(request, input.publicOrigin))
        return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
      try {
        const authenticated = await input.credentials.authenticateContext(
          request.headers.authorization
        );
        if (authenticated === undefined) return sendError(reply, 401, 'UNAUTHENTICATED');
        const { workspaceTarget: requestedTarget, ...payload } = isObject(request.body)
          ? request.body
          : {};
        const command = commandSchema.safeParse(payload);
        if (!command.success)
          return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID', {
            details: command.error.issues
              .slice(0, 4)
              .map(
                (issue) =>
                  `${issue.path.join('.') || 'command'}: ${issue.code === 'unrecognized_keys' ? 'Unexpected fields; use only documented options.' : issue.message}`
              )
              .join(' ')
              .slice(0, 2000)
          });
        const { scope: source, scheduled, channel } = authenticated;
        const caller = authenticated.source;
        if (caller.type === 'delegation')
          return sendError(reply, 403, 'MARCTL_EXECUTION_CREDENTIAL_REQUIRED');
        if (!source) return sendError(reply, 403, 'MARCTL_SESSION_CONTEXT_REQUIRED');
        const user = {
          ...authenticated.user,
          marctlCaller: caller,
          marctlExpiresAt: authenticated.expiresAt
        };
        let scope = source;
        const explicit = requestedTarget !== undefined;
        if (
          command.data.action === 'workspaces' ||
          command.data.action === 'collaboration' ||
          explicit
        ) {
          if (scheduled || channel) return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
          if (caller.type === 'execution')
            await input.requestNode(
              source.nodeId,
              'session.cli.context',
              { workspaceId: source.workspaceId },
              { ...user, workspaceId: source.workspaceId }
            );
          if (command.data.action === 'collaboration') {
            if (explicit || !input.collaboration)
              return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID');
            const op = command.data.command;
            // Internal or legacy input commands are not an alternative entry to Agent Network.
            if (
              [
                'receipt.check',
                'terminal',
                'computer',
                'session',
                'approval.decide',
                'goal.set',
                'goal.clear'
              ].includes(op.action) ||
              ((op.action === 'start' || op.action === 'send') && !op.wake)
            )
              return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
            if (
              caller.type === 'execution' &&
              'workspaceId' in op &&
              op.nodeId === source.nodeId &&
              op.workspaceId === source.workspaceId &&
              ['start', 'send', 'stop', 'question.answer'].includes(op.action)
            )
              return sendError(reply, 403, 'MARCTL_AGENT_NETWORK_REQUIRED');
            if (
              caller.type !== 'execution' &&
              (['subscribe', 'subscriptions', 'unsubscribe'].includes(op.action) ||
                ('wake' in op && op.wake))
            )
              return sendError(reply, 403, 'MARCTL_EXECUTION_CREDENTIAL_REQUIRED');
            if (
              op.action !== 'start' &&
              op.action !== 'send' &&
              'workspaceId' in op &&
              !(await input.canUseWorkspace?.(user.userId, op.nodeId, op.workspaceId))
            )
              return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
            return reply.send(
              await input.collaboration(
                {
                  ...source,
                  userId: user.userId,
                  ...(caller.type === 'execution' ? { sessionId: caller.sessionId } : {})
                },
                op
              )
            );
          }
          if (command.data.action === 'workspaces') {
            if (explicit || !input.workDirectory)
              return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID');
            return reply.send(
              await listWorkResources(input.workDirectory, user.userId, command.data)
            );
          }
          const target = explicitTarget.safeParse(requestedTarget);
          if (
            !target.success ||
            (!isManagedCommand(command.data) &&
              ![
                'network',
                'history',
                'history.window',
                'history.start',
                'search',
                'goal.get',
                'goal.clear',
                'goal.set',
                'approval.decide'
              ].includes(command.data.action))
          )
            return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID');
          // Only the source Node sees the Execution identity. The target checks its own scope.
          scope = target.data;
          if (
            caller.type === 'execution' &&
            scope.nodeId === source.nodeId &&
            scope.workspaceId === source.workspaceId
          )
            return sendError(reply, 403, 'MARCTL_AGENT_NETWORK_REQUIRED', {
              details:
                'Use the implicit Workspace address to preserve the current execution identity.'
            });
          if (
            !command.data.action.startsWith('schedule.') &&
            !(await input.canUseWorkspace?.(user.userId, scope.nodeId, scope.workspaceId))
          )
            return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
        }
        const actor = {
          user,
          explicit,
          scope,
          caller,
          scheduled,
          channel,
          ...(explicit
            ? {
                startSource: startSource(
                  source.nodeId,
                  source.workspaceId,
                  caller.type === 'execution' ? caller.sessionId : undefined,
                  1
                )
              }
            : {})
        };
        const body = command.data;
        if (
          !explicit &&
          !body.action.startsWith('schedule.') &&
          !(await input.authorizedNode(user, scope.nodeId))
        )
          return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
        const controller =
          body.action === 'network' && body.command.operation === 'wait'
            ? new AbortController()
            : undefined;
        const onDisconnect = () => {
          if (!reply.raw.writableFinished) controller?.abort();
        };
        if (controller) {
          request.raw.once('aborted', onDisconnect);
          reply.raw.once('close', onDisconnect);
        }
        try {
          return reply.send(
            await executeSessionCommand(input, actor, body, {
              sessionInputs,
              signal: controller?.signal
            })
          );
        } finally {
          if (controller) {
            request.raw.removeListener('aborted', onDisconnect);
            reply.raw.removeListener('close', onDisconnect);
          }
        }
      } catch (error) {
        if (error instanceof SessionRejection)
          return sendError(reply, error.status, error.code, error.options);
        return (input.onError ?? databaseError)(reply, error);
      }
    }
  );
}
