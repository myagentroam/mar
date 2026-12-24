import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { connectBuiltinMcp } from '../support/builtin-mcp.js';
import { expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../../mar-agent/src/host.js';
import {
  SecretValue,
  createAgent,
  type AgentModelConfiguration
} from '../../../mar-agent/src/index.js';
import { NodeDatabase } from '../../src/database.js';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import type { ResolvedMcpServer } from '../../src/mcp/model.js';
import { MarAgentMcpClientPool } from '@myagentroam/agent/host/mcp';
import { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import { ScheduledSessionStore } from '../support/legacy-scheduled-session-store.js';
import { ScheduleMcpBridge } from '../../src/service/schedule-mcp-bridge.js';
import { NODE_MCP } from '../../src/mcp/naming.js';
import { SessionScheduleService } from '../support/legacy-session-schedule-service.js';
import { dailyTriggers } from './scheduled-task-fixtures.js';

function createScheduleResponseProxy() {
  const requests: { token: string | null }[] = [];
  const responses: string[] = [];
  let dropNextTool: string | undefined;
  const proxyFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === 'POST' && typeof init.body === 'string') {
      const request = JSON.parse(init.body) as { method: string; params?: { name?: string } };
      if (request.method === 'tools/call') {
        requests.push({ token: new Headers(init.headers).get('Authorization') });
        responses.push(await response.clone().text());
        if (request.params?.name === dropNextTool) {
          dropNextTool = undefined;
          await response.body?.cancel();
          throw new Error('fixture lost response');
        }
      }
    }
    return response;
  };
  return {
    requests,
    responses,
    fetch: proxyFetch,
    dropNextResponse(tool: string) {
      dropNextTool = tool;
    }
  };
}

function scheduleToolText(result: unknown): string {
  const content =
    typeof result === 'object' && result !== null && 'content' in result
      ? result.content
      : undefined;
  const block = Array.isArray(content) ? content[0] : undefined;
  if (
    block === undefined ||
    typeof block !== 'object' ||
    block === null ||
    !('text' in block) ||
    typeof block.text !== 'string'
  )
    throw new Error('SCHEDULE_MCP_TEXT_RESULT_EXPECTED');
  return block.text;
}

function makeBridge(database: NodeDatabase, runtime: NodeRuntimeState, changed = vi.fn()) {
  const service = new SessionScheduleService({
    database: () => database,
    runtime,
    projection: { rename: async () => undefined } as never,
    emitSession: vi.fn(),
    changed
  });
  return new ScheduleMcpBridge(
    async (capability) =>
      runtime.resolveMcpExecution({ ...capability, userId: capability.actorUserId })?.sessionId,
    (scope, action, payload) => service.invokeMcp(scope, NODE_MCP.schedule.tools[action], payload)
  );
}

it('reads committed writes after lost HTTP replies without replay or capability renewal', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-schedule-lost-renewal-'));
  const database = new NodeDatabase(':memory:', 'schedule-mcp-lost-renewal');
  const workspace = database.saveWorkspace({ path: home, kind: 'DIRECTORY', gitSummary: null });
  const runtime = new NodeRuntimeState(
    () => 'node-test',
    (id) => database.getWorkspace(id)
  );
  const session = runtime.createAgentSession({
    workspaceId: workspace.id,
    runner: 'mar-agent',
    externalSessionId: 'native-session',
    cwd: home
  });
  database.saveNativeSessionMetadata({
    runner: 'mar-agent',
    externalSessionId: session.id,
    workspaceId: workspace.id
  });
  const store = new ScheduledSessionStore(database.raw);
  const changed = vi.fn();
  const bridge = makeBridge(database, runtime, changed);
  const clients: Client[] = [];
  const proxy = createScheduleResponseProxy();
  const connectClient = async (descriptor: ResolvedMcpServer) => {
    const client = await connectBuiltinMcp(
      descriptor.url!,
      descriptor.headers!['Authorization']!,
      proxy.fetch
    );
    clients.push(client);
    return client;
  };

  try {
    const createRun = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'lost-create-response',
      content: 'Create schedule',
      initiatedByUserId: 7
    }).run;
    const createExecution = runtime.createExecution(createRun.id);
    const createServer = await bridge.prepare({
      executionId: createExecution.id,
      sessionId: session.id,
      workspaceId: workspace.id,
      actorUserId: 7
    });
    const createToken = createServer.headers!['Authorization']!;
    const createClient = await connectClient(createServer);

    proxy.dropNextResponse('create_automation');
    await expect(
      createClient.callTool({
        name: 'create_automation',
        arguments: {
          name: 'Daily check',
          objective: 'Created despite lost reply',
          triggers: dailyTriggers('09:00')
        }
      })
    ).rejects.toThrow('fixture lost response');
    expect(changed).toHaveBeenCalledTimes(1);
    const recovered = await createClient.callTool({ name: 'list_automations', arguments: {} });
    const listed = JSON.parse(scheduleToolText(recovered)) as {
      items: { taskId: string; revision: number }[];
    };
    expect(listed.items).toEqual([expect.objectContaining({ name: 'Daily check', revision: 1 })]);
    const { taskId } = listed.items[0]!;
    expect(proxy.responses.some((response) => response.includes(createToken))).toBe(false);
    expect(proxy.requests.every((request) => request.token === createToken)).toBe(true);

    proxy.dropNextResponse('update_automation');
    const patch = {
      taskId,
      expectedRevision: 1,
      patch: { objective: 'Updated despite lost reply' }
    };
    await expect(
      createClient.callTool({
        name: 'update_automation',
        arguments: patch
      })
    ).rejects.toThrow('fixture lost response');

    const readback = await createClient.callTool({
      name: 'get_automation',
      arguments: { taskId }
    });
    expect(JSON.parse(scheduleToolText(readback))).toMatchObject({
      taskId,
      objective: 'Updated despite lost reply',
      revision: 2
    });
    expect(JSON.stringify(readback)).not.toContain(createToken);
    const stale = await createClient.callTool({ name: 'update_automation', arguments: patch });
    expect(stale.isError).toBe(true);
    expect(scheduleToolText(stale)).toContain('SCHEDULE_REVISION_CONFLICT');
    expect(changed).toHaveBeenCalledTimes(2);
    expect(store.getById(taskId)).toMatchObject({ revision: 2 });

    store.remove(taskId, 2);
    const replacement = store.create({
      sessionId: session.id,
      workspaceId: workspace.id,
      runner: 'mar-agent',
      ownerUserId: 7,
      name: 'Daily check',
      objective: 'Replacement with new ID',
      triggers: dailyTriggers('09:00'),
      timezone: 'UTC'
    });
    expect(replacement.id).not.toBe(taskId);
    for (const [name, args] of [
      ['get_automation', { taskId }],
      ['update_automation', patch]
    ] as const) {
      const deleted = await createClient.callTool({ name, arguments: args });
      expect(deleted.isError).toBe(true);
      expect(scheduleToolText(deleted)).toContain('SCHEDULE_NOT_FOUND');
    }
    expect(store.getById(replacement.id)).toMatchObject({
      revision: 1,
      objective: 'Replacement with new ID'
    });
    runtime.revokeExecutionMcps(createExecution.id);
    const released = await createClient.callTool({ name: 'list_automations', arguments: {} });
    expect(released.isError).toBe(true);
    expect(scheduleToolText(released)).toContain('SCHEDULE_CAPABILITY_STALE');
  } finally {
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    await bridge.close();
    database.close();
    await rm(home, { recursive: true, force: true });
  }
});

it.each(
  [{ protocol: 'OPENAI_RESPONSES' as const }, { protocol: 'ANTHROPIC_MESSAGES' as const }].flatMap(
    (configuration) => [false, true].map((codeMode) => ({ ...configuration, codeMode }))
  )
)(
  'creates a scheduled task after queue handoff with deferred tool discovery and revoked old capability: $protocol codeMode=$codeMode',
  async (configuration) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-schedule-handoff-'));
    const database = new NodeDatabase(':memory:', 'schedule-handoff');
    const workspace = database.saveWorkspace({ path: home, kind: 'DIRECTORY', gitSummary: null });
    const store = new ScheduledSessionStore(database.raw);
    const runtime = new NodeRuntimeState(
      () => 'node-test',
      (id) => database.getWorkspace(id)
    );
    const session = runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'mar-agent',
      externalSessionId: 'native-session',
      cwd: home
    });
    database.saveNativeSessionMetadata({
      runner: 'mar-agent',
      externalSessionId: session.id,
      workspaceId: workspace.id
    });
    const server = makeBridge(database, runtime);
    const starts: Record<string, unknown>[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: (_operation, payload) => starts.push(payload),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      scheduleMcp: async (input) => {
        const run = runtime.getRun(input.runId);
        if (run?.initiatedByUserId === undefined) return undefined;
        return server.prepare({
          executionId: input.runId,
          sessionId: input.sessionId,
          workspaceId: input.workspaceId,
          actorUserId: run.initiatedByUserId
        });
      }
    });
    const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
    let latestInput = '';
    const requests: Array<{
      tools: unknown;
      payload: string;
    }> = [];
    const model: AgentModelConfiguration = {
      ...configuration,
      id: 'fake',
      name: 'Fake',
      modelId: 'fake',
      baseUrl: 'https://example.test',
      apiKey: new SecretValue('fixture'),
      contextWindowTokens: 100000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      hostedWebSearch: false,
      enabled: true,
      titleGeneration: false
    };
    // Exercise public SDK adapters without depending on package-internal test seams.
    const realFetch = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (new URL(url instanceof Request ? url.url : url).hostname === '127.0.0.1')
        return realFetch(url, init);
      const round = requests.length;
      const body = JSON.parse(String(init?.body));
      latestInput = JSON.stringify(body.input ?? body.messages);
      const liteTools = body.input?.find(
        (item: { type?: string }) => item.type === 'additional_tools'
      );
      requests.push({
        tools: body.tools ?? liteTools?.tools,
        payload: String(init?.body)
      });
      const search = round === 2;
      const toolCall = round === 0 || search || round === 3;
      const query = round === 0;
      const action = `mcp__mar_automation__${query ? 'list_automations' : 'create_automation'}`;
      const toolInput = query
        ? {}
        : { name: 'Build check', objective: 'Check the build', triggers: dailyTriggers('09:00') };
      const programmatic = configuration.codeMode;
      const searchInput = { query: 'Create a daily scheduled task in this conversation' };
      const name = programmatic ? 'run_code' : search ? 'tool_search' : action;
      const arguments_ = programmatic
        ? {
            code: search
              ? `await tools.tool_search(${JSON.stringify(searchInput)});`
              : `const result = await tools.${action}(${JSON.stringify(toolInput)});
              observe.result(result);
              state.receipt = result.data;
              observe.text(${query ? "'listed:' + state.receipt.items.length" : "'created:' + state.receipt.taskId"});`
          }
        : search
          ? searchInput
          : toolInput;
      let events: unknown[];
      if (configuration.protocol === 'ANTHROPIC_MESSAGES') {
        events = [
          {
            type: 'message_start',
            message: { id: `message-${round}`, usage: { input_tokens: 1 } }
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: toolCall
              ? { type: 'tool_use', id: `call-${round}`, name, input: {} }
              : { type: 'text', text: '' }
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: toolCall
              ? { type: 'input_json_delta', partial_json: JSON.stringify(arguments_) }
              : { type: 'text_delta', text: 'done' }
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: toolCall ? 'tool_use' : 'end_turn' },
            usage: { output_tokens: 1 }
          },
          { type: 'message_stop' }
        ];
      } else {
        const item = toolCall
          ? {
              id: `item-${round}`,
              call_id: `call-${round}`,
              name,
              ...(programmatic
                ? { type: 'custom_tool_call', input: 'code' in arguments_ ? arguments_.code : '' }
                : search
                  ? {
                      type: 'tool_search_call',
                      execution: 'client',
                      status: 'completed',
                      arguments: searchInput
                    }
                  : { type: 'function_call', arguments: JSON.stringify(arguments_) })
            }
          : {
              id: `item-${round}`,
              type: 'message',
              role: 'assistant',
              phase: 'final_answer',
              content: [{ type: 'output_text', text: 'done' }]
            };
        events = [
          { type: 'response.created', response: { id: `response-${round}` } },
          ...(!toolCall
            ? [{ type: 'response.output_text.done', item_id: `item-${round}`, text: 'done' }]
            : []),
          { type: 'response.output_item.done', item },
          {
            type: 'response.completed',
            response: {
              id: `response-${round}`,
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1 }
            }
          }
        ];
      }
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    });
    let agent: Awaited<ReturnType<typeof createAgent>> | undefined;
    const pools: MarAgentMcpClientPool[] = [];
    const prepare = (id: string) =>
      coordinator.prepare(id, {
        runId: id,
        sessionId: session.id,
        workspaceId: workspace.id,
        executionContext: { runner: 'mar-agent' },
        input: 'schedule',
        attachments: [],
        attachmentPaths: [],
        cwd: home,
        externalSessionId: session.id,
        modelId: null,
        effort: null,
        access: null,
        collaborationMode: 'default',
        secretEnvironment: {}
      });
    const bind = async (start: Record<string, unknown>) => {
      const servers = new MarAgentRunner().mcpConfiguration(
        start.mcpInstallations,
        start.secretEnvironment as Record<string, string>,
        start.executionMcpServers as readonly ResolvedMcpServer[]
      ) as readonly ResolvedMcpServer[];
      const pool = await MarAgentMcpClientPool.connect(servers, home);
      pools.push(pool);
      return host.bindExecutionMcp({
        tools: pool.definitions(),
        catalog: () => pool.catalog(),
        call: (call, signal, context) =>
          pool.call(call.name, call.arguments, signal, context?.expectedTool)
      });
    };
    try {
      agent = await createAgent({ mode: 'normal', host, models: [model] });
      const sdkSession = await agent.createSession({ workspace: home, title: 'Queued schedule' });
      const first = coordinator.accept({
        runId: 'first-run',
        sessionId: session.id,
        clientMessageId: 'first',
        content: 'read',
        initiatedByUserId: 7
      });
      prepare(first.run.id);
      await coordinator.dispatch(session.id);
      const firstExecution = runtime.currentExecutionId(first.run.id)!;
      expect(starts[0]).toMatchObject({
        mcpInstallations: [],
        executionMcpServers: [
          {
            name: 'mar_automation',
            origin: 'BUILTIN',
            lifecycle: 'EXECUTION',
            transport: 'HTTP',
            allowedToolCallers: {
              list_automations: ['direct', 'programmatic'],
              list_automation_runs: ['direct', 'programmatic'],
              get_automation: ['direct', 'programmatic'],
              create_automation: ['direct', 'programmatic'],
              update_automation: ['direct', 'programmatic']
            }
          }
        ]
      });
      const firstBinding = await bind(starts[0]!);
      expect((await sdkSession.run({ prompt: 'Read the scheduled task.' }).result()).status).toBe(
        'completed'
      );
      if (configuration.codeMode) expect(latestInput).toContain('listed:0');
      const queued = coordinator.accept({
        runId: 'queued-input',
        sessionId: session.id,
        clientMessageId: 'queued',
        content: 'create',
        initiatedByUserId: 7
      });
      prepare(queued.queueItem!.id);
      runtime.appendRunEvent({
        runId: firstExecution,
        sequence: 1,
        eventType: 'run.completed',
        payload: {},
        status: 'SUCCEEDED'
      });
      runtime.revokeExecutionMcps(firstExecution);
      coordinator.remove(firstExecution);
      host.unbindExecutionMcp(firstBinding);
      await expect(pools[0]!.call('mcp__mar_automation__list_automations', {})).rejects.toThrow(
        'SCHEDULE_CAPABILITY_STALE'
      );
      await coordinator.dispatch(session.id);
      const secondExecution = runtime.currentExecutionId(first.run.id)!;
      await bind(starts[1]!);
      expect(
        (await sdkSession.run({ prompt: 'Create a daily scheduled task.' }).result()).status
      ).toBe('completed');
      const tasks = store.list(workspace.id, undefined, 10, session.id).tasks;
      expect(tasks).toHaveLength(1);
      const task = tasks[0]!;
      expect(task).toMatchObject({
        objective: 'Check the build',
        triggers: dailyTriggers('09:00'),
        ownerUserId: 7
      });
      const taskId = task.id;
      expect(requests).toHaveLength(5);
      if (configuration.codeMode) expect(latestInput).toContain(`created:${taskId}`);
      expect(requests[0]!.tools).toEqual(requests[2]!.tools);
      const receipt = await pools[1]!.call('mcp__mar_automation__get_automation', { taskId });
      expect(receipt.content).toContain('Check the build');
      expect(receipt.data).toEqual(JSON.parse(receipt.content));
      for (const [index, objective] of ['Updated once', 'Updated twice'].entries()) {
        const result = await pools[1]!.call('mcp__mar_automation__update_automation', {
          taskId,
          expectedRevision: index + 1,
          patch: { objective }
        });
        expect(JSON.parse(result.content)).toEqual({
          taskId,
          revision: index + 2,
          nextRunAt: task.nextRunAt
        });
        expect(store.getById(taskId)).toMatchObject({ objective, revision: index + 2 });
      }

      // Client order does not waive the revision precondition on parallel writes.
      const parallel = await Promise.allSettled([
        pools[1]!.call('mcp__mar_automation__update_automation', {
          taskId,
          expectedRevision: 3,
          patch: { objective: 'Parallel objective' }
        }),
        pools[1]!.call('mcp__mar_automation__update_automation', {
          taskId,
          expectedRevision: 3,
          patch: { triggers: dailyTriggers('10:30') }
        })
      ]);
      expect(parallel[0]).toMatchObject({ status: 'fulfilled' });
      expect(parallel[1]).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({
          message: expect.stringContaining('SCHEDULE_REVISION_CONFLICT')
        })
      });
      expect(store.getById(taskId)).toMatchObject({
        objective: 'Parallel objective',
        triggers: dailyTriggers('09:00'),
        revision: 4
      });

      for (const request of [requests[0]!, requests[2]!]) {
        expect(request.payload).toContain('scheduled tasks');
        expect(request.payload).toContain('run history');
        for (const tool of Object.values(NODE_MCP.schedule.tools)) {
          const name = `mcp__mar_automation__${tool}`;
          expect(request.payload).toContain(name);
          expect(JSON.stringify(request.tools)).not.toContain(name);
        }
        expect(request.payload).not.toContain('Hourly takes minutes');
      }
      expect(requests[3]!.payload).toContain('Daily at 10:00 and 20:00');
      expect(requests[3]!.payload).toContain('Hourly takes minutes');
      for (const action of ['create', 'update']) {
        const name = `mcp__mar_automation__${action}_automation`;
        const scheduledTool = pools[0]!.definitions().find((tool) => tool.name === name);
        expect(scheduledTool?.description).toContain('The objective is what to do at each trigger');
        expect(scheduledTool?.description).toContain('system cron');
        if (action === 'create') {
          expect(scheduledTool?.description).toContain('Daily at 10:00 and 20:00');
          expect(scheduledTool?.description).toContain('{"kind":"hourly","minutes":[15,45]}');
          expect(scheduledTool?.description).toContain('Once on a chosen date');
        } else {
          expect(scheduledTool?.description).toContain('triggers replaces the full schedule');
        }
        const metadata = JSON.stringify(scheduledTool);
        expect(metadata).toContain('Instructions to execute at each trigger');
        expect(metadata).toContain('Hourly takes minutes 0–59 instead of time');
        expect(metadata).toContain('Once requires a concrete date');
        expect(metadata).not.toContain('"groups"');
        expect(metadata).not.toContain('verbatim as a user message');
        expect(metadata).not.toContain('starts without');
      }
      runtime.revokeExecutionMcps(secondExecution);
      await expect(
        pools[1]!.call('mcp__mar_automation__get_automation', { taskId })
      ).rejects.toThrow('SCHEDULE_CAPABILITY_STALE');
    } finally {
      coordinator.clear();
      await agent?.dispose();
      fetch.mockRestore();
      await Promise.all(pools.map((pool) => pool.close()));
      await server.close();
      database.close();
      await rm(home, { recursive: true, force: true });
    }
  }
);
