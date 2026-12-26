import { describe, expect, it } from 'vitest';
import {
  agentOperationPresentationSchema,
  collaborationWhiteboardSchema,
  collaborationWhiteboardChangeDetailsSchema,
  codexCredentialSummarySchema,
  conversationItemSchema,
  conversationSegmentPageSchema,
  httpErrorResponseSchema,
  nodeEnvelopeSchema,
  memoryRecallSchema,
  nodeResponseErrorPayloadSchema,
  safePublicError,
  sessionAsideCapabilitySchema,
  workspaceSessionNavigationQuerySchema,
  runnerCommandDescriptorSchema,
  runnerNameSchema,
  marAgentModelSummarySchema,
  marAgentNodeModelSummarySchema,
  marAgentRuntimeModelConfigurationSchema,
  agentRunStatusSchema,
  sessionActivityStateSchema,
  runPerformanceSchema,
  sessionRuntimeCapabilitySchema,
  watchAcceptedSchema,
  watchEventSchema,
  workspaceQueueSchema,
  workspaceChangesSummarySchema,
  workspaceGitTrackingSchema,
  workspaceSessionCleanupResultSchema,
  workbenchNodeOperationSchema
} from '../../src/index.js';

describe('Workbench protocol contracts', () => {
  it('preserves runner-owned tool detail JSON in live items and history without relaxing core fields', () => {
    const item = {
      id: 'call',
      sessionId: 'session',
      turnId: 'turn',
      runId: null,
      parentItemId: null,
      sourceSequence: 1,
      revision: 0,
      kind: 'tool_call',
      status: 'COMPLETED',
      startedAt: 1,
      completedAt: 2,
      payload: {
        namespace: 'mar-agent',
        toolName: 'whiteboard',
        title: 'whiteboard',
        inputSummary: null,
        outputSummary: null,
        progressLabel: null,
        errorCode: null
      }
    };
    expect(conversationItemSchema.parse(item).payload).toEqual(item.payload);
    const payload = {
      ...item.payload,
      futurePublicFact: { value: 'projected by the Runner' },
      whiteboardOperation: { action: 'read', boardAgentId: 'owner', future: { optional: true } },
      toolPresentation: {
        kind: 'EXTENSION',
        name: 'example-new-tool',
        data: { values: [true, 4, null, { content: 'runner-owned' }] }
      }
    };
    const projectedItem = { ...item, payload };
    expect(conversationItemSchema.parse(projectedItem).payload).toEqual(payload);
    const page = conversationSegmentPageSchema.parse({
      unit: 'SEGMENT',
      segments: [
        {
          id: 'segment',
          index: 0,
          sessionId: 'session',
          turnId: 'turn',
          runId: null,
          status: 'SUCCEEDED',
          startedAt: 1,
          completedAt: 2,
          items: [projectedItem]
        }
      ],
      nextCursor: null,
      snapshotSequence: 1,
      source: 'runtime',
      readAt: 2,
      latestVisibleAt: 2
    });
    expect(page.segments[0]?.items[0]?.payload).toEqual(payload);
    expect(
      conversationItemSchema.safeParse({ ...item, payload: { ...payload, toolName: 1 } }).success
    ).toBe(false);
  });
  it('accepts only running and idle Session activity without the legacy managed state', () => {
    expect(sessionActivityStateSchema.parse('RUNNING')).toBe('RUNNING');
    expect(sessionActivityStateSchema.parse('IDLE')).toBe('IDLE');
    expect(sessionActivityStateSchema.safeParse('MANAGED_ACTIVE').success).toBe(false);
    expect(sessionActivityStateSchema.safeParse('SLEEPING').success).toBe(false);
  });
  it('preserves the optional Goal message marker while accepting ordinary Agent messages', () => {
    const operation = { action: 'SEND', targets: [], detail: { message: 'Inspect' } };
    expect(agentOperationPresentationSchema.parse(operation)).toEqual(operation);
    const goal = { ...operation, detail: { ...operation.detail, messageIsGoal: true } };
    expect(agentOperationPresentationSchema.parse(goal)).toEqual(goal);
    expect(
      agentOperationPresentationSchema.safeParse({
        ...goal,
        detail: { ...goal.detail, messageIsGoal: 'GOAL' }
      }).success
    ).toBe(false);
  });
  it('declares the complete session Aside capability and bounds navigation query shapes', () => {
    expect(sessionAsideCapabilitySchema.safeParse({ apiVersion: 1 }).success).toBe(true);
    expect(sessionAsideCapabilitySchema.safeParse({ apiVersion: 2 }).success).toBe(false);
    expect(
      workspaceSessionNavigationQuerySchema.safeParse({
        sessionIds: ['session'],
        summaryAnchors: ['session'],
        treeAnchor: 'session',
        limit: 100
      }).success
    ).toBe(true);
    expect(
      workspaceSessionNavigationQuerySchema.safeParse({
        sessionIds: [],
        summaryAnchors: [],
        limit: 101
      }).success
    ).toBe(false);
    expect(
      workspaceSessionNavigationQuerySchema.safeParse({
        sessionIds: [],
        summaryAnchors: [],
        limit: 10,
        extra: true
      }).success
    ).toBe(false);
  });
  it('requires an anchor for a bounded, read-only collaboration query', () => {
    const base = { sessionIds: [], summaryAnchors: [], limit: 100 };
    const graph = { ...base, treeAnchor: 'current', collaboration: {} };
    expect(workspaceSessionNavigationQuerySchema.parse(graph)).toEqual(graph);
    expect(
      workspaceSessionNavigationQuerySchema.parse({
        ...graph,
        collaboration: { boardSessionId: 'owner' }
      }).collaboration
    ).toEqual({ boardSessionId: 'owner' });
    expect(
      workspaceSessionNavigationQuerySchema.safeParse({ ...base, collaboration: {} }).success
    ).toBe(false);
    expect(
      workspaceSessionNavigationQuerySchema.safeParse({
        ...graph,
        collaboration: { boardSessionId: '' }
      }).success
    ).toBe(false);
    expect(
      workspaceSessionNavigationQuerySchema.safeParse({ ...graph, collaboration: { write: true } })
        .success
    ).toBe(false);
    const board = {
      sessionId: 'owner',
      title: 'Owner',
      revision: 1,
      entries: [],
      recentChanges: []
    };
    expect(collaborationWhiteboardSchema.parse(board)).toEqual(board);
    const changeDetails = [
      {
        revision: 1,
        operations: [
          { op: 'add', id: 'w1', content: 'decision' },
          { op: 'update', id: 'w1', content: 'revised', contentTruncated: true },
          { op: 'update', id: 'w2', content: null },
          { op: 'del', id: 'w2' },
          { op: 'clear' }
        ],
        omittedOperations: 2
      }
    ];
    expect(collaborationWhiteboardChangeDetailsSchema.parse(changeDetails)).toEqual(changeDetails);
    expect(
      collaborationWhiteboardChangeDetailsSchema.safeParse([
        {
          revision: 1,
          operations: [{ op: 'del', id: 'w2', content: 'deleted body' }]
        }
      ]).success
    ).toBe(false);
    expect(
      collaborationWhiteboardChangeDetailsSchema.safeParse([
        {
          revision: 1,
          operations: [{ op: 'add', id: 'w1', content: null, contentTruncated: true }]
        }
      ]).success
    ).toBe(false);
    // Operation details travel beside the strict legacy board shape, never inside recentChanges.
    expect(
      collaborationWhiteboardSchema.safeParse({
        ...board,
        recentChanges: [
          {
            revision: 1,
            at: 1,
            summary: 'add: 1',
            operations: [{ op: 'add', id: 'w1', content: 'decision' }]
          }
        ]
      }).success
    ).toBe(false);
    expect(
      collaborationWhiteboardSchema.safeParse({
        ...board,
        entries: [{ id: 'e', content: 'a'.repeat(1025) }]
      }).success
    ).toBe(false);
  });
  it.each(['summary', 'visible_thinking', 'unspecified'] as const)(
    'preserves reasoning source %s and authoritative process identity',
    (representation) => {
      const item = {
        id: 'reasoning-one',
        sessionId: 'session',
        turnId: 'turn',
        runId: null,
        parentItemId: null,
        sourceSequence: null,
        revision: 0,
        status: 'COMPLETED',
        startedAt: null,
        completedAt: null,
        kind: 'reasoning',
        processGroup: { id: 'process-one', isStart: true },
        payload: { representation, sections: [{ index: 0, text: 'Public reasoning.' }] }
      };
      expect(conversationItemSchema.parse(item)).toEqual(item);
      expect(conversationItemSchema.safeParse({ ...item, kind: 'reasoning_summary' }).success).toBe(
        false
      );
      expect(conversationItemSchema.safeParse({ ...item, payload: { sections: [] } }).success).toBe(
        false
      );
      expect(
        conversationItemSchema.safeParse({ ...item, processGroup: { id: 'x'.repeat(129) } }).success
      ).toBe(false);
      expect(
        conversationItemSchema.safeParse({ ...item, processGroup: { id: 'p', isStart: false } })
          .success
      ).toBe(false);
    }
  );
  it('preserves optional bounded command titles without changing existing command payloads', () => {
    const item = {
      id: 'command',
      sessionId: 'session',
      turnId: 'turn',
      runId: null,
      parentItemId: null,
      sourceSequence: 1,
      revision: 0,
      kind: 'command_execution',
      status: 'COMPLETED',
      startedAt: 1,
      completedAt: 2,
      payload: {
        command: 'source',
        cwd: null,
        outputPreview: '',
        exitCode: null,
        durationMs: null,
        truncated: false
      }
    };
    expect(conversationItemSchema.parse(item).payload).toEqual(item.payload);
    const inputPresentation = { language: 'javascript', heredocRanges: [[0, 5]] };
    const withInput = (ranges: number[][]) => ({
      ...item,
      payload: {
        ...item.payload,
        inputPresentation: { ...inputPresentation, heredocRanges: ranges, future: true }
      }
    });
    expect(
      conversationItemSchema.parse(withInput(inputPresentation.heredocRanges)).payload
    ).toEqual({ ...item.payload, inputPresentation });
    for (const invalid of [
      [[2, 2]],
      [
        [1, 4],
        [3, 5]
      ],
      [[0, 10001]]
    ])
      expect(conversationItemSchema.safeParse(withInput(invalid)).success).toBe(false);
    const titled = { ...item.payload, title: 'Code execution' };
    expect(conversationItemSchema.parse({ ...item, payload: titled }).payload).toEqual(titled);
    for (const title of ['', 'x'.repeat(129)])
      expect(
        conversationItemSchema.safeParse({ ...item, payload: { ...item.payload, title } }).success
      ).toBe(false);
  });
  it('validates execution details only on command items and preserves empty outputs', () => {
    const base = {
      id: 'item',
      sessionId: 'session',
      turnId: 'turn',
      runId: null,
      parentItemId: null,
      sourceSequence: null,
      revision: 0,
      status: 'COMPLETED',
      startedAt: null,
      completedAt: null
    };
    const execution = { kind: 'EXECUTION', execution: { kind: 'SHELL', output: [] } };
    const command = {
      ...base,
      kind: 'command_execution',
      payload: {
        command: 'echo',
        cwd: null,
        outputPreview: '',
        exitCode: null,
        durationMs: null,
        truncated: false,
        toolPresentation: execution
      }
    };
    expect(conversationItemSchema.parse(command)).toEqual(command);
    expect(
      conversationItemSchema.safeParse({
        ...command,
        payload: { ...command.payload, toolPresentation: { kind: 'READ' } }
      }).success
    ).toBe(false);
    const tool = {
      ...base,
      kind: 'tool_call',
      payload: {
        namespace: 'x',
        toolName: 'read',
        title: 'Read',
        inputSummary: null,
        outputSummary: null,
        progressLabel: null,
        errorCode: null,
        truncated: false,
        toolPresentation: execution
      }
    };
    expect(conversationItemSchema.safeParse(tool).success).toBe(false);
    const invalidOutput = {
      ...execution,
      execution: {
        ...execution.execution,
        output: [
          { channel: 'COMBINED', text: 'a' },
          { channel: 'STDERR', text: 'b' }
        ]
      }
    };
    expect(
      conversationItemSchema.safeParse({
        ...command,
        payload: { ...command.payload, toolPresentation: invalidOutput }
      }).success
    ).toBe(false);
    const permissionStop = {
      action: 'deny',
      reason: 'Not allowed',
      source: {
        sessionId: 'session',
        executionId: 'execution',
        callId: 'child',
        toolName: 'exec',
        parentCallId: 'parent'
      }
    };
    const code = {
      ...command,
      permissionStop,
      payload: {
        ...command.payload,
        toolPresentation: {
          kind: 'EXECUTION',
          execution: { kind: 'CODE', error: { code: 'DENIED', message: 'Not allowed' } }
        }
      }
    };
    expect(conversationItemSchema.parse(code)).toEqual(code);
  });
  it('preserves bounded upstream error codes without interpreting plain error text as codes', () => {
    const failure = safePublicError({
      code: 'service_unavailable_error',
      publicMessage: 'The model service is too busy.',
      publicDetails: 'Provider request ID: provider-request-1'
    });
    expect(failure.code).toBe('service_unavailable_error');
    expect(
      nodeResponseErrorPayloadSchema.parse({ error: failure.code, message: failure.message })
    ).toEqual({ error: 'service_unavailable_error', message: 'The model service is too busy.' });
    expect(
      httpErrorResponseSchema.parse({ error: { ...failure, requestId: 'req-1' } }).error
    ).toMatchObject(failure);
    expect(safePublicError(new Error('unavailable')).code).toBe('INTERNAL_ERROR');
    for (const code of ['not a code', 'a\0b', 'a'.repeat(129), '123']) {
      expect(safePublicError({ code }).code).toBe('INTERNAL_ERROR');
      expect(
        nodeResponseErrorPayloadSchema.safeParse({ error: code, message: 'Invalid.' }).success
      ).toBe(false);
    }
  });
  it('validates bounded local upstream tracking counts', () => {
    expect(
      workspaceGitTrackingSchema.parse({ upstream: 'origin/main', ahead: 2, behind: 3 })
    ).toEqual({ upstream: 'origin/main', ahead: 2, behind: 3 });
    for (const count of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
      expect(
        workspaceGitTrackingSchema.safeParse({ upstream: 'origin/main', ahead: count, behind: 0 })
          .success
      ).toBe(false);
      expect(
        workspaceGitTrackingSchema.safeParse({ upstream: 'origin/main', ahead: 0, behind: count })
          .success
      ).toBe(false);
    }
    expect(
      workspaceGitTrackingSchema.safeParse({ upstream: '', ahead: 0, behind: 0 }).success
    ).toBe(false);
  });
  it('round trips a bounded before-only anchor without requiring it on old inputs', () => {
    const message = {
      id: 'input',
      sessionId: 'source',
      turnId: 'turn',
      runId: 'run',
      parentItemId: null,
      sourceSequence: null,
      revision: 0,
      kind: 'user_message',
      status: 'COMPLETED',
      startedAt: 1,
      completedAt: 2
    };
    const payload = { clientMessageId: 'input', text: 'first', contexts: [], delivery: 'ACCEPTED' };
    expect(conversationItemSchema.parse({ ...message, payload }).payload).toEqual(payload);
    const reply = {
      ...message,
      kind: 'assistant_message',
      payload: { text: 'Done', model: null, format: 'markdown', rewindAfter: 'reply:turn:event' }
    };
    expect(conversationItemSchema.parse(reply).payload).toEqual(reply.payload);
    for (const rewindAfter of ['', 'x'.repeat(257), 1])
      expect(
        conversationItemSchema.safeParse({ ...reply, payload: { ...reply.payload, rewindAfter } })
          .success
      ).toBe(false);
    const anchored = { ...payload, rewindBefore: 'before:native' };
    expect(
      conversationItemSchema.parse({ ...message, payload: { ...anchored, future: true } }).payload
    ).toEqual(anchored);
    for (const rewindBefore of ['', 'x'.repeat(257), 1])
      expect(
        conversationItemSchema.safeParse({ ...message, payload: { ...payload, rewindBefore } })
          .success
      ).toBe(false);
  });
  it('distinguishes live rewind capability from a separate operation', () => {
    expect(sessionRuntimeCapabilitySchema.parse('session.rewind.running')).toBe(
      'session.rewind.running'
    );
    expect(workbenchNodeOperationSchema.safeParse('session.rewind.running').success).toBe(false);
  });
  it('registers session rollback as a fixed operation and runtime capability', () => {
    expect(workbenchNodeOperationSchema.parse('session.rollback')).toBe('session.rollback');
    expect(sessionRuntimeCapabilitySchema.parse('session.rollback')).toBe('session.rollback');
  });
  it('accepts independent transient performance metrics and rejects invalid facts', () => {
    for (const metrics of [
      { lastVisibleResponseAt: null },
      { lastVisibleResponseAt: 123 },
      { latencyMs: 0 },
      { tokensPerSecond: 0 },
      { usage: { inputTokens: '24000', outputTokens: '1280', cacheReadTokens: '19200' } },
      { usage: { outputTokens: '0' } },
      { latencyMs: 420, tokensPerSecond: 42 }
    ])
      expect(runPerformanceSchema.safeParse({ runId: 'run', ...metrics }).success).toBe(true);
    for (const metrics of [
      {},
      { lastVisibleResponseAt: -1 },
      { lastVisibleResponseAt: 1.5 },
      { latencyMs: -1 },
      { latencyMs: 1.5 },
      { ttftMs: 0 },
      { ttftMs: -1 },
      { ttftMs: 1.5 },
      { tokensPerSecond: -1 },
      { tokensPerSecond: Infinity },
      { tokensPerSecond: NaN },
      { usage: {} },
      { usage: { inputTokens: '-1' } },
      { usage: { inputTokens: '1.5' } },
      { usage: { outputTokens: 12 } }
    ])
      expect(runPerformanceSchema.safeParse({ runId: 'run', ...metrics }).success).toBe(false);
    expect(runPerformanceSchema.parse({ runId: 'run', latencyMs: 1, outputTokens: 8 })).toEqual({
      runId: 'run',
      latencyMs: 1
    });
  });
  it('accepts the destructive command interaction for Node-declared session mutations', () => {
    expect(
      runnerCommandDescriptorSchema.parse({
        id: 'clear',
        runner: 'mar-agent',
        label: '/clear',
        description: 'Clear the session.',
        inputHint: '/clear',
        source: 'MAR_RUNTIME',
        interaction: 'DESTRUCTIVE_ACTION',
        available: true,
        reasonCode: null
      })
    ).toMatchObject({ interaction: 'DESTRUCTIVE_ACTION' });
  });
  it('requires Runner deletion counts to reconcile a Workspace session cleanup result', () => {
    expect(
      workspaceSessionCleanupResultSchema.parse({
        deleted: 2,
        skipped: 3,
        failed: 0,
        deletedByRunner: { codex: 1, 'claude-code': 1 }
      })
    ).toMatchObject({ deleted: 2, deletedByRunner: { codex: 1, 'claude-code': 1 } });
    expect(
      workspaceSessionCleanupResultSchema.safeParse({
        deleted: 2,
        skipped: 3,
        failed: 0,
        deletedByRunner: { codex: 1 }
      }).success
    ).toBe(false);
  });
  it('accepts accurate partial cleanup counts without treating unfinished candidates as failures', () => {
    const partial = {
      deleted: 2,
      skipped: 3,
      failed: 0,
      deletedByRunner: { codex: 2 },
      timedOut: true,
      remaining: 4
    };
    expect(workspaceSessionCleanupResultSchema.parse(partial)).toEqual(partial);
    const { remaining: _remaining, ...unknownTotal } = partial;
    expect(workspaceSessionCleanupResultSchema.parse(unknownTotal)).toEqual(unknownTotal);
    const { timedOut: _timedOut, ...invalid } = partial;
    expect(workspaceSessionCleanupResultSchema.safeParse(invalid).success).toBe(false);
    expect(workspaceSessionCleanupResultSchema.safeParse({ ...partial, deleted: 3 }).success).toBe(
      false
    );
  });
  it('requires a bounded Node failure summary and preserves diagnostics and correlation', () => {
    expect(nodeResponseErrorPayloadSchema.safeParse({ error: 'FILE_NOT_FOUND' }).success).toBe(
      false
    );
    expect(
      nodeResponseErrorPayloadSchema.parse({
        error: 'INTERNAL_ERROR',
        message: 'An internal error occurred.',
        details: 'Git exited with status 128.',
        parameters: { operation: 'workspace.changes', attempt: 1 }
      })
    ).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'An internal error occurred.',
      details: 'Git exited with status 128.',
      parameters: { operation: 'workspace.changes', attempt: 1 }
    });
    expect(
      httpErrorResponseSchema.parse({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An internal error occurred.',
          details: 'Git exited with status 128.',
          requestId: 'server-request-1',
          upstreamRequestId: 'node-request-1'
        }
      })
    ).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An internal error occurred.',
        details: 'Git exited with status 128.',
        requestId: 'server-request-1',
        upstreamRequestId: 'node-request-1'
      }
    });
  });
  it('distinguishes continuous Runs, Turns, and pending QueueItems', () => {
    expect(runnerNameSchema.parse('mar-agent')).toBe('mar-agent');
    expect(agentRunStatusSchema.parse('RUNNING')).toBe('RUNNING');
    expect(agentRunStatusSchema.safeParse('STARTING').success).toBe(false);
    expect(agentRunStatusSchema.safeParse('QUEUED').success).toBe(false);
    expect(
      workspaceQueueSchema.safeParse({
        version: 1,
        paused: false,
        items: [
          {
            queueItemId: 'queue-1',
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            runner: 'codex',
            clientMessageId: 'message-1',
            sessionTitle: 'Session',
            content: 'Next turn',
            createdAt: 1
          }
        ]
      }).success
    ).toBe(true);
    expect(
      workspaceQueueSchema.safeParse({
        version: 1,
        paused: false,
        items: [
          {
            run: { id: 'run-1', status: 'QUEUED' },
            sessionId: 'session-1',
            sessionTitle: 'Session',
            content: 'Legacy queue item'
          }
        ]
      }).success
    ).toBe(false);
  });
  it('rejects keys in MAR Agent model summaries and strictly validates independent runtime capabilities', () => {
    const summary = {
      id: 'coding',
      name: 'Coding',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://example.test',
      modelId: 'coding',
      contextWindowTokens: 200000,
      maxOutputTokens: 16384,
      inputCapabilities: ['TEXT', 'IMAGE'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      defaultReasoningEffort: 'medium',
      hostedWebSearch: true,
      enabled: true,
      sortOrder: 0,
      access: 'PUBLIC'
    };
    expect(marAgentModelSummarySchema.safeParse(summary).success).toBe(true);
    expect(
      marAgentModelSummarySchema.safeParse({ ...summary, reasoningEfforts: ['extreme'] }).success
    ).toBe(false);
    expect(
      marAgentModelSummarySchema.safeParse({ ...summary, reasoningEfforts: ['low', 'low'] }).success
    ).toBe(false);
    expect(
      marAgentModelSummarySchema.safeParse({
        ...summary,
        reasoningEfforts: ['low', 'high'],
        defaultReasoningEffort: 'medium'
      }).success
    ).toBe(false);
    expect(
      marAgentModelSummarySchema.safeParse({
        ...summary,
        reasoningEfforts: [],
        defaultReasoningEffort: 'medium'
      }).success
    ).toBe(true);
    expect(
      marAgentModelSummarySchema.safeParse({ ...summary, protocol: 'ANTHROPIC_MESSAGES' }).success
    ).toBe(false);
    expect(marAgentModelSummarySchema.safeParse({ ...summary, access: 'PRIVATE' }).success).toBe(
      false
    );
    expect(marAgentModelSummarySchema.safeParse({ ...summary, apiKey: 'secret' }).success).toBe(
      false
    );
    const { sortOrder, access, ...runtime } = summary;
    expect(sortOrder).toBe(0);
    expect(access).toBe('PUBLIC');
    expect(marAgentNodeModelSummarySchema.safeParse({ ...runtime, sortOrder }).success).toBe(true);
    expect(marAgentNodeModelSummarySchema.safeParse(summary).success).toBe(false);
    expect(
      marAgentNodeModelSummarySchema.parse({
        ...runtime,
        sortOrder,
        futureDisplayHint: { label: 'preview' }
      })
    ).not.toHaveProperty('futureDisplayHint');
    for (const field of ['access', 'apiKey', 'credential', 'imageGeneration']) {
      expect(
        marAgentNodeModelSummarySchema.safeParse({
          ...runtime,
          sortOrder,
          [field]: 'unexpected'
        }).success
      ).toBe(false);
    }
    expect(
      marAgentNodeModelSummarySchema.safeParse({
        ...runtime,
        sortOrder,
        serviceTier: 'invalid'
      }).success
    ).toBe(false);
    expect(
      marAgentRuntimeModelConfigurationSchema.safeParse({
        ...runtime,
        credential: { type: 'INLINE_API_KEY', value: 'secret' }
      }).success
    ).toBe(true);
    expect(
      marAgentRuntimeModelConfigurationSchema.safeParse({
        ...runtime,
        credential: { type: 'INLINE_API_KEY', value: 'secret' },
        inputCapabilities: ['IMAGE']
      }).success
    ).toBe(false);
  });
  it('strictly rejects removed extension fields in Codex credential summaries', () => {
    const summary = {
      id: 'credential-1',
      name: 'Team Codex',
      type: 'CODEX_OAUTH',
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
      status: 'ACTIVE',
      accessTokenExpiresAt: 1,
      lastRefreshAt: 1,
      lastCheckedAt: 1,
      accountId: 'account-secret',
      proxy: { configured: false },
      revision: 1
    };

    expect(codexCredentialSummarySchema.safeParse(summary).success).toBe(true);
    expect(
      codexCredentialSummarySchema.safeParse({
        ...summary,
        fedramp: false
      }).success
    ).toBe(false);
    expect(
      codexCredentialSummarySchema.safeParse({
        ...summary,
        custom: {}
      }).success
    ).toBe(false);
    expect(
      codexCredentialSummarySchema.safeParse({
        ...summary,
        importedModelCount: 0
      }).success
    ).toBe(false);
  });
  it('requires explicit Git repository origins and allows flat worktree groups with safe operation targets', () => {
    const grouped = workspaceChangesSummarySchema.parse({
      branch: 'develop',
      changes: [],
      repositories: [
        {
          repositoryPath: '',
          repositoryName: 'my-agent-roam',
          source: 'ROOT',
          physicalPath: '/workspace/my-agent-roam',
          current: true,
          branch: 'develop',
          tracking: { upstream: 'origin/develop', ahead: 2, behind: 3 },
          head: 'a'.repeat(40),
          status: 'DIRTY',
          locked: false,
          prunable: false,
          changes: []
        },
        {
          repositoryPath: '',
          repositoryName: 'review',
          source: 'WORKTREE',
          worktreePath: '/private/review',
          physicalPath: '/private/review',
          current: false,
          branch: 'agent/review',
          head: 'b'.repeat(40),
          status: 'CLEAN',
          locked: true,
          prunable: false,
          changes: []
        }
      ],
      worktrees: [
        {
          directoryName: 'my-agent-roam',
          branch: 'develop',
          head: 'a'.repeat(40),
          current: true,
          status: 'DIRTY',
          locked: false,
          prunable: false
        },
        {
          directoryName: 'review',
          branch: null,
          head: 'b'.repeat(64),
          current: false,
          status: 'UNAVAILABLE',
          locked: true,
          prunable: true
        }
      ],
      worktreesTruncated: false
    });
    expect(grouped.repositories[0]?.tracking).toEqual({
      upstream: 'origin/develop',
      ahead: 2,
      behind: 3
    });
    expect(grouped.repositories[1]?.tracking).toBeUndefined();
    expect(
      workspaceChangesSummarySchema.safeParse({
        branch: 'develop',
        changes: [],
        repositories: [
          {
            repositoryPath: '',
            repositoryName: 'review',
            source: 'WORKTREE',
            physicalPath: '/private/review',
            current: false,
            branch: 'agent/review',
            head: 'a'.repeat(40),
            status: 'CLEAN',
            locked: false,
            prunable: false,
            changes: []
          }
        ]
      }).success
    ).toBe(false);
    expect(
      workspaceChangesSummarySchema.safeParse({
        branch: 'develop',
        changes: [],
        repositories: [],
        worktrees: [
          {
            directoryName: 'review',
            path: '/private/review',
            branch: 'agent/review',
            head: 'a'.repeat(40),
            current: false,
            status: 'CLEAN',
            locked: false,
            prunable: false
          }
        ],
        worktreesTruncated: false
      }).success
    ).toBe(false);
    expect(
      workspaceChangesSummarySchema.safeParse({
        branch: 'develop',
        changes: [],
        repositories: [
          {
            repositoryPath: '',
            repositoryName: 'root',
            physicalPath: '/workspace/root',
            current: true,
            status: 'CLEAN',
            locked: false,
            prunable: false,
            branch: 'develop',
            changes: []
          }
        ]
      }).success
    ).toBe(false);
  });
  it('keeps untracked directories separate from Git file change targets', () => {
    const root = {
      repositoryPath: '',
      repositoryName: 'project',
      source: 'ROOT',
      physicalPath: '/workspace/project',
      current: true,
      branch: 'develop',
      head: 'a'.repeat(40),
      status: 'DIRTY',
      locked: false,
      prunable: false,
      changes: []
    };
    const summary = { changes: [], branch: 'develop' };
    const parsed = workspaceChangesSummarySchema.parse({
      ...summary,
      repositories: [{ ...root, untrackedDirectories: ['modules/leftover'] }]
    });
    expect(parsed.changes).toEqual([]);
    expect(parsed.repositories[0]?.changes).toEqual([]);
    expect(parsed.repositories[0]?.untrackedDirectories).toEqual(['modules/leftover']);
    for (const invalid of [['/absolute'], ['leftover/'], ['../external'], [17]]) {
      expect(
        workspaceChangesSummarySchema.safeParse({
          ...summary,
          repositories: [{ ...root, untrackedDirectories: invalid }]
        }).success
      ).toBe(false);
    }
  });
  it('defines asynchronous Watch acceptance acknowledgements and page-targeted snapshots', () => {
    expect(workbenchNodeOperationSchema.parse('session.unwatch')).toBe('session.unwatch');
    expect(
      watchAcceptedSchema.safeParse({
        accepted: true,
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        expiresAt: Date.now() + 1
      }).success
    ).toBe(true);
    expect(
      watchEventSchema.safeParse({
        type: 'watch.workspace.snapshot',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        topic: 'sessions',
        revision: 1,
        snapshotSequence: 1,
        expiresAt: Date.now() + 1,
        payload: { sessions: [] }
      }).success
    ).toBe(true);
    expect(
      watchEventSchema.safeParse({
        type: 'watch.workspace.snapshot',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        topic: 'sessions',
        revision: 1,
        snapshotSequence: 1,
        expiresAt: Date.now() + 1,
        payload: { sessions: [] },
        unexpected: true
      }).success
    ).toBe(false);
  });
  it('accepts explicit Session history reset snapshots without accepting arbitrary reset flags', () => {
    const frame = {
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'connection-1',
      watchId: 'watch-id-1',
      nodeGeneration: 'generation-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      revision: 1,
      snapshotSequence: 1,
      expiresAt: Date.now() + 1,
      payload: { turns: [] }
    };
    expect(watchEventSchema.parse({ ...frame, historyReset: true })).toMatchObject({
      historyReset: true
    });
    expect(watchEventSchema.safeParse({ ...frame, historyReset: false }).success).toBe(false);
    expect(watchEventSchema.safeParse(frame).success).toBe(true);
  });
  it('preserves minute precision and offset spellings in memory recall requests', () => {
    for (const from of [
      '2024-02-29T01:20Z',
      '2024-02-29T01:20:00+0800',
      '2024-02-29T01:20:00.125-05:00'
    ]) {
      const query = { keywords: ['test'], from };
      expect(memoryRecallSchema.parse(query)).toStrictEqual(query);
    }
    for (const from of ['2023-02-29T01:20Z', '2024-02-29T24:20Z', '2024-02-29T01:20'])
      expect(memoryRecallSchema.safeParse({ keywords: ['test'], from }).success).toBe(false);
  });
  it('strips envelope extensions but preserves opaque payloads, omission and null', () => {
    const base = { version: 1, id: 'event', type: 'run.event' };
    expect(nodeEnvelopeSchema.parse({ ...base, future: true })).toStrictEqual(base);
    for (const payload of [undefined, null, { future: { items: [null, { key: false }] } }]) {
      const message = { ...base, payload };
      expect(nodeEnvelopeSchema.parse({ ...message, future: true })).toStrictEqual(message);
    }
    expect(nodeEnvelopeSchema.safeParse({ ...base, replyTo: null }).success).toBe(false);
    expect(nodeEnvelopeSchema.safeParse({ ...base, id: 'x'.repeat(129) }).success).toBe(false);
    expect(nodeEnvelopeSchema.safeParse({ ...base, id: 'x'.repeat(128) }).success).toBe(true);
    expect(nodeEnvelopeSchema.safeParse({ ...base, version: 2 ** 53 }).success).toBe(false);
  });
});
