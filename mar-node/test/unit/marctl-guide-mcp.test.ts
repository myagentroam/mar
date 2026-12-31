import { expect, it, vi } from 'vitest';
import { connectBuiltinMcp } from '../support/builtin-mcp.js';
import {
  marctlDescription,
  marctlInstructions,
  marctlManagementDescription,
  marctlManagementInstructions
} from '../../src/marctl-guidance.js';
import { MarctlGuideMcp } from '../../src/mcp/marctl-guide.js';
import { NODE_MCP } from '../../src/mcp/naming.js';
import { CodexRunner } from '../../src/runner/codex-runner.js';
import { ClaudeCodeRunner } from '../../src/runner/claude-code-runner.js';
import { OpenCodeRunner } from '../../src/runner/opencode-runner.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { marctlHostSkill } from '../../src/runner/mar-agent/marctl-skill.js';
import { orchestrationExtension } from '../../src/orchestration/orchestration-extension.js';

const environment = {
  MAR_CTL_CONTEXT_REQUIRED: '1',
  MAR_CTL_SERVER_URL: 'https://fixture.invalid',
  MAR_CTL_USER_TOKEN: 'private-fixture-token',
  MAR_CTL_NODE_ID: 'node',
  MAR_CTL_WORKSPACE_ID: 'workspace'
};

it('publishes concise Agent tool descriptions and delivery parameter guidance', () => {
  const register = vi.fn();
  orchestrationExtension(vi.fn(), () => 'execution').attachSession!({
    tools: { register },
    hooks: { intercept() {} }
  } as never);
  const definitions = register.mock.calls.map(([tool]) => tool);
  expect(Object.fromEntries(definitions.map((tool) => [tool.name, tool.description]))).toEqual({
    agent_start:
      'Delegate a task to a direct subagent by default, or explicitly start an independent Session. Accepts an optional Goal and returns without waiting for completion.',
    agent_send: 'Send a message to an Agent, update its Goal, or decide an approval.',
    agent_wait: 'Wait for Agent messages or execution completion.',
    agent_stop: 'Stop the Agent’s current execution and clear its Goal.',
    agent_list: 'List the current collaboration tree or active Agents in the Workspace.',
    agent_view: "View an Agent's state, Goal and recent activity."
  });
  for (const tool of definitions.filter((tool) =>
    ['agent_start', 'agent_send'].includes(tool.name)
  )) {
    expect(tool.inputSchema.properties).not.toHaveProperty('attachments');
    expect(tool.inputSchema.properties).not.toHaveProperty('attachmentIds');
  }
  const send = definitions.find((tool) => tool.name === 'agent_send');
  const delivery = send.inputSchema.properties.delivery.description;
  expect(delivery).toContain('STEER is the default and preferred for timely communication.');
  expect(delivery).toContain(
    'QUEUE is best reserved for deferred delivery explicitly requested by the user or recipient'
  );
  expect(delivery).toContain('not merely to avoid interruption or send a report');
  expect(send.inputSchema.properties.delivery.enum).toEqual(['STEER', 'QUEUE']);
  expect(send.inputSchema.properties.delivery.description).toContain('STEER is the default');
  expect(send.inputSchema.properties).not.toHaveProperty('deliveryIntent');
  expect(JSON.stringify(send)).not.toContain('REPLACE_CURRENT');
  expect(delivery).toContain(
    'QUEUE is consumed only after current work and earlier queued inputs finish'
  );
  expect(send.description).not.toContain('subscribe');
  expect(delivery).toContain('an active Goal must exit first');
  const list = register.mock.calls.map(([tool]) => tool).find((tool) => tool.name === 'agent_list');
  expect(new Set(Object.keys(list.inputSchema.properties))).toEqual(
    new Set(['scope', 'query', 'limit'])
  );
  expect(list.description).toBe(
    'List the current collaboration tree or active Agents in the Workspace.'
  );
  expect(list.inputSchema.properties.scope.enum).toEqual(['tree', 'active']);
  expect(list.inputSchema.properties.limit.maximum).toBe(100);
});

it('publishes paired full MCP and Workspace Host guidance without credentials', async () => {
  let current = true;
  const guide = new MarctlGuideMcp(() => current);
  const server = await guide.prepare({ userId: 1, workspaceId: 'w', sessionId: 's' });
  expect(server).toMatchObject({
    name: 'mar_cli',
    origin: 'BUILTIN',
    lifecycle: 'EXECUTION',
    transport: 'HTTP'
  });
  expect(server).not.toHaveProperty('environment');
  expect(JSON.stringify(server)).not.toContain(environment.MAR_CTL_USER_TOKEN);
  const client = await connectBuiltinMcp(server.url!, server.headers!['Authorization']!);
  try {
    const skill = marctlHostSkill(environment)!;
    expect(skill.description).toBe(marctlManagementDescription);
    expect(skill.description).toContain('MAR Agent session settings');
    expect(skill.description).toContain('search and read public Session history');
    expect(skill.description).toContain('authorized MAR Nodes');
    expect(skill.description).toContain('native agent_* tools');
    expect(await skill.load()).toBe(marctlManagementInstructions);
    expect(await skill.load()).toContain('native agent_* tools');
    // Local lifecycle stays native; CLI lifecycle examples must name both remote selectors.
    const starts = (await skill.load()).match(/agents start[^.]+/gu);
    expect(starts).toHaveLength(1);
    expect(starts?.[0]).toMatch(/^agents start --node N --workspace W --runner /u);
    expect(await skill.load()).toContain('marctl workspaces');
    expect(await skill.load()).toContain('never the local IDs');
    for (const guidance of [await skill.load(), marctlInstructions]) {
      expect(guidance).toContain('marctl agents history <id>');
      expect(guidance).toContain('--queue --wake');
      expect(guidance).toContain('history S --node N --workspace W --input ID');
      expect(guidance).toContain('marctl agents search <query> [--session <id> | --all]');
      expect(guidance).toContain('```mar-session\n{"title":"Release checklist"');
      const example = /```mar-session\n([^\n]+)\n```/u.exec(guidance)?.[1];
      expect(JSON.parse(example!)).toMatchObject({
        messageRef: 'opaque-ref',
        excerpt: expect.any(String),
        timestamp: expect.any(Number)
      });
      expect(guidance).toContain('for a legacy hit copy both segmentId and itemId instead');
      expect(guidance).toContain('printenv MAR_CTL_NODE_ID MAR_CTL_WORKSPACE_ID');
      expect(guidance).toContain('agents view returns state, Goal and recent activity only');
      expect(guidance).toContain('schedule list [--current | --session <session-id>]');
      expect(guidance).toContain('no need to look up its ID or list tasks first');
      expect(guidance).toContain(
        'For a new task, use a one-time trigger unless recurrence was requested'
      );
      expect(guidance).toContain('its next occurrence in the known Node time zone');
      expect(guidance).toContain('ask only for the missing detail');
      expect(guidance).toContain('without a follow-up query');
      expect(guidance).toContain('check with schedule list or get before retrying');
      expect(guidance).toContain('schedule get --task <task-id>');
      expect(guidance).toContain('schedule runs --task <task-id>');
      expect(guidance).toContain('schedule create --name <name> --triggers-file <file|->');
      expect(guidance).toContain('schedule update --task <task-id> --expected-revision <revision>');
      expect(guidance).toContain('Daily at 10:00 and 20:00');
      expect(guidance).toContain('Once on a chosen date');
      expect(guidance).toContain('Supplying --triggers-file replaces the time rules');
      expect(guidance).toContain('Configure Webhooks and manage Secrets in Workbench.');
      expect(guidance).toContain(
        'preserve any times and recurrence the user did not ask to change'
      );
      expect(guidance).not.toContain('--groups-file');
      expect(guidance).not.toContain('--cron');
    }
    expect(await skill.load()).toContain(
      'If message delivery is uncertain, inspect Session history; do not resend.'
    );
    expect(client.getServerVersion()?.name).toBe('mar_cli');
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
    const tool = tools[0]!;
    expect(tool.name).toBe('load_guide');
    expect(tool.inputSchema.properties).toEqual({});
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(tool.description).toContain(marctlDescription);
    expect(tool.description).toContain('native shell tool');
    expect(client.getInstructions()).toBe(tool.description);
    expect(tool.description).not.toContain(marctlInstructions);
    const result = await client.callTool({ name: 'load_guide', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: marctlInstructions }]);
    for (const guidance of [
      'agents start',
      'agents send',
      'agents wait',
      'agents stop',
      'agents list',
      'agents view',
      '[--runner <runner>] [--parent <id>]',
      '[--relation child|peer]',
      "From an Agent, omit --runner to use the calling Agent's type.",
      'From a terminal, specify --runner or --parent.',
      'Without --runner, the parent Session supplies the Agent type.',
      '--clear-goal',
      '--scope tree|active',
      'agents start --title <title>',
      'manual terminal may omit it',
      'inspect Session history; do not resend',
      'Session IDs and parent relationships do not grant authorization'
    ]) {
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining(guidance) }]);
    }
    expect(marctlInstructions).not.toContain('--history');
    expect(marctlInstructions).toContain('agents view <id>.');
    expect(marctlInstructions).toContain('agents send defaults to --steer');
    expect(marctlInstructions).toContain('Node may interrupt the current execution');
    expect(marctlInstructions).toContain('timely communication or course correction');
    expect(marctlInstructions).toContain(
      '--queue is best reserved for deferred input explicitly requested by the user or recipient'
    );
    expect(marctlInstructions).toContain('consumed after current work and earlier queued inputs');
    expect(marctlInstructions).toContain('not consumed until that Goal exits');
    expect(marctlInstructions).toContain(
      'prefer advancing meaningful, non-overlapping task work rather than duplicating delegated work'
    );
    expect(marctlInstructions).toContain(
      'Waiting is generally useful once no meaningful local task work remains and a required result is needed to unblock or finish the task.'
    );
    expect(marctlInstructions).toContain(
      'An accepted message normally needs no separate acknowledgment.'
    );
    expect(marctlInstructions).toContain(
      'Requests for receipt-only replies and immediate agents view checks solely to confirm receipt are usually unnecessary.'
    );
    expect((await client.callTool({ name: 'load_guide', arguments: {} })).content).toEqual(
      result.content
    );
    expect(JSON.stringify(result)).not.toContain(environment.MAR_CTL_USER_TOKEN);
    expect((await client.callTool({ name: 'execute', arguments: {} })).isError).toBe(true);
    current = false;
    expect((await client.callTool({ name: 'load_guide', arguments: {} })).isError).toBe(true);
  } finally {
    await client.close();
    await guide.close();
  }
});

it.each(['MAR_CTL_USER_TOKEN', 'MAR_CTL_SERVER_URL', 'MAR_CTL_NODE_ID', 'MAR_CTL_WORKSPACE_ID'])(
  'does not advertise unavailable CLI context without %s',
  (key) => {
    const incomplete: Record<string, string> = { ...environment };
    delete incomplete[key];
    expect(marctlHostSkill(incomplete)).toBeUndefined();
  }
);

it('passes one CLI guide descriptor through the four native Runner configurations', async () => {
  const endpoint = new MarctlGuideMcp(() => true);
  try {
    const guide = await endpoint.prepare({ userId: 1, workspaceId: 'w', sessionId: 's' });
    const sameScope = await endpoint.prepare({ userId: 1, workspaceId: 'w', sessionId: 's' });
    const next = await endpoint.prepare({ userId: 2, workspaceId: 'w', sessionId: 's' });
    expect(sameScope).toEqual(guide);
    expect(next.url).toBe(guide.url);
    expect(next.headers).not.toEqual(guide.headers);
    expect(new MarAgentRunner().mcpConfiguration([], environment, [guide])).toEqual([guide]);
    expect(new CodexRunner().mcpConfiguration([], environment, [guide])).toEqual({
      mar_cli: { url: guide.url, http_headers: guide.headers }
    });
    expect(new ClaudeCodeRunner().mcpConfiguration([], environment, [guide])).toEqual({
      mar_cli: { type: 'http', url: guide.url, headers: guide.headers }
    });
    expect(new OpenCodeRunner().mcpConfiguration([], environment, [guide])).toEqual({
      mar_cli: { type: 'remote', url: guide.url, headers: guide.headers, oauth: false }
    });
    for (const runner of [
      new MarAgentRunner(),
      new CodexRunner(),
      new ClaudeCodeRunner(),
      new OpenCodeRunner()
    ]) {
      expect(() =>
        runner.mcpConfiguration(
          [
            {
              serverName: NODE_MCP.cli.name,
              enabled: true,
              runtime: { transport: 'STDIO', command: 'node', args: [], environment: {} },
              configuration: {}
            }
          ],
          environment,
          [guide]
        )
      ).toThrow('MCP_RESERVED_NAMESPACE');
      expect(() => runner.mcpConfiguration([], environment, [guide, guide])).toThrow(
        'MCP_SERVER_NAME_CONFLICT'
      );
    }
  } finally {
    await endpoint.close();
  }
});
