import { openComposerUploadFixture } from '../support/workspace-composer-upload.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import { FakeRunner } from '../../src/fake-runner.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import { AgentNetworkService } from '../../src/orchestration/agent-network/agent-network-service.js';
import type { GoalRuntime } from '../../src/service/goal-runtime.js';
import { actorForAuthenticatedTerminal } from '../../src/orchestration/agent-network/agent-network-bindings.js';
import { agentNetworkInvoke } from '../../src/orchestration/agent-network/agent-network-invoke.js';
import type { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import { type ExtensionOperationContext } from '@myagentroam/agent/extensions';
import { orchestrationExtension } from '../../src/orchestration/orchestration-extension.js';
import { AgentNetworkObservations } from '../../src/orchestration/agent-network/agent-network-observations.js';
import { parseComposerTags } from '@myagentroam/protocol';
import { LocalAgentHost } from '../../../mar-agent/dist/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../../mar-agent/dist/index.js';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent } from '../../../mar-agent/dist/model/contracts.js';

describe('Node Agent Network owner integration', () => {
  it.each(['parent', 'promoted-parent', 'grandparent', 'sibling', 'independent'] as const)(
    'uses normal native messaging, wait, Goal and stop for %s targets without a relationship grant',
    async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-network-upward-'));
      const database = new NodeDatabase(':memory:', 'network-upward');
      const workspace = database.saveWorkspace({
        path: directory,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        fakeRunner: new FakeRunner(),
        fakeScript: () => [{ type: 'long-running' }] as const,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: true, version: 'codex-cli 0.147.0' },
          claudeCode: { available: false }
        }
      });
      const core = connector as unknown as {
        runtime: NodeRuntimeState;
        continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
        agentNetworkService: AgentNetworkService;
        agentNetworkObservations: AgentNetworkObservations;
        sessionMessageService: {
          operations(): Record<string, (input: Record<string, unknown>) => Promise<unknown>>;
        };
      };
      const parent = core.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        ...(kind === 'promoted-parent' ? {} : { externalSessionId: 'idle-parent' }),
        modelId: 'gpt-5.3-codex',
        effort: 'medium',
        nativeControl: 'MAR_MANAGED'
      });
      const childParent =
        kind === 'grandparent'
          ? core.runtime.createAgentSession({
              workspaceId: workspace.id,
              runner: 'codex',
              cwd: workspace.path,
              externalSessionId: 'intermediate-parent',
              parentSessionId: parent.id,
              modelId: 'gpt-5.3-codex',
              effort: 'medium',
              nativeControl: 'MAR_MANAGED'
            })
          : parent;
      const child = core.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        externalSessionId: 'active-child',
        parentSessionId: childParent.id,
        modelId: 'gpt-5.3-codex',
        effort: 'medium',
        nativeControl: 'MAR_MANAGED'
      });
      const ancestorTarget =
        kind === 'parent' || kind === 'promoted-parent' || kind === 'grandparent';
      const target = ancestorTarget
        ? kind === 'promoted-parent'
          ? core.runtime.promoteSessionIdentity(parent.id, 'promoted-parent-native')
          : parent
        : core.runtime.createAgentSession({
            workspaceId: workspace.id,
            runner: 'codex',
            cwd: workspace.path,
            externalSessionId: `target-${kind}`,
            ...(kind === 'sibling' ? { parentSessionId: parent.id } : {}),
            modelId: 'gpt-5.3-codex',
            effort: 'medium',
            nativeControl: 'MAR_MANAGED'
          });
      const observer = core.agentNetworkObservations.attach(child.id);
      let persistedParentLookup: ReturnType<typeof vi.spyOn> | undefined;
      if (kind === 'grandparent') {
        database.saveNativeSessionMetadata({
          runner: childParent.runner,
          externalSessionId: childParent.externalSessionId!,
          workspaceId: workspace.id,
          parentSessionId: parent.id,
          initializeParent: true
        });
        expect(database.getSessionRecord(childParent.id)?.metadata.parentSessionId).toBe(parent.id);
        const getAgentSession = core.runtime.getAgentSession.bind(core.runtime);
        persistedParentLookup = vi
          .spyOn(core.runtime, 'getAgentSession')
          .mockImplementation((id) => (id === childParent.id ? undefined : getAgentSession(id)));
      }
      try {
        await core.sessionMessageService.operations()['session.message']!({
          sessionId: child.id,
          content: 'child',
          clientMessageId: 'child-start',
          __requestUserId: 7
        });
        const run = core.runtime.activeSessionRun(child.id)!;
        await vi.waitFor(() => expect(core.runtime.currentExecutionId(run.id)).toBeTruthy());
        const executionId = core.runtime.currentExecutionId(run.id)!;
        const invoke = agentNetworkInvoke({
          sessionId: child.id,
          runtime: core.runtime,
          coordinator: core.continuousRunCoordinator,
          service: core.agentNetworkService
        });
        const context = { signal: new AbortController().signal } as ExtensionOperationContext;
        const requests: Record<string, unknown>[] = [];
        const operations = core.sessionMessageService.operations.bind(core.sessionMessageService);
        vi.spyOn(core.sessionMessageService, 'operations').mockImplementation(() => {
          const handlers = operations();
          return {
            ...handlers,
            'session.message': async (input) => {
              requests.push(input);
              return handlers['session.message']!(input);
            }
          };
        });
        expect(core.agentNetworkObservations.get(target.id)).toBeUndefined();
        if (ancestorTarget) {
          for (const input of [
            { content: 'report', deliveryIntent: 'SEND' },
            { content: 'report', deliveryIntent: 'QUEUE' },
            { content: 'report', deliveryIntent: 'REPLACE_CURRENT' },
            { content: 'report', goal: { objective: 'must not restart the ancestor' } },
            { goal: { objective: 'must not restart the ancestor' } }
          ]) {
            await expect(
              invoke(executionId, 'send', { agentId: target.id, ...input }, context)
            ).rejects.toMatchObject({ code: 'AGENT_ANCESTOR_NOT_ACTIVE' });
          }
          expect(requests).toEqual([]);
          expect(core.runtime.activeSessionRun(target.id)).toBeUndefined();
          expect(await invoke(executionId, 'view', { agentId: target.id }, context)).toMatchObject({
            goal: null
          });
          // A user may resume the ancestor; subsequent Agent messages are then accepted.
          await core.sessionMessageService.operations()['session.message']!({
            sessionId: target.id,
            content: 'user resume',
            clientMessageId: 'ancestor-user-resume',
            __requestUserId: 7
          });
          const activeSessionRun = core.runtime.activeSessionRun.bind(core.runtime);
          const cancelling = vi.spyOn(core.runtime, 'activeSessionRun').mockImplementation((id) => {
            const run = activeSessionRun(id);
            return id === target.id && run ? { ...run, status: 'CANCELLING' } : run;
          });
          try {
            await expect(
              invoke(
                executionId,
                'send',
                { agentId: target.id, content: 'stopping report' },
                context
              )
            ).rejects.toMatchObject({ code: 'AGENT_ANCESTOR_NOT_ACTIVE' });
          } finally {
            cancelling.mockRestore();
          }
        }
        for (const deliveryIntent of ['SEND', 'QUEUE', 'REPLACE_CURRENT'] as const) {
          expect(
            await invoke(
              executionId,
              'send',
              {
                agentId: target.id,
                content: `message ${deliveryIntent}`,
                clientMessageId: `native-${deliveryIntent}`,
                deliveryIntent
              },
              context
            )
          ).toMatchObject({ message: { status: 'accepted' } });
          expect(requests.at(-1)).toMatchObject({
            sessionId: target.id,
            content: `message ${deliveryIntent}`,
            clientMessageId: `native-${deliveryIntent}`,
            deliveryIntent,
            __marctlOrigin: { sessionId: child.id, sendId: expect.any(String) }
          });
          if (ancestorTarget)
            expect(requests.at(-1)).toMatchObject({
              __marctlOrigin: { relation: kind === 'grandparent' ? 'descendant' : 'child' }
            });
        }
        expect(
          await invoke(
            executionId,
            'send',
            { agentId: target.id, goal: { objective: 'Continue the existing target work' } },
            context
          )
        ).toMatchObject({ goal: { status: 'applied' } });
        const targetRun = core.runtime.activeSessionRun(target.id)!;
        const queuedGoal = core.runtime
          .sessionQueue(target.id)
          .itemIds.map((id) => core.runtime.getQueueItem(id))
          .find((item) => item?.goalInput === true);
        expect(parseComposerTags(queuedGoal!.content)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'mar_goal_start',
              payload: { objective: 'Continue the existing target work' }
            }),
            expect.objectContaining({
              kind: 'mar_session_origin',
              payload: expect.objectContaining({
                sessionId: child.id,
                relation: ancestorTarget
                  ? kind === 'grandparent'
                    ? 'descendant'
                    : 'child'
                  : 'other'
              })
            })
          ])
        );
        expect(targetRun.initiatedByUserId).toBe(7);
        await vi.waitFor(() => expect(core.runtime.currentExecutionId(targetRun.id)).toBeTruthy());
        expect(
          await invoke(executionId, 'wait', { agentId: target.id, waitMs: 0 }, context)
        ).toMatchObject({ agentId: target.id, waitOutcome: 'snapshot' });
        expect(observer.capture(target.id)).toBeUndefined();
        expect(await invoke(executionId, 'stop', { agentId: target.id }, context)).toMatchObject({
          cancel: { status: 'accepted' },
          goal: { status: 'cleared' }
        });
        if (ancestorTarget) {
          await vi.waitFor(() => expect(core.runtime.activeSessionRun(target.id)).toBeUndefined());
          const delivered = requests.length;
          await expect(
            invoke(executionId, 'send', { agentId: target.id, content: 'late report' }, context)
          ).rejects.toMatchObject({ code: 'AGENT_ANCESTOR_NOT_ACTIVE' });
          expect(requests).toHaveLength(delivered);
          expect(core.runtime.activeSessionRun(target.id)).toBeUndefined();
        }
      } finally {
        persistedParentLookup?.mockRestore();
        observer.close();
        await connector.stop();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
  it.each([
    ['start', 'inline'],
    ['start', 'reference'],
    ['send', 'inline'],
    ['send', 'reference']
  ] as const)(
    'rejects %s with retired %s attachments before invoking the Node owner',
    async (action, kind) => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-network-image-'));
      const database = new NodeDatabase(':memory:', 'network-image');
      const workspace = database.saveWorkspace({
        path: directory,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        fakeRunner: new FakeRunner(),
        config: {
          serverUrl: 'http://127.0.0.1',
          allowedRoots: [directory],
          dataDirectory: directory
        },
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: true, version: 'codex-cli 0.147.0' },
          claudeCode: { available: false }
        }
      });
      const internals = connector as unknown as {
        runtime: NodeRuntimeState;
        agentNetworkService: AgentNetworkService;
        agentNetworkObservations: AgentNetworkObservations;
        sessionMessageService: {
          operations(): Record<string, (input: Record<string, unknown>) => unknown>;
        };
        runAttachmentService: {
          persistFiles(
            workspaceId: string,
            runId: string,
            attachments: readonly unknown[]
          ): Promise<readonly string[]>;
        };
        executeNodeOperation(operation: string, input: unknown): Promise<unknown>;
      };
      const parent = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        externalSessionId: 'image-parent',
        modelId: 'gpt-5.3-codex',
        effort: 'medium',
        nativeControl: 'MAR_MANAGED'
      });
      const child = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        externalSessionId: 'image-child',
        parentSessionId: parent.id,
        modelId: 'gpt-5.3-codex',
        effort: 'medium',
        nativeControl: 'MAR_MANAGED'
      });
      const observer = internals.agentNetworkObservations.attach(parent.id);
      const image = {
        name: 'pixel.png',
        mime: 'image/png',
        dataBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      };
      const attachmentId = '9e93ee84-61a1-413b-a8c3-df4cd70320b9';
      if (kind === 'reference') {
        const complete = await openComposerUploadFixture(connector, {
          workspaceId: workspace.id,
          id: attachmentId,
          name: image.name,
          mime: image.mime,
          bytes: Buffer.from(image.dataBase64, 'base64')
        });
        await complete();
      }
      const persist = vi.spyOn(internals.runAttachmentService, 'persistFiles');
      const actor = { sessionId: parent.id, requestUserId: 7 };
      const delivered = vi.fn(async (_execution, operation, input) =>
        operation === 'start'
          ? internals.agentNetworkService.start(actor, input)
          : internals.agentNetworkService.send(actor, input)
      );
      const configuration: AgentModelConfiguration = {
        id: 'fixture',
        name: 'Fixture',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://example.test',
        apiKey: new SecretValue('fixture'),
        modelId: 'fixture',
        contextWindowTokens: 200000,
        maxOutputTokens: 4096,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        titleGeneration: false,
        codeMode: false,
        hostedWebSearch: false,
        responsesPreviousResponseId: false,
        enabled: true
      };
      let requests = 0;
      const agent = await createAgentWithAdapter(
        {
          mode: 'node',
          host: new LocalAgentHost({
            mode: 'node',
            homeDirectory: directory,
            workspace: directory
          }),
          models: [configuration],
          extensions: [orchestrationExtension(delivered, () => 'execution')]
        },
        () => ({
          configuration,
          async *start(): AsyncIterable<ModelEvent> {
            if (requests++ === 0) {
              yield {
                type: 'client_tool.call',
                callId: 'image-call',
                name: `agent_${action}`,
                arguments: {
                  ...(action === 'send' ? { agentId: child.id } : { title: 'Image task' }),
                  content: 'Valid text does not enable attachment input',
                  ...(kind === 'inline'
                    ? { attachments: [image] }
                    : { attachmentIds: [attachmentId] })
                }
              };
              yield { type: 'completed', reason: 'tool_use' };
            } else {
              yield { type: 'text.completed', itemId: 'answer', text: 'done' };
              yield { type: 'completed', reason: 'completed' };
            }
          }
        })
      );
      try {
        const session = await agent.createSession({ workspace: directory });
        const run = session.run({ prompt: 'Send the image.' });
        const failures: string[] = [];
        const events = (async () => {
          for await (const event of run)
            if (event.type === 'tool.failed') failures.push(event.code);
        })();
        const result = await run.result();
        await events;
        expect(result.status).toBe('completed');
        expect(failures).toEqual(['MAR_AGENT_TOOL_INPUT_INVALID']);
        expect(delivered).not.toHaveBeenCalled();
        expect(persist).not.toHaveBeenCalled();
      } finally {
        await agent.dispose();
        observer.close();
        await connector.stop();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
  it('allows authorized session control regardless of relationships but rejects foreign ownership', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-authorization-'));
    const database = new NodeDatabase(':memory:', 'network-authorization');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      agentNetworkService: AgentNetworkService;
      agentNetworkObservations: AgentNetworkObservations;
    };
    const create = (id: string, parentSessionId?: string) =>
      internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        externalSessionId: id,
        modelId: 'gpt-5.3-codex',
        effort: 'medium',
        nativeControl: 'MAR_MANAGED',
        ...(parentSessionId ? { parentSessionId } : {})
      });
    const root = create('auth-root');
    const source = create('auth-source', root.id);
    const sibling = create('auth-sibling', root.id);
    const independent = create('auth-independent');
    const child = create('auth-child', source.id);
    const observer = internals.agentNetworkObservations.attach(source.id);
    const actor = { sessionId: source.id, requestUserId: 7 };
    try {
      for (const target of [source, root, sibling, independent, child]) {
        expect(
          await internals.agentNetworkService.view(actor, { agentId: target.id })
        ).toMatchObject({
          session: { id: target.id }
        });
        expect(
          await internals.agentNetworkService.send(actor, {
            agentId: target.id,
            goal: { clear: true }
          })
        ).toMatchObject({ goal: { status: 'applied' } });
      }
      internals.runtime.createQueueItem({
        sessionId: child.id,
        clientMessageId: 'foreign',
        content: 'other user',
        initiatedByUserId: 8
      });
      await expect(
        internals.agentNetworkService.send(actor, { agentId: child.id, content: 'message' })
      ).rejects.toThrow('RUN_OWNED_BY_ANOTHER_USER');
      await expect(
        internals.agentNetworkService.send(actor, { agentId: child.id, goal: { clear: true } })
      ).rejects.toThrow('RUN_OWNED_BY_ANOTHER_USER');
      await expect(
        internals.agentNetworkService.stop(actor, { agentId: child.id })
      ).rejects.toThrow('RUN_OWNED_BY_ANOTHER_USER');
      await expect(
        internals.agentNetworkService.wait(actor, { agentId: child.id, waitMs: 0 })
      ).rejects.toThrow('RUN_OWNED_BY_ANOTHER_USER');
      const foreignWorkspace = database.saveWorkspace({
        path: join(directory, 'foreign'),
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const foreign = internals.runtime.createAgentSession({
        workspaceId: foreignWorkspace.id,
        runner: 'codex',
        cwd: foreignWorkspace.path,
        externalSessionId: 'foreign-session',
        modelId: 'gpt-5.3-codex',
        nativeControl: 'MAR_MANAGED'
      });
      await expect(
        internals.agentNetworkService.send(actor, { agentId: foreign.id, content: 'forbidden' })
      ).rejects.toThrow('SESSION_NOT_FOUND');
      await expect(
        internals.agentNetworkService.send(
          { sessionId: source.id },
          { agentId: child.id, content: 'message' }
        )
      ).rejects.toThrow('USER_AUTHORIZATION_REQUIRED');
    } finally {
      observer.close();
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('decides live authorized approvals regardless of relationships through the existing Run owner', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-approval-'));
    const database = new NodeDatabase(':memory:', 'network-approval');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      agentNetworkService: AgentNetworkService;
      agentNetworkObservations: AgentNetworkObservations;
    };
    const create = (id: string, parentSessionId?: string) =>
      internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        externalSessionId: id,
        modelId: 'gpt-5.3-codex',
        effort: 'medium',
        nativeControl: 'MAR_MANAGED',
        ...(parentSessionId ? { parentSessionId } : {})
      });
    const root = create('approval-root');
    const parent = create('approval-parent', root.id);
    const sibling = create('approval-sibling', root.id);
    const foreignOwner = create('approval-foreign-owner');
    const child = create('approval-child', parent.id);
    const observer = internals.agentNetworkObservations.attach(parent.id);
    const terminalObserver = internals.agentNetworkObservations.attach('terminal-observer');
    const actor = { sessionId: parent.id, requestUserId: 7 };
    const active = (sessionId: string, id: string, initiatedByUserId = 7) => {
      const run = internals.runtime.createMessageRun({
        sessionId,
        clientMessageId: id,
        content: 'work',
        initiatedByUserId
      }).run;
      const execution = internals.runtime.createExecution(run.id);
      internals.runtime.transitionRun(run.id, 'RUNNING');
      const approval = internals.runtime.createApproval({
        runId: execution.id,
        approvalId: id,
        expiresAt: Date.now() + 60_000,
        payload: { toolName: 'run_command', input: 'PRIVATE_INPUT' }
      });
      return { run, execution, approval };
    };
    try {
      const childExecution = active(child.id, 'child-approval');
      active(sibling.id, 'sibling-approval');
      const foreignApproval = active(foreignOwner.id, 'foreign-approval', 8).approval;
      const rootExecution = active(root.id, 'root-approval').execution;
      await expect(
        internals.agentNetworkService.send(actor, {
          agentId: foreignOwner.id,
          approval: { approvalId: 'foreign-approval', decision: 'approve' }
        })
      ).rejects.toThrow('RUN_OWNED_BY_ANOTHER_USER');
      expect(internals.runtime.getApproval(foreignApproval.id)).toMatchObject({
        status: 'PENDING'
      });
      const view = await internals.agentNetworkService.view(actor, { agentId: child.id });
      expect(view).toMatchObject({
        session: {
          pendingApprovals: [
            expect.objectContaining({
              approvalId: 'child-approval'
            })
          ]
        }
      });
      expect(JSON.stringify(view)).not.toContain('PRIVATE_INPUT');
      expect(JSON.stringify(view)).not.toContain(childExecution.run.id);
      expect(JSON.stringify(view)).not.toContain(childExecution.execution.id);
      for (const [agentId, approvalId] of [
        [sibling.id, 'sibling-approval'],
        [root.id, 'root-approval']
      ] as const)
        expect(
          await internals.agentNetworkService.send(actor, {
            agentId,
            approval: { approvalId, decision: 'approve' }
          })
        ).toMatchObject({
          approval: { status: 'applied', result: { approvalId, decision: 'approve' } }
        });
      internals.agentNetworkObservations.publishChild({
        parentId: root.id,
        childId: sibling.id,
        runId: 'other-run',
        executionId: 'other-execution',
        kind: 'message',
        value: 'unrelated'
      });
      expect(observer.capture(sibling.id)).toBeUndefined();
      internals.agentNetworkObservations.publishChild({
        childId: root.id,
        runId: 'root-run',
        executionId: 'root-execution',
        kind: 'message',
        value: 'unrelated root'
      });
      expect(observer.capture(root.id)).toBeUndefined();
      expect(
        await internals.agentNetworkService.send(actor, {
          agentId: child.id,
          approval: { approvalId: 'child-approval', decision: 'approve' }
        })
      ).toMatchObject({
        approval: {
          status: 'applied',
          result: { approvalId: 'child-approval', decision: 'approve' }
        }
      });
      await expect(
        internals.agentNetworkService.send(actor, {
          agentId: child.id,
          approval: { approvalId: 'child-approval', decision: 'approve' }
        })
      ).rejects.toThrow();
      const terminal = actorForAuthenticatedTerminal(
        { sessionId: '', observationId: 'terminal-observer', requestUserId: 7 },
        workspace.id
      );
      internals.runtime.createApproval({
        runId: rootExecution.id,
        approvalId: 'root-terminal-approval',
        expiresAt: Date.now() + 60_000,
        payload: { toolName: 'run_command', input: 'PRIVATE_INPUT' }
      });
      expect(
        await internals.agentNetworkService.send(terminal, {
          agentId: root.id,
          approval: { approvalId: 'root-terminal-approval', decision: 'reject' }
        })
      ).toMatchObject({
        approval: { status: 'applied', result: { decision: 'reject' } }
      });
    } finally {
      observer.close();
      terminalObserver.close();
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('submits idle send with Goal and message once through the Goal owner', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-idle-'));
    const database = new NodeDatabase(':memory:', 'network-idle-goal');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const script = vi.fn((_input: unknown) => [{ type: 'long-running' }] as const);
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      fakeScript: script,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      goalRuntime: GoalRuntime;
      agentNetworkService: AgentNetworkService;
      agentNetworkObservations: AgentNetworkObservations;
      sessionMessageService: { submitGoal(input: Record<string, unknown>): Promise<unknown> };
      marctlExecutionCredentials: { request(input: unknown): Promise<string> };
    };
    const parent = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'idle-parent',
      modelId: 'gpt-5.3-codex',
      effort: 'medium',
      nativeControl: 'MAR_MANAGED'
    });
    const child = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'idle-child',
      parentSessionId: parent.id,
      modelId: 'gpt-5.3-codex',
      effort: 'medium',
      nativeControl: 'MAR_MANAGED'
    });
    const observer = internals.agentNetworkObservations.attach(parent.id);
    const submit = vi.spyOn(internals.sessionMessageService, 'submitGoal');
    const exchange = vi
      .spyOn(internals.marctlExecutionCredentials, 'request')
      .mockResolvedValue('child-token');
    try {
      expect(
        await internals.agentNetworkService.send(
          {
            sessionId: parent.id,
            requestUserId: 7,
            secretEnvironment: {
              MAR_CTL_USER_TOKEN: 'caller-token',
              NETWORK_TEST_SECRET: 'permitted'
            }
          },
          {
            agentId: child.id,
            content: 'The single body',
            clientMessageId: 'idle-send',
            goal: { objective: 'Finish the work' }
          }
        )
      ).toMatchObject({ message: { status: 'accepted' }, goal: { status: 'applied' } });
      await vi.waitFor(() => expect(script).toHaveBeenCalledOnce());
      const starts = submit.mock.calls.filter(([input]) => input.kind === 'start');
      expect(starts).toHaveLength(1);
      expect(starts[0]?.[0]).toMatchObject({
        clientMessageId: 'idle-send',
        messageContent: 'The single body',
        suppressNotifications: true
      });
      expect(starts[0]?.[0].secretEnvironment).toEqual({
        MAR_CTL_USER_TOKEN: 'caller-token',
        NETWORK_TEST_SECRET: 'permitted'
      });
      expect(exchange).toHaveBeenCalledOnce();
      expect(JSON.stringify(script.mock.calls[0]?.[0])).not.toContain('caller-token');
      expect(internals.goalRuntime.get(child.id)?.objective).toBe('Finish the work');
      expect(JSON.stringify(script.mock.calls[0]?.[0]).match(/The single body/g)).toHaveLength(1);
      expect(internals.runtime.conversationTail(child.id)).toHaveLength(1);
    } finally {
      observer.close();
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('creates a Goal-owned child, observes output, sends, waits and stops through existing owners', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-owner-'));
    const database = new NodeDatabase(':memory:', 'network-owner-integration');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    database.saveRunnerDefaults({
      runner: 'codex',
      modelId: 'gpt-5.3-codex',
      effort: 'medium',
      access: 'auto'
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      fakeScript: () => [{ type: 'long-running' }],
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      goalRuntime: GoalRuntime;
      continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
      agentNetworkService: AgentNetworkService;
      agentNetworkObservations: AgentNetworkObservations;
      emitRunEvent(
        id: string,
        type: string,
        payload: unknown,
        status?: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'
      ): void;
    };
    const parent = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'network-parent',
      modelId: 'parent-non-default',
      effort: 'high',
      nativeControl: 'MAR_MANAGED'
    });
    const observations = internals.agentNetworkObservations.attach(parent.id);
    const actor = {
      sessionId: parent.id,
      requestUserId: 7,
      secretEnvironment: { NETWORK_TEST_SECRET: 'test-secret-value' }
    };
    try {
      const started = (await internals.agentNetworkService.start(actor, {
        content: 'Deliver the body once',
        clientMessageId: 'network-first',
        goal: { objective: 'Complete the child task' }
      })) as { agentId: string };
      expect(JSON.stringify(started)).not.toContain('test-secret-value');
      const child = internals.runtime.getAgentSession(started.agentId)!;
      expect(child.parentSessionId).toBe(parent.id);
      expect(child.modelId).toBe('gpt-5.3-codex');
      expect(child.effort).toBe('medium');
      expect(internals.goalRuntime.get(child.id)?.objective).toBe('Complete the child task');
      const run = internals.runtime.activeSessionRun(child.id)!;
      expect(run.suppressNotifications).toBe(true);
      expect(
        await internals.agentNetworkService.wait(actor, {
          agentId: child.id,
          waitMs: 0
        })
      ).toMatchObject({ agentId: child.id, runId: run.id, waitOutcome: 'snapshot' });
      await vi.waitFor(() => expect(internals.runtime.currentExecutionId(run.id)).toBeTruthy());
      const executionId = internals.runtime.currentExecutionId(run.id)!;
      expect(executionId).toBeTruthy();
      const goalInput = (runId: string) => {
        const item = internals.runtime
          .conversationTurnForRun(runId)
          ?.items.find(({ kind }) => kind === 'user_message');
        return parseComposerTags((item!.payload as { text: string }).text);
      };
      expect(goalInput(run.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'mar_session_origin',
            payload: { sessionId: parent.id, name: parent.id, relation: 'parent' }
          })
        ])
      );
      internals.emitRunEvent(executionId, 'conversation.item', {
        itemId: 'child-progress',
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'child progress' }
      });
      expect((await observations.collect(new AbortController().signal))[0]?.content).toContain(
        'child progress'
      );
      expect(
        await internals.agentNetworkService.wait(actor, {
          agentId: child.id,
          waitFor: 'message',
          waitMs: 0
        })
      ).toMatchObject({ agentId: child.id, executionId, waitOutcome: 'snapshot' });
      expect(
        await internals.agentNetworkService.send(actor, {
          agentId: child.id,
          content: 'Continue later',
          deliveryIntent: 'QUEUE'
        })
      ).toMatchObject({ message: { status: 'accepted' } });
      expect(
        internals.runtime
          .sessionQueue(child.id)
          .itemIds.some((id) =>
            internals.runtime.getQueueItem(id)?.content.includes('Continue later')
          )
      ).toBe(true);
      const queued = internals.runtime
        .sessionQueue(child.id)
        .itemIds.map((id) => internals.runtime.getQueueItem(id))
        .find((item) => item?.content.includes('Continue later'));
      expect(queued?.suppressNotifications).toBe(true);
      expect(await internals.agentNetworkService.stop(actor, { agentId: child.id })).toMatchObject({
        agentId: child.id,
        cancel: { status: 'accepted' }
      });
      expect(internals.goalRuntime.get(child.id)).toBeUndefined();
      await vi.waitFor(() => {
        expect(internals.runtime.executionSnapshot(executionId)?.status).toMatch(
          /INTERRUPTED|CANCELLED/
        );
      });
      expect(
        await internals.agentNetworkService.wait(actor, {
          agentId: child.id,
          waitMs: 1_000
        })
      ).toMatchObject({ agentId: child.id, executionId, waitOutcome: 'completion' });
      await vi.waitFor(() => {
        expect(internals.runtime.activeSessionRun(child.id)).toBeUndefined();
      });
      expect(await internals.agentNetworkService.stop(actor, { agentId: child.id })).toMatchObject({
        agentId: child.id,
        cancel: { status: 'idle', result: { status: 'IDLE' } },
        goal: { status: 'unchanged' }
      });
      expect(
        await internals.agentNetworkService.send(actor, {
          agentId: parent.id,
          goal: { objective: 'Review the result locally' }
        })
      ).toMatchObject({ goal: { status: 'applied' } });
      const selfRunId = internals.runtime.activeSessionRun(parent.id)!.id;
      await vi.waitFor(() => expect(internals.runtime.currentExecutionId(selfRunId)).toBeTruthy());
      expect(goalInput(selfRunId)).toEqual([
        expect.objectContaining({
          kind: 'mar_goal_start',
          payload: { objective: 'Review the result locally' }
        })
      ]);
      const selfExecutionId = internals.runtime.currentExecutionId(selfRunId)!;
      const invoke = agentNetworkInvoke({
        sessionId: parent.id,
        runtime: internals.runtime,
        coordinator: internals.continuousRunCoordinator,
        service: internals.agentNetworkService
      });
      expect(
        await invoke(
          selfExecutionId,
          'send',
          { agentId: parent.id, goal: { objective: 'Verify the result next' } },
          { signal: new AbortController().signal } as ExtensionOperationContext
        )
      ).toMatchObject({ goal: { status: 'applied' } });
      expect(internals.runtime.currentExecutionId(selfRunId)).toBe(selfExecutionId);
      const queuedSelfGoal = internals.runtime
        .sessionQueue(parent.id)
        .itemIds.map((id) => internals.runtime.getQueueItem(id))
        .find((item) => item?.goalInput === true);
      expect(parseComposerTags(queuedSelfGoal!.content)).toEqual([
        expect.objectContaining({
          kind: 'mar_goal_start',
          payload: { objective: 'Verify the result next' }
        })
      ]);
    } finally {
      observations.close();
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('admits more than sixteen created and active direct children without a Subagent package quota', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-fanout-'));
    const database = new NodeDatabase(':memory:', 'network-fanout');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      fakeScript: () => [{ type: 'long-running' }],
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      agentNetworkService: AgentNetworkService;
      agentNetworkObservations: AgentNetworkObservations;
    };
    const parent = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'fanout-parent',
      modelId: 'gpt-5.3-codex',
      effort: 'medium',
      nativeControl: 'MAR_MANAGED'
    });
    const observations = internals.agentNetworkObservations.attach(parent.id);
    try {
      const actor = { sessionId: parent.id, requestUserId: 7 };
      const children: string[] = [];
      for (let index = 0; index < 17; index++) {
        const result = (await internals.agentNetworkService.start(actor, {
          content: `child ${index}`
        })) as { agentId: string };
        children.push(result.agentId);
      }
      expect(new Set(children).size).toBe(17);
      for (const id of children) {
        expect(internals.runtime.getAgentSession(id)?.parentSessionId).toBe(parent.id);
        expect(internals.runtime.activeSessionRun(id)).toBeDefined();
      }
      await vi.waitFor(() => {
        for (const id of children) {
          const run = internals.runtime.activeSessionRun(id)!;
          const executionId = internals.runtime.currentExecutionId(run.id);
          expect(executionId).toBeTruthy();
          expect(internals.runtime.executionSnapshot(executionId!)?.status).toBe('RUNNING');
        }
      });
    } finally {
      observations.close();
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
