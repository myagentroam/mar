import { describe, expect, it } from 'vitest';
import {
  NODE_PROTOCOL_VERSION,
  capabilityAvailabilitySchema,
  conversationItemDeltaSchema,
  conversationItemSchema,
  conversationImageAttachmentSchema,
  runImageReadInputSchema,
  eventCursorSchema,
  conversationImageReadInputSchema,
  conversationRollbackInputSchema,
  nodeErrorSchema,
  nodeEnvelopeSchema,
  nodeCapabilitiesSchema,
  runnerCommandDescriptorSchema,
  runnerDefaultConfigurationSchema,
  runnerNameSchema,
  runEventSchema,
  runnerUsageSchema,
  runnerUsageStatusSchema,
  serverWorkbenchCapabilitiesSchema,
  terminalAttachTicketSchema,
  terminalDataFrameSchema,
  workspaceFileListSchema,
  workspaceContentSearchSchema,
  workspaceFileReferenceSchema,
  workspaceSymbolDefinitionSchema,
  workspaceSymbolIndexPreparationSchema,
  workspaceGitSyncSchema,
  workspaceGitSyncResultSchema,
  workbenchNodeOperationSchema
} from '../../src/index.js';

describe('Workbench protocol contracts', () => {
  it('keeps the positive integer range for Run sequences without requiring a payload', () => {
    const event = { runId: 'run', sequence: 2 ** 53, eventType: 'started' };
    expect(runEventSchema.parse(event)).toStrictEqual(event);
    for (const sequence of [0, -1, 0.1, 1e-8, '1', null])
      expect(runEventSchema.safeParse({ ...event, sequence }).success).toBe(false);
  });
  it('accepts an optional authoritative Run event timestamp', () => {
    expect(
      runEventSchema.parse({
        runId: 'run-old-node',
        sequence: 1,
        eventType: 'text.delta',
        payload: { text: 'hello' }
      }).createdAt
    ).toBeUndefined();
    expect(
      runEventSchema.parse({
        runId: 'run-1',
        sequence: 1,
        eventType: 'text.delta',
        payload: { text: 'hello' },
        createdAt: 1_700_000_000_000
      }).createdAt
    ).toBe(1_700_000_000_000);
  });
  it('accepts OpenCode as a product Runner', () => {
    expect(runnerNameSchema.parse('opencode')).toBe('opencode');
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false },
        openCode: { available: true, version: '2.6.7' }
      }).success
    ).toBe(true);
    expect(
      runnerDefaultConfigurationSchema.safeParse({
        runner: 'opencode',
        modelId: 'openrouter/anthropic/claude-sonnet-4.5',
        effort: 'high',
        access: 'default'
      }).success
    ).toBe(true);
  });
  it('accepts Node envelopes of any positive safe integer version', () => {
    const envelope = { id: 'node-request', type: 'node.request', payload: {} };
    for (const version of [
      NODE_PROTOCOL_VERSION - 1,
      NODE_PROTOCOL_VERSION,
      NODE_PROTOCOL_VERSION + 1
    ])
      expect(nodeEnvelopeSchema.parse({ ...envelope, version, futureField: true })).toEqual({
        ...envelope,
        version
      });
    for (const version of [0, -1, 3.5, '3', undefined, Number.MAX_SAFE_INTEGER + 1])
      expect(nodeEnvelopeSchema.safeParse({ ...envelope, version }).success).toBe(false);
  });
  it('requires an explanatory reason for unavailable capability', () => {
    expect(
      capabilityAvailabilitySchema.safeParse({ available: true, reasonCode: null }).success
    ).toBe(true);
    expect(
      capabilityAvailabilitySchema.safeParse({ available: false, reasonCode: 'PTY_UNAVAILABLE' })
        .success
    ).toBe(true);
    expect(
      capabilityAvailabilitySchema.safeParse({ available: true, reasonCode: 'STALE' }).success
    ).toBe(false);
    expect(
      capabilityAvailabilitySchema.safeParse({ available: false, reasonCode: null }).success
    ).toBe(false);
  });
  it('drops additive fields at each level of a Node capability report', () => {
    const report = {
      platform: 'linux',
      architecture: 'x64',
      nodeVersion: 'v24.0.0',
      metadata: {
        osRelease: '6.8.0',
        runtimeCommands: [{ id: 'git', command: 'git', available: true }],
        upgradeProgress: { apiVersion: 1 }
      },
      codex: { available: false },
      claudeCode: { available: false },
      conversationHosting: {
        state: 'DISABLED',
        apiVersion: 1,
        acceptsNewConversations: false,
        supportsExistingConversations: false,
        capacity: 'AVAILABLE'
      },
      promptCompletion: { apiVersion: 1 },
      chatgptLogin: { apiVersion: 1, loopback: true },
      workspaceDirectTransfer: {
        apiVersion: 3,
        transport: true,
        upload: true,
        download: true,
        range: true,
        gitCommitBlob: true,
        maxChunkBytes: 256 * 1024
      },
      terminalDirect: { apiVersion: 1, transport: true },
      browser: { apiVersion: 1, nodeGeneration: 'generation-1', ice: false },
      remoteDesktop: {
        apiVersion: 1,
        available: false,
        nodeGeneration: 'generation-1',
        reasonCode: 'DESKTOP_UNAVAILABLE'
      },
      sessionAside: { apiVersion: 1 },
      automationExecution: { apiVersion: 1 },
      sessionGroups: { apiVersion: 1 }
    };
    const extra = { futureField: true };
    expect(
      nodeCapabilitiesSchema.parse({
        ...Object.fromEntries(
          Object.entries(report).map(([key, value]) => [
            key,
            typeof value === 'object' ? { ...value, ...extra } : value
          ])
        ),
        ...extra,
        metadata: {
          ...report.metadata,
          ...extra,
          runtimeCommands: report.metadata.runtimeCommands.map((command) => ({
            ...command,
            ...extra
          })),
          upgradeProgress: { ...report.metadata.upgradeProgress, ...extra }
        }
      })
    ).toEqual(report);
    expect(
      nodeCapabilitiesSchema.safeParse({
        ...report,
        metadata: { ...report.metadata, upgradeProgress: { apiVersion: 2, ...extra } }
      }).success
    ).toBe(false);
    expect(
      nodeCapabilitiesSchema.safeParse({
        ...report,
        metadata: { runtimeCommands: Array(17).fill(report.metadata.runtimeCommands[0]) }
      }).success
    ).toBe(false);
  });
  it('rejects incompatible Workbench protocol versions', () => {
    const capability = {
      workbenchProtocolVersion: 1,
      serverVersion: '0.1.4',
      conversationItemVersions: [2],
      supportsSessionDetailStream: true,
      supportsTerminalBrowserRelay: true,
      supportsTerminalNodeDataChannel: true,
      maxSseSubscriptionsPerUser: 8,
      maxTerminalBrowserConnectionsPerUser: 2
    };
    expect(serverWorkbenchCapabilitiesSchema.safeParse(capability).success).toBe(true);
    const configured = { ...capability, promptCompletionConfigured: false };
    expect(serverWorkbenchCapabilitiesSchema.parse({ ...configured, future: true })).toEqual(
      configured
    );
    expect(
      serverWorkbenchCapabilitiesSchema.safeParse({
        ...capability,
        promptCompletionConfigured: 'false'
      }).success
    ).toBe(false);
    expect(
      serverWorkbenchCapabilitiesSchema.safeParse({ ...capability, workbenchProtocolVersion: 2 })
        .success
    ).toBe(false);
  });
  it('accepts Node and Server application version metadata while keeping it optional', () => {
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'linux',
        architecture: 'x64',
        nodeAppVersion: '0.1.4',
        nodeVersion: 'v24.0.0',
        metadata: {
          osRelease: '6.8.0',
          osVersion: 'Linux',
          runtimeCommands: [
            {
              id: 'npx',
              command: 'npx',
              available: true,
              version: '10.9.2',
              path: '/usr/bin/npx'
            }
          ]
        },
        codex: { available: false },
        claudeCode: { available: false }
      }).success
    ).toBe(true);
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'windows',
        architecture: 'x64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false }
      }).success
    ).toBe(true);
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'macos',
        architecture: 'arm64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false }
      }).success
    ).toBe(true);
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'win32',
        architecture: 'x64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false }
      }).success
    ).toBe(false);
    expect(
      serverWorkbenchCapabilitiesSchema.safeParse({
        workbenchProtocolVersion: 1,
        serverVersion: '0.1.4',
        conversationItemVersions: [2],
        supportsSessionDetailStream: false,
        supportsTerminalBrowserRelay: true,
        supportsTerminalNodeDataChannel: true,
        maxSseSubscriptionsPerUser: 8,
        maxTerminalBrowserConnectionsPerUser: 10
      }).success
    ).toBe(true);
  });
  it('requires a stable reason when a runner command is unavailable', () => {
    const command = {
      id: 'compact',
      runner: 'codex',
      label: 'Compact context',
      description: 'Compact the current session',
      inputHint: '/compact [instructions]',
      source: 'CODEX_APP_SERVER',
      interaction: 'IMMEDIATE_ACTION',
      available: false,
      reasonCode: 'RUNNER_COMMAND_UNSUPPORTED'
    };
    expect(runnerCommandDescriptorSchema.safeParse(command).success).toBe(true);
    expect(runnerCommandDescriptorSchema.safeParse({ ...command, reasonCode: null }).success).toBe(
      false
    );
  });
  it('types account usage separately from runner execution and closes its Node operations', () => {
    expect(
      runnerUsageStatusSchema.safeParse({
        runner: 'codex',
        available: false,
        reasonCode: 'OFFICIAL_OAUTH_REQUIRED'
      }).success
    ).toBe(true);
    expect(
      runnerUsageSchema.safeParse({
        runner: 'claude-code',
        windows: [
          {
            id: 'five_hour',
            label: '5-hour allowance',
            usedPercentage: 35,
            resetsAt: 1_000
          }
        ],
        fetchedAt: 500,
        cached: false
      }).success
    ).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('runner.usage.status').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('runner.usage.read').success).toBe(true);
  });
  it('accepts only typed conversation items and deltas', () => {
    const base = {
      id: 'item-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      runId: 'run-1',
      parentItemId: null,
      sourceSequence: 1,
      revision: 0,
      status: 'IN_PROGRESS',
      startedAt: 1,
      completedAt: null
    };
    const assistant = conversationItemSchema.parse({
      ...base,
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: {
        text: 'hello',
        format: 'markdown',
        model: null,
        performance: { latencyMs: 420, tokensPerSecond: 42 }
      }
    });
    expect(assistant.payload).not.toHaveProperty('performance');
    const finalMessage = conversationItemSchema.parse({
      ...base,
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: { text: 'answer', format: 'markdown', model: null, phase: 'final_answer' }
    });
    expect(finalMessage.payload).toMatchObject({ phase: 'final_answer' });
    expect(
      conversationItemSchema.safeParse({
        ...base,
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'answer', format: 'markdown', model: null, phase: 'unknown' }
      }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        kind: 'tool_call',
        payload: {
          namespace: 'mar-agent',
          toolName: 'agent_wait',
          title: 'agent_wait',
          inputSummary: '{"agentId":"task-1"}',
          outputSummary: null,
          progressLabel: null,
          errorCode: null,
          truncated: false,
          subagentOperation: 'STATUS',
          subagentWait: true,
          subagentId: 'task-1',
          subagentSessionId: 'session-1',
          subagentModelId: 'review',
          subagentModelName: 'Review Agent',
          subagentReasoningEffort: 'high',
          subagentLatestMessage: {
            itemId: 'message-1',
            turnId: 'turn-child-1',
            phase: 'final_answer',
            text: 'Inspection completed.',
            timestamp: '2026-09-12T00:00:00.000Z',
            truncated: false
          }
        }
      }).data
    ).toMatchObject({ payload: { subagentWait: true, subagentSessionId: 'session-1' } });
    expect(
      conversationItemSchema.safeParse({
        ...base,
        kind: 'tool_call',
        payload: {
          namespace: 'mar-agent',
          toolName: 'agent_wait',
          title: 'agent_wait',
          inputSummary: null,
          outputSummary: null,
          progressLabel: null,
          errorCode: null,
          truncated: false,
          subagentOperation: 'STATUS',
          subagentLatestMessage: {
            itemId: 'message-1',
            turnId: 'turn-child-1',
            phase: 'final_answer',
            text: 'x'.repeat(10_001),
            timestamp: '2026-09-12T00:00:00.000Z'
          }
        }
      }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        kind: 'tool_call',
        payload: {
          namespace: 'mar-agent',
          toolName: 'agent_wait',
          title: 'agent_wait',
          inputSummary: null,
          outputSummary: null,
          progressLabel: null,
          errorCode: null,
          truncated: false,
          subagentOperation: 'STATUS',
          subagentLatestMessage: {
            itemId: 'message-1',
            turnId: 'turn-child-1',
            phase: 'commentary',
            text: '\u{1F680}'.repeat(10_000),
            timestamp: '2026-09-12T00:00:00.000Z'
          }
        }
      }).success
    ).toBe(true);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        kind: 'tool_call',
        payload: {
          namespace: 'mar-agent',
          toolName: 'agent_wait',
          title: 'agent_wait',
          inputSummary: null,
          outputSummary: null,
          progressLabel: null,
          errorCode: null,
          truncated: false,
          subagentOperation: 'UNKNOWN'
        }
      }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        kind: 'error',
        status: 'FAILED',
        payload: {
          code: 'RUNNER_FAILED',
          message: 'x'.repeat(1001),
          recoverable: true,
          retryAfterMs: null
        }
      }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({ ...base, kind: 'assistant_message', payload: {} }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        kind: 'error',
        status: 'FAILED',
        payload: {
          code: 'HTTP_429',
          message: 'Too many requests.',
          httpStatus: 429,
          recoverable: true,
          retryAfterMs: null
        }
      }).success
    ).toBe(true);
    expect(
      conversationItemDeltaSchema.safeParse({
        kind: 'assistant_text_append',
        itemId: 'item-1',
        itemRevision: 1,
        text: 'world'
      }).success
    ).toBe(true);
    expect(conversationItemDeltaSchema.safeParse({ kind: 'raw_json', payload: {} }).success).toBe(
      false
    );
  });
  it('keeps compact lifecycle phases closed while accepting optional async state facts', () => {
    const base = {
      id: 'compact-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      runId: 'run-1',
      parentItemId: null,
      sourceSequence: 1,
      revision: 0,
      startedAt: 1,
      completedAt: null,
      kind: 'context_compaction'
    };
    const legacy = {
      ...base,
      status: 'IN_PROGRESS',
      payload: { phase: 'STARTED', summary: null }
    };
    expect(conversationItemSchema.parse(legacy).payload).toEqual(legacy.payload);

    const background = {
      ...base,
      status: 'IN_PROGRESS',
      payload: {
        phase: 'STARTED',
        summary: null,
        trigger: 'AUTOMATIC',
        mode: 'BACKGROUND',
        stage: 'WAITING',
        anchorItemId: 'mar-agent-message:prefix'
      }
    };
    expect(conversationItemSchema.parse(background).payload).toEqual(background.payload);

    const retained = {
      ...base,
      status: 'COMPLETED',
      completedAt: 2,
      payload: {
        phase: 'COMPLETED',
        summary: null,
        trigger: 'MANUAL',
        mode: 'BACKGROUND',
        anchorItemId: 'mar-agent-message:prefix',
        retainedContext: true
      }
    };
    expect(conversationItemSchema.parse(retained).payload).toEqual(retained.payload);
    expect(
      conversationItemSchema.safeParse({
        ...retained,
        payload: { ...retained.payload, trigger: 'BACKGROUND' }
      }).success
    ).toBe(false);

    const failed = {
      ...base,
      status: 'FAILED',
      completedAt: 2,
      payload: {
        phase: 'STARTED',
        summary: null,
        mode: 'BACKGROUND',
        code: 'MAR_AGENT_COMPACT_FAILED'
      }
    };
    expect(conversationItemSchema.parse(failed).status).toBe('FAILED');
    expect(
      conversationItemSchema.safeParse({
        ...background,
        payload: { ...background.payload, stage: 'FAILED' }
      }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({
        ...background,
        payload: { ...background.payload, phase: 'FAILED' }
      }).success
    ).toBe(false);
  });
  it('keeps controlled references for user image attachments and rejects host paths', () => {
    const item = {
      id: 'image-user',
      sessionId: 'session-1',
      turnId: 'turn-1',
      runId: null,
      parentItemId: null,
      sourceSequence: 1,
      revision: 0,
      kind: 'user_message',
      status: 'COMPLETED',
      startedAt: 1,
      completedAt: 2,
      payload: {
        clientMessageId: null,
        text: '',
        contexts: [],
        delivery: 'ACCEPTED',
        attachments: [
          {
            name: 'image.png',
            mime: 'image/png',
            runId: 'native-history:session-1',
            imageIndex: 0
          },
          { name: 'unavailable.png', mime: 'image/png' }
        ]
      }
    };
    const bound = { ...item.payload, attachmentFileIndexes: [2, null] };
    expect(
      conversationItemSchema.parse({ ...item, payload: { ...bound, futureField: true } }).payload
    ).toEqual(bound);
    for (const attachmentFileIndexes of [[-1, null], [2], [2, null, 3]]) {
      expect(
        conversationItemSchema.safeParse({
          ...item,
          payload: { ...bound, attachmentFileIndexes }
        }).success
      ).toBe(false);
    }
    expect(
      conversationItemSchema.safeParse({
        ...item,
        payload: { ...bound, attachments: undefined }
      }).success
    ).toBe(false);
    expect(conversationItemSchema.parse(item).payload).toEqual(item.payload);
    expect(
      conversationItemSchema.safeParse({
        ...item,
        payload: {
          ...item.payload,
          attachments: [{ ...item.payload.attachments[0], localPath: '/private/image.png' }]
        }
      }).success
    ).toBe(false);
  });
  it('keeps controlled references for tool image attachments and rejects host paths', () => {
    const base = {
      id: 'image-item-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      runId: 'run-1',
      parentItemId: null,
      sourceSequence: 1,
      revision: 0,
      kind: 'tool_call' as const,
      status: 'COMPLETED' as const,
      startedAt: 1,
      completedAt: 2
    };
    const payload = {
      namespace: 'mar-agent',
      toolName: 'codex_image_gen',
      title: 'codex_image_gen',
      inputSummary: '{"prompt":"A lighthouse in a storm."}',
      outputSummary: 'image-call.png',
      progressLabel: null,
      errorCode: null,
      truncated: false,
      toolCategory: 'IMAGE_GENERATION' as const,
      attachments: [
        {
          name: 'image-call.png',
          mime: 'image/png',
          byteSize: 68,
          runId: 'native-history:session-1',
          imageIndex: 0
        }
      ]
    };

    expect(conversationItemSchema.parse({ ...base, payload }).payload).toEqual(payload);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        payload: {
          ...payload,
          attachments: [
            {
              ...payload.attachments[0],
              localPath:
                '/private/home/.mar/agent/sessions/session-1/generated_images/image-call.png'
            }
          ]
        }
      }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        payload: {
          ...payload,
          attachments: [{ name: 'image-call.png', mime: 'image/png', runId: 'run-1' }]
        }
      }).success
    ).toBe(false);
    expect(
      conversationItemSchema.safeParse({
        ...base,
        payload: { ...payload, toolCategory: 'SCREENSHOT' }
      }).success
    ).toBe(false);
  });
  it('keeps cursors scoped and terminal frames bounded', () => {
    expect(
      eventCursorSchema.safeParse({ scope: 'SESSION', streamId: 'session-1', cursor: 'opaque' })
        .success
    ).toBe(true);
    expect(
      eventCursorSchema.safeParse({ scope: 'UNKNOWN', streamId: 'session-1', cursor: 'opaque' })
        .success
    ).toBe(false);
    expect(
      terminalDataFrameSchema.safeParse({
        type: 'input',
        terminalId: 'terminal-1',
        data: new TextEncoder().encode('ls\n')
      }).success
    ).toBe(true);
    expect(
      terminalDataFrameSchema.safeParse({
        type: 'input',
        terminalId: 'terminal-1',
        data: new Uint8Array(65537)
      }).success
    ).toBe(false);
    expect(
      terminalAttachTicketSchema.safeParse({
        ticket: 'a'.repeat(32),
        nodeId: 'node-1',
        terminalId: 'terminal-1',
        userSessionFingerprint: 'fingerprint',
        issuedAt: 10,
        expiresAt: 20
      }).success
    ).toBe(true);
    expect(
      terminalAttachTicketSchema.safeParse({
        ticket: 'a'.repeat(32),
        nodeId: 'node-1',
        terminalId: 'terminal-1',
        userSessionFingerprint: 'fingerprint',
        issuedAt: 20,
        expiresAt: 10
      }).success
    ).toBe(false);
  });
  it('keeps Workbench Node operations a closed allowlist', () => {
    expect(workbenchNodeOperationSchema.safeParse('session.graph').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('schedule.task.list').success).toBe(false);
    expect(workbenchNodeOperationSchema.safeParse('schedule.task.create').success).toBe(false);
    expect(workbenchNodeOperationSchema.safeParse('session.schedule.list').success).toBe(false);
    expect(workbenchNodeOperationSchema.safeParse('session.schedule.agent.save').success).toBe(
      false
    );
    expect(workbenchNodeOperationSchema.safeParse('session.schedule.agent.delete').success).toBe(
      false
    );
    expect(workbenchNodeOperationSchema.safeParse('workspace.files.list').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('workspace.files.mutate').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('workspace.sessions.cleanup').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('session.command.execute').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('session.context.read').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('runner.defaults.save').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('run.image.read').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('conversation.runtime.image.read').success).toBe(
      true
    );
    expect(workbenchNodeOperationSchema.safeParse('conversation.runtime.rollback').success).toBe(
      true
    );
    expect(workbenchNodeOperationSchema.safeParse('shell.execute').success).toBe(false);
  });
  it('keeps Hosted Conversation image reads owner-scoped and strict', () => {
    expect(
      conversationImageReadInputSchema.safeParse({
        conversationId: 'conversation-1',
        runId: 'native-history:conversation:conversation-1',
        imageRef: 'file:session%3Agenerated.png'
      }).success
    ).toBe(true);
    expect(
      conversationImageReadInputSchema.safeParse({
        conversationId: 'conversation-1',
        runId: 'native-history:conversation:conversation-1',
        imageIndex: -1
      }).success
    ).toBe(false);
    expect(
      conversationImageReadInputSchema.safeParse({
        conversationId: 'conversation-1',
        runId: 'native-history:conversation:conversation-1',
        imageRef: 'file:session%3Agenerated.png',
        nodeId: 'node-1'
      }).success
    ).toBe(false);
  });
  it('pairs a controlled image namespace with exactly one selector', () => {
    const attachment = {
      name: 'generated.png',
      mime: 'image/png',
      runId: 'native-history:session',
      imageRef: 'file:session%3Agenerated.png'
    };
    expect(conversationImageAttachmentSchema.parse(attachment)).toEqual(attachment);
    for (const invalid of [
      { ...attachment, imageIndex: 0 },
      { ...attachment, runId: undefined },
      { ...attachment, imageRef: undefined },
      { ...attachment, imageRef: '/arbitrary/path.png' }
    ])
      expect(conversationImageAttachmentSchema.safeParse(invalid).success).toBe(false);
    expect(runImageReadInputSchema.safeParse({ runId: 'run-1', imageIndex: 0 }).success).toBe(true);
    expect(
      runImageReadInputSchema.safeParse({ runId: attachment.runId, imageRef: attachment.imageRef })
        .success
    ).toBe(true);
    expect(
      runImageReadInputSchema.safeParse({
        runId: attachment.runId,
        imageRef: attachment.imageRef,
        imageIndex: 0
      }).success
    ).toBe(false);
    expect(
      conversationImageReadInputSchema.safeParse({
        conversationId: 'conversation-1',
        runId: 'native-history:conversation:conversation-1',
        imageIndex: 0
      }).success
    ).toBe(false);
  });
  it('keeps Hosted Conversation rollback owner-scoped and strict', () => {
    expect(
      conversationRollbackInputSchema.safeParse({
        conversationId: 'conversation-1',
        turnId: 'turn-2',
        boundary: 'turn-1'
      }).success
    ).toBe(true);
    expect(
      conversationRollbackInputSchema.safeParse({
        conversationId: 'conversation-1',
        turnId: 'turn-2',
        boundary: null,
        nodeId: 'node-1'
      }).success
    ).toBe(false);
  });
  it('types Node-local Composer defaults without creating a Runner default option', () => {
    for (const extra of [{ model: 'old' }, { modelId: 'new', model: 'old' }])
      expect(
        runnerDefaultConfigurationSchema.safeParse({
          runner: 'codex',
          effort: 'medium',
          access: 'on-request',
          ...extra
        }).success
      ).toBe(false);
    expect(
      runnerDefaultConfigurationSchema.safeParse({
        runner: 'codex',
        modelId: 'gpt-5.6-sol',
        effort: 'medium',
        access: 'on-request'
      }).success
    ).toBe(true);
    expect(
      runnerDefaultConfigurationSchema.safeParse({
        runner: 'codex',
        modelId: '',
        effort: 'medium',
        access: 'on-request'
      }).success
    ).toBe(false);
  });
  it('types Files results and stable Workbench errors', () => {
    expect(
      workspaceFileListSchema.safeParse({
        entries: [],
        nextCursor: null,
        truncated: false,
        indexState: 'BUILDING'
      }).success
    ).toBe(true);
    expect(
      workspaceFileListSchema.safeParse({
        entries: [
          {
            path: 'deep/foo.ts',
            name: 'foo.ts',
            kind: 'FILE',
            size: 10,
            modifiedAt: 1,
            score: 999.98
          }
        ],
        nextCursor: null,
        truncated: false,
        indexState: 'READY'
      }).success
    ).toBe(true);
    expect(
      workspaceFileListSchema.safeParse({
        entries: [],
        nextCursor: null,
        truncated: false,
        indexState: 'WAIT_FOREVER'
      }).success
    ).toBe(false);
    expect(
      workspaceFileListSchema.safeParse({
        entries: [
          { path: 'foo.ts', name: 'foo.ts', kind: 'FILE', size: 10, modifiedAt: 1, score: Infinity }
        ],
        nextCursor: null,
        truncated: false
      }).success
    ).toBe(false);
    expect(
      workspaceFileListSchema.safeParse({
        entries: [{ path: 'src/main.ts', name: 'main.ts', kind: 'FILE', size: 10, modifiedAt: 1 }],
        nextCursor: null,
        truncated: false
      }).success
    ).toBe(true);
    expect(
      workspaceFileListSchema.safeParse({
        entries: [{ path: '/etc/passwd' }],
        nextCursor: null,
        truncated: false
      }).success
    ).toBe(false);
    expect(
      workspaceContentSearchSchema.safeParse({
        matches: [{ path: 'src/main.ts', line: 2, column: 1, preview: 'needle' }],
        engine: 'RIPGREP',
        truncated: false,
        skippedFiles: 0
      }).success
    ).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('workspace.content.search').success).toBe(true);
    expect(workbenchNodeOperationSchema.safeParse('workspace.symbol.definition').success).toBe(
      true
    );
    expect(
      workspaceFileReferenceSchema.safeParse({
        languageId: 'c-family',
        extractorId: 'c-family.include',
        kind: 'include',
        value: 'hal/ZOSHalMisc.h',
        from: 10,
        to: 26,
        sourceContext: { text: '#include "hal/ZOSHalMisc.h"', position: 10 }
      }).success
    ).toBe(true);
    expect(
      workspaceFileReferenceSchema.safeParse({
        languageId: 'markdown',
        extractorId: 'markdown.inline',
        kind: 'relative-file',
        value: '../guide.md',
        anchor: 'install',
        from: 10,
        to: 26,
        sourceContext: { text: '[Guide](../guide.md#install)', position: 10 }
      }).success
    ).toBe(true);
    expect(
      workspaceFileReferenceSchema.safeParse({
        languageId: 'c-family',
        extractorId: 'c-family.include',
        kind: 'include',
        value: 'hal/ZOSHalMisc.h',
        from: 26,
        to: 10,
        sourceContext: { text: '#include "hal/ZOSHalMisc.h"', position: 10 }
      }).success
    ).toBe(false);
    expect(
      workspaceFileReferenceSchema.safeParse({
        languageId: 'c-family',
        extractorId: 'c-family.include',
        kind: 'include',
        value: 'hal/ZOSHalMisc.h',
        from: 10,
        to: 26,
        sourceContext: { text: '#include "hal/ZOSHalMisc.h"', position: 28 }
      }).success
    ).toBe(true);
    expect(
      workspaceFileReferenceSchema.safeParse({
        languageId: 'c-family',
        extractorId: 'c-family.include',
        kind: 'include',
        value: 'hal/ZOSHalMisc.h',
        from: 10,
        to: 26,
        sourceContext: { text: 'a'.repeat(8 * 1024 + 1), position: 10 }
      }).success
    ).toBe(false);
    expect(workbenchNodeOperationSchema.safeParse('workspace.symbol.prepare').success).toBe(true);
    expect(workspaceSymbolIndexPreparationSchema.safeParse({ state: 'BUILDING' }).success).toBe(
      true
    );
    expect(
      workspaceSymbolDefinitionSchema.safeParse({
        state: 'STALE',
        targets: [
          {
            path: 'src/main.ts',
            line: 2,
            kind: 'function',
            preview: 'export function example() {}'
          }
        ],
        truncated: false
      }).success
    ).toBe(true);
    expect(
      workspaceSymbolDefinitionSchema.safeParse({
        state: 'FAILED',
        targets: [],
        truncated: false,
        failureCode: 'SYMBOL_INDEX_BUILD_FAILED'
      }).success
    ).toBe(true);
    expect(nodeErrorSchema.safeParse({ code: 'TERMINAL_REPLAY_GAP' }).success).toBe(true);
    expect(nodeErrorSchema.safeParse({ code: 'SHELL_EXECUTE' }).success).toBe(false);
  });
});
it('binds Git sync to the confirmed target and strips unknown fields', () => {
  const input = {
    repositoryPath: '',
    branch: 'main',
    head: 'a'.repeat(40),
    upstreamHead: 'b'.repeat(40),
    upstream: 'origin/main',
    ahead: 1,
    behind: 0
  };
  expect(workspaceGitSyncSchema.parse({ ...input, force: true })).toEqual(input);
  for (const patch of [
    { ahead: 0 },
    { behind: -1 },
    { head: 'HEAD' },
    { upstreamHead: undefined },
    { upstreamHead: 'origin/main' },
    { repositoryPath: 'child', worktreePath: '/tmp/another' }
  ])
    expect(workspaceGitSyncSchema.safeParse({ ...input, ...patch }).success).toBe(false);
  expect(
    workspaceGitSyncResultSchema.parse({ outcome: 'pushed', count: 1, stderr: 'private' })
  ).toEqual({ outcome: 'pushed', count: 1 });
  expect(workspaceGitSyncResultSchema.safeParse({ outcome: 'pulled', count: -1 }).success).toBe(
    false
  );
});
