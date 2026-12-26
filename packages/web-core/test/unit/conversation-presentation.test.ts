import { item } from './support/conversation-presentation-fixture.js';
import { serializeComposerTag } from '@myagentroam/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  aggregateConversationDisplayItems,
  conversationDisplayItems,
  conversationCommandSummary,
  conversationGroupPreview,
  conversationErrorCodeVisible,
  conversationErrorPresentation,
  conversationToolEntries,
  conversationReadFileCount,
  conversationItemDetail,
  conversationItemLabel,
  conversationItemText,
  approvalDetail,
  approvalReason,
  permissionStopDetail
} from '../../src/util/conversation-presentation';
import type { ConversationItem } from '../../src/model/workbench';
import { localePreferenceService, translate } from '../../src/service/locale-preference-service';
import { ApiError } from '../../src/util/api-error';
import { errorMessage } from '../../src/util/error-presentation';

describe('Runner approval details', () => {
  it('preserves reason, command and working directory without rendering HTML', () => {
    const approval = {
      id: 'approval',
      status: 'PENDING' as const,
      expiresAt: 0,
      payload: {
        toolName: 'run_command',
        reason: 'Confirm target.',
        input: { command: 'echo <target>', cwd: '/fixture' }
      }
    };
    expect(approvalReason(approval)).toBe('Confirm target.');
    expect(approvalDetail(approval).text).toContain('echo <target>');
    expect(approvalDetail(approval).text).toContain('/fixture');
  });

  it('shows code and parameters and marks bounded detail truncation', () => {
    const approval = {
      id: 'approval',
      status: 'PENDING' as const,
      expiresAt: 0,
      payload: { input: { code: 'x'.repeat(70_000) } }
    };
    const detail = approvalDetail(approval);
    expect(detail.text).toContain('x'.repeat(100));
    expect(detail.text.length).toBeLessThan(66_000);
    expect(detail.text).toContain(translate('presentation.truncated'));
    const stop = item('stop', 'tool_call', {
      inputSummary: JSON.stringify({ path: '/fixture/file' })
    });
    expect(permissionStopDetail(stop).text).toContain('/fixture/file');
  });
});
describe('Collapsed timeline previews', () => {
  const preview = (kind: string, payload: unknown, top?: string) => {
    const records = [
      item('first', kind, payload, 'COMPLETED', { id: 'p' }),
      item('latest', kind, payload, 'IN_PROGRESS', { id: 'p' })
    ];
    const group = conversationDisplayItems(records)[0]!;
    if (!('items' in group) || group.type === 'reasoning_group' || group.type === 'skill_group')
      throw new Error('Expected a preview group');
    return conversationGroupPreview(group, top);
  };
  it('uses only the last call, not a late completion or an older non-empty query', () => {
    const search = (query: string, status: string) =>
      item(
        query,
        'tool_call',
        { toolPresentation: { kind: 'WEB_SEARCH', query, sourceCount: 12 } },
        status,
        { id: 'p' }
      );
    const group = conversationDisplayItems([
      search('earlier', 'COMPLETED'),
      search('new', 'FAILED')
    ])[0]!;
    if (group.type !== 'tool_group') throw new Error('Expected search');
    expect(conversationGroupPreview(group)).toBe('new');
    expect(
      conversationGroupPreview({ ...group, items: [...group.items, search('', 'IN_PROGRESS')] })
    ).toBe('');
  });
  it('keeps the active description out of the group and avoids raw output and full URLs', () => {
    const command = { activity: 'Check layout', command: 'private command' };
    expect(preview('command_execution', command, 'Check layout')).toBe('');
    expect(preview('command_execution', command)).toBe('Check layout');
    expect(preview('command_execution', { command: 'echo first\necho second' })).toBe('echo first');
    expect(preview('tool_call', { toolName: 'inspect', outputSummary: 'private' })).toBe('inspect');
    expect(
      preview('tool_call', {
        toolPresentation: { kind: 'WEB_FETCH', requestUrl: 'https://example.org/private?q=test' }
      })
    ).toBe('example.org');
    expect(
      preview('tool_call', {
        toolPresentation: { kind: 'READ', paths: ['src/first.ts', 'C:\\src\\last.ts'] }
      })
    ).toBe('last.ts');
    expect(preview('file_change', { changes: [{ path: 'src/a.ts' }, { path: 'lib/b.ts' }] })).toBe(
      'b.ts'
    );
  });
  it('keeps the wait wrapper intact when previewing a multiline execution source', () => {
    const text = 'echo first\r\necho second';
    const payload = {
      toolPresentation: {
        kind: 'EXECUTION',
        execution: {
          kind: 'CONTROL',
          toolName: 'run_command_wait',
          action: 'poll',
          source: { kind: 'SHELL', text, truncated: false }
        }
      }
    };
    expect(preview('command_execution', payload)).toBe('wait <echo first>');
    expect(conversationItemText('command_execution', payload)).toBe(`wait <${text}>`);
    expect(conversationCommandSummary(payload)).toEqual({
      text: `wait <${text}>`,
      monospace: true
    });
    expect(conversationCommandSummary({ ...payload, waitActivity: 'Check layout' })).toEqual({
      text: 'wait <Check layout>',
      monospace: false
    });
  });
  it('keeps list results out of both collaboration headings', () => {
    localePreferenceService().setLocale('en-US');
    const results = [{ agentId: 'child', title: 'Returned task' }];
    for (const targets of [results, []]) {
      const payload = { agentOperation: { action: 'LIST', scope: 'active', targets } };
      expect(preview('tool_call', payload)).toBe('list active');
      expect(conversationItemText('tool_call', payload)).toBe('list active');
    }
    const legacy = { agentOperation: { action: 'LIST', targets: results } };
    expect(preview('tool_call', legacy)).toBe('list');
    expect(conversationItemText('tool_call', legacy)).toBe('list');
  });
  it.each(['zh-CN', 'en-US'] as const)('shares Agent call headings in %s', (locale) => {
    localePreferenceService().setLocale(locale);
    const targets = [{ agentId: 'child', title: 'MAR Mini Apps (Copy 1)' }];
    for (const action of ['START', 'SEND', 'WAIT', 'VIEW', 'STOP']) {
      const payload = { agentOperation: { action, targets } };
      const heading = action.toLowerCase() + ' MAR Mini Apps (Copy 1)';
      expect(conversationItemText('tool_call', payload)).toBe(heading);
      expect(preview('tool_call', payload)).toBe(heading);
      expect(preview('tool_call', payload, heading)).toBe('');
    }
    expect(preview('tool_call', { subagentOperation: 'RESUME', title: 'Review' })).toBe(
      'resume Review'
    );
    expect(
      preview('tool_call', {
        subagentOperation: 'MESSAGE',
        toolName: 'send_message',
        title: 'send_message',
        subagentId: 'child',
        inputSummary: 'private'
      })
    ).toBe('send');
  });
  it('keeps the full collaboration heading when a public name spans lines', () => {
    const name = 'Review\nAPI';
    const call = {
      agentOperation: { action: 'SEND', targets: [{ agentId: 'child', title: name }] }
    };
    const incoming = {
      text: serializeComposerTag('mar_session_origin', { sessionId: 'child', name })
    };
    expect(preview('tool_call', call)).toBe(conversationItemText('tool_call', call));
    expect(preview('user_message', incoming)).toBe(`receive ${name}`);
  });
  it('shows collaboration actions and public names without message bodies', () => {
    localePreferenceService().setLocale('zh-CN');
    expect(
      preview('tool_call', {
        agentOperation: {
          action: 'WAIT',
          targets: [
            { agentId: '1', title: 'Luna', message: 'private' },
            { agentId: '2', title: 'Terra' }
          ]
        }
      })
    ).toBe('wait Luna, Terra');
    const incoming = {
      text:
        'private\n' +
        serializeComposerTag('mar_session_origin', { sessionId: 'child', name: 'Luna' })
    };
    expect(preview('user_message', incoming)).toBe('receive Luna');
    expect(preview('user_message', incoming, ' receive Luna ')).toBe('');
    expect(preview('user_message', { text: 'private' })).toBe('receive');
    const board = { whiteboardOperation: { action: 'update', boardAgentId: 'owner' } };
    expect(preview('tool_call', board)).toBe('更新协作白板');
    expect(conversationItemText('tool_call', board)).toBe('更新协作白板');
  });
});

describe('Conversation Show Aggregation', () => {
  beforeEach(() => localePreferenceService().setLocale('zh-CN'));
  it.each([
    { kind: 'IMAGE_VIEW' },
    { kind: 'TOOL_SEARCH' },
    { kind: 'WEB_FETCH', detailOnly: true },
    { kind: 'WEB_SEARCH', detailOnly: true }
  ])('keeps ordinary grouping for $kind detail metadata', (presentation) => {
    const plain = [
      item('a', 'tool_call', { toolName: 'first' }),
      item('b', 'tool_call', { toolName: 'second' }),
      item('thought', 'reasoning', { sections: [{ text: 'Separating' }] }),
      item('c', 'tool_call', { toolName: 'third' })
    ];
    const withDetail = plain.map((entry) =>
      entry.kind === 'tool_call'
        ? {
            ...entry,
            payload: {
              ...(entry.payload as Record<string, unknown>),
              toolPresentation: presentation
            }
          }
        : entry
    );
    const project = (items: ConversationItem[]) =>
      conversationDisplayItems(items).map((entry) => ({
        type: entry.type,
        id: entry.id,
        members: 'items' in entry ? entry.items.map((member) => member.id) : [entry.item.id]
      }));
    expect(project(withDetail)).toEqual(project(plain));
  });
  it('never hides permission stops inside tool, command, subagent, or image groups', () => {
    for (const kind of ['tool_call', 'command_execution', 'subagent', 'image_generation']) {
      const blocked = {
        ...item('blocked', kind),
        permissionStop: {
          action: 'ask' as const,
          reason: 'Confirm target.',
          source: {
            sessionId: 'session',
            executionId: 'execution',
            callId: 'call',
            toolName: 'effect'
          }
        }
      };
      const projected = conversationDisplayItems([blocked]);
      expect(projected).toEqual([{ type: 'item', id: 'blocked', item: blocked }]);
    }
  });
  it('labels scheduled user inputs without treating ordinary message text as a command', () => {
    expect(
      conversationItemLabel('user_message', { source: 'SCHEDULED', text: '/goal Review' })
    ).toBe('自动化');
    expect(conversationItemLabel('user_message', { text: '/goal Review' })).toBe('你');
  });
  it('Keep localized error summaries together with details and request identifiers', () => {
    const message = errorMessage(
      new ApiError(
        'CONVERSATION_ROLLBACK_TARGET_INVALID',
        'The rollback target is invalid.',
        {},
        'The history boundary changed.',
        'server-request-1',
        'node-request-1'
      ),
      'The rollback boundary changed'
    );

    expect(message).toContain('The rollback boundary changed');
    expect(message).toContain('CONVERSATION_ROLLBACK_TARGET_INVALID');
    expect(message).toContain('The history boundary changed.');
    expect(message).toContain('server-request-1');
    expect(message).toContain('node-request-1');
  });
  it('localizes ChatGPT usage limits while retaining diagnostics in both locales', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      localePreferenceService().setLocale(locale);
      const message = errorMessage(
        new ApiError(
          'subscription_sharing_usage_limit_exceeded',
          'Upstream usage limit.',
          {},
          'Original details',
          'server-usage-request',
          'node-usage-request'
        )
      );
      expect(message).toContain(
        locale === 'zh-CN' ? 'ChatGPT 套餐或本应用' : 'Your ChatGPT plan or this app'
      );
      expect(message).toContain('subscription_sharing_usage_limit_exceeded');
      expect(message).toContain('Original details');
      expect(message).toContain('server-usage-request');
      expect(message).toContain('node-usage-request');
    }
  });
  it('Keep HTTP status, error code, and message presentation separate in error cards', () => {
    const payload = {
      code: 'insufficient_user_quota',
      httpStatus: 403,
      message: 'subscription quota insufficient, need=431775'
    };
    expect(conversationErrorPresentation(payload)).toEqual(payload);
    expect(conversationItemText('error', payload)).toBe(
      'subscription quota insufficient, need=431775'
    );
    expect(conversationItemDetail('error', payload)).toBe('');
    expect(
      conversationErrorCodeVisible(
        conversationErrorPresentation({
          code: 'HTTP_504',
          httpStatus: 504,
          message: 'Model endpoint returned HTTP 504.'
        })
      )
    ).toBe(false);
    expect(conversationErrorCodeVisible(conversationErrorPresentation(payload))).toBe(true);

    expect(
      conversationItemText('error', {
        code: 'RUNNER_FAILED',
        message: 'RUNNER_FAILED'
      })
    ).toBe('RUNNER_FAILED');
  });
  it.each(['zh-CN', 'en-US'] as const)(
    'preserves execution-budget errors without subscription guidance in %s',
    (locale) => {
      localePreferenceService().setLocale(locale);
      const payload = {
        code: 'MAR_AGENT_ROLLOUT_BUDGET_EXCEEDED',
        message: 'The shared execution token budget has been exhausted.',
        recoverable: true,
        retryAfterMs: null
      };
      const presentation = conversationErrorPresentation(payload);
      expect(presentation).toMatchObject({ code: payload.code, message: payload.message });
      expect(conversationErrorCodeVisible(presentation)).toBe(true);
      expect(conversationItemText('error', payload)).toBe(payload.message);
      expect(conversationItemDetail('error', payload)).toBe('');
    }
  );
  it('adds plain-text ChatGPT usage guidance without mutating or hiding upstream errors', () => {
    const payload = {
      code: 'subscription_sharing_usage_limit_exceeded',
      httpStatus: 429,
      message: 'Original upstream diagnostic.'
    };
    for (const locale of ['zh-CN', 'en-US'] as const) {
      localePreferenceService().setLocale(locale);
      const result = conversationErrorPresentation(payload);
      expect(result.code).toBe(payload.code);
      expect(result.httpStatus).toBe(429);
      expect(result.message).toContain('https://chatgpt.com/settings/usage');
      expect(result.message).toContain(
        locale === 'zh-CN' ? '请打开' : 'Open https://chatgpt.com/settings/usage'
      );
      expect(result.message).toContain(payload.message);
      expect(conversationErrorPresentation({ code: payload.code }).message).toContain(
        'https://chatgpt.com/settings/usage'
      );
      expect(payload.message).toBe('Original upstream diagnostic.');
    }
  });
  it('uses English labels when the interface locale is English', () => {
    localePreferenceService().setLocale('en-US');
    expect(conversationItemLabel('reasoning')).toBe('Reasoning');
    expect(conversationItemText('command_execution', { outputPreview: 'done' })).toBe(
      'Command execution'
    );
    expect(conversationCommandSummary({ outputPreview: 'done' })).toEqual({
      text: 'Command execution',
      monospace: false
    });
  });
  it('Display the complete non-image attachment prompt returned by Node in a user message', () => {
    const runnerInput =
      'Read the attachment\n\nAttachments available in the Workspace:\n- .mar/temp-files/run/notes.pdf';

    expect(conversationItemText('user_message', { text: runnerInput })).toBe(runnerInput);
  });
  it('keeps reasoning, tool, and command records in their original positions', () => {
    const items = [
      item('reasoning-1', 'reasoning', { sections: [{ text: 'First check' }] }),
      item('tool-1', 'tool_call', { toolName: 'read' }),
      item('command-1', 'command_execution', { command: 'pwd' })
    ];
    expect(conversationDisplayItems(items).map((entry) => entry.id)).toEqual([
      'reasoning-1',
      'tool-1',
      'command-1'
    ]);

    items.push(item('reasoning-2', 'reasoning', { sections: [{ text: 'Next check' }] }));
    const afterReasoning = conversationDisplayItems(items);
    expect(afterReasoning.map((entry) => entry.id)).toEqual([
      'reasoning-1',
      'tool-1',
      'command-1',
      'reasoning-2'
    ]);
    expect(afterReasoning[0]).toMatchObject({
      type: 'reasoning_group',
      id: 'reasoning-1',
      items: [{ id: 'reasoning-1' }],
      text: 'First check'
    });

    items.push(item('tool-2', 'tool_call', { toolName: 'write' }));
    expect(conversationDisplayItems(items).map((entry) => entry.id)).toEqual([
      'reasoning-1',
      'tool-1',
      'command-1',
      'reasoning-2',
      'tool-2'
    ]);
    items.push(item('command-2', 'command_execution', { command: 'git status' }));
    expect(conversationDisplayItems(items).map((entry) => entry.id)).toEqual([
      'reasoning-1',
      'tool-1',
      'command-1',
      'reasoning-2',
      'tool-2',
      'command-2'
    ]);
    expect(afterReasoning[3]).toMatchObject({
      id: 'reasoning-2',
      items: [{ id: 'reasoning-2' }],
      text: 'Next check'
    });
  });
  it.each([
    ['reasoning', 'reasoning_group'],
    ['tool_call', 'tool_group'],
    ['command_execution', 'command_group'],
    ['file_change', 'file_change_group']
  ])('preserves %s item order alongside independent cards', (kind, type) => {
    const groupedItem = (id: string) =>
      item(id, kind, kind === 'reasoning' ? { sections: [{ text: id }] } : undefined);
    const items = [
      groupedItem('first'),
      item('warning', 'warning', { message: 'A notice' }),
      item('plan', 'plan'),
      item('approval', 'approval_request'),
      item('question', 'user_input_request'),
      item('subagent', 'tool_call', { subagentOperation: 'START', subagentId: 'child' }),
      item('image', 'tool_call', { toolCategory: 'IMAGE_GENERATION' }),
      groupedItem('last'),
      item('assistant', 'assistant_message', { text: 'Done' })
    ];
    const original = structuredClone(items);
    const displayItems = conversationDisplayItems(items);

    expect(displayItems.map((entry) => entry.id)).toEqual([
      'first',
      'warning',
      'plan',
      'approval',
      'question',
      'subagent',
      'image',
      'last',
      'assistant'
    ]);
    expect(displayItems[0]).toMatchObject({
      type,
      id: 'first',
      items: [{ id: 'first' }]
    });
    expect(displayItems[7]).toMatchObject({
      type,
      id: 'last',
      items: [{ id: 'last' }]
    });
    expect(items).toEqual(original);
    expect(conversationDisplayItems(structuredClone(items))).toEqual(displayItems);
  });
  it('merges long processes without mutating reusable segment projections', () => {
    const commands = Array.from({ length: 2048 }, (_, i) =>
      item(String(i), 'command_execution', {}, 'COMPLETED', { id: 'process' })
    );
    const segments = commands.map((command) => ({
      type: 'command_group' as const,
      id: command.id,
      items: Object.freeze([command])
    }));
    const other = item('other', 'command_execution', {}, 'COMPLETED', { id: 'other' });
    const projected = aggregateConversationDisplayItems([
      ...segments,
      ...conversationDisplayItems([other])
    ]);
    expect(projected).toHaveLength(2);
    const first = projected[0]!;
    if (first.type !== 'command_group') throw new Error('Expected a command group');
    expect(first.items).toEqual(commands);
    expect(projected[1]).toMatchObject({ id: 'other', items: [other] });
    expect(aggregateConversationDisplayItems(segments.slice(0, 2))).toEqual([
      { type: 'command_group', id: '0', items: commands.slice(0, 2) }
    ]);
  });
  it('preserves item identity and position for content, status, or timestamp updates', () => {
    const items = [
      item('reasoning', 'reasoning', { sections: [{ text: 'First check' }] }, 'IN_PROGRESS'),
      item('tool', 'tool_call', { toolName: 'read' }, 'IN_PROGRESS'),
      item('command', 'command_execution', { command: 'pwd' }, 'IN_PROGRESS')
    ];
    const originalIds = conversationDisplayItems(items).map((entry) => entry.id);
    const updatedItems = items.map((entry, index) => ({
      ...entry,
      status: 'COMPLETED',
      startedAt: 300 - index * 100,
      completedAt: 600 - index * 100,
      payload: index === 0 ? { sections: [{ text: 'Updated check' }] } : entry.payload
    }));

    const displayItems = conversationDisplayItems(updatedItems);
    expect(displayItems.map((entry) => entry.id)).toEqual(originalIds);
    expect(displayItems[0]).toMatchObject({ text: 'Updated check' });
  });
  it('keeps consecutive command records independently in the same Turn', () => {
    const displayItems = conversationDisplayItems([
      item('user', 'user_message', { text: 'Check the status' }),
      item('command-1', 'command_execution', { command: 'pwd' }),
      item('command-2', 'command_execution', { command: 'git status' }),
      item('assistant', 'assistant_message', { text: 'The Workspace is clean' })
    ]);

    expect(displayItems.map((displayItem) => displayItem.type)).toEqual([
      'item',
      'command_group',
      'command_group',
      'item'
    ]);
    const commandGroup = displayItems[1];
    expect(commandGroup?.type).toBe('command_group');
    if (commandGroup?.type === 'command_group') {
      expect(commandGroup.id).toBe('command-1');
      expect(commandGroup.items.map((candidate) => candidate.id)).toEqual(['command-1']);
    }
    expect(displayItems[2]).toMatchObject({
      type: 'command_group',
      id: 'command-2',
      items: [{ id: 'command-2' }]
    });
  });
  it('keeps consecutive Agent bodies as separate message items', () => {
    const displayItems = conversationDisplayItems([
      item('assistant-1', 'assistant_message', { text: 'Although this is a product rule,' }),
      item('assistant-2', 'assistant_message', { text: 'the code has no single decision point' })
    ]);

    expect(displayItems).toMatchObject([
      {
        type: 'item',
        id: 'assistant-1',
        item: {
          id: 'assistant-1',
          kind: 'assistant_message',
          payload: { text: 'Although this is a product rule,' }
        }
      },
      {
        type: 'item',
        id: 'assistant-2',
        item: {
          id: 'assistant-2',
          kind: 'assistant_message',
          payload: { text: 'the code has no single decision point' }
        }
      }
    ]);
  });
  it('does not create a card for an empty Agent body and keeps its position when content arrives', () => {
    const before = item('tool-before', 'tool_call', { toolName: 'read-before' });
    const started = item('assistant-started', 'assistant_message', { text: '' }, 'IN_PROGRESS');
    const after = item('tool-after', 'tool_call', { toolName: 'read-after' });

    expect(conversationDisplayItems([before, started, after]).map(({ id }) => id)).toEqual([
      'tool-before',
      'tool-after'
    ]);

    const completedBody = { ...started, payload: { text: 'The body arrived.' } };
    expect(conversationDisplayItems([before, completedBody, after]).map(({ id }) => id)).toEqual([
      'tool-before',
      'assistant-started',
      'tool-after'
    ]);
    expect(conversationDisplayItems([before, completedBody, after])[1]).toMatchObject({
      type: 'item',
      id: 'assistant-started',
      item: {
        id: 'assistant-started',
        kind: 'assistant_message',
        payload: { text: 'The body arrived.' }
      }
    });
  });
  it('Do not merge Agent text across a tool call within the same Segment', () => {
    const displayItems = conversationDisplayItems([
      item('assistant-1', 'assistant_message', { text: 'Check this first' }),
      item('tool', 'tool_call', { namespace: 'codex', toolName: 'read' }),
      item('assistant-2', 'assistant_message', { text: 'The check is complete' })
    ]);

    expect(displayItems.map((displayItem) => displayItem.id)).toEqual([
      'assistant-1',
      'tool',
      'assistant-2'
    ]);
  });
  it('keeps each process record in source order across Agent replies', () => {
    const displayItems = conversationDisplayItems([
      item('assistant-1', 'assistant_message', { text: 'Phase one starts' }),
      item('command-1', 'command_execution', { command: 'pwd' }),
      item('reasoning-1', 'reasoning', { sections: [{ text: 'First check' }] }),
      item('command-2', 'command_execution', { command: 'git status' }),
      item('assistant-2', 'assistant_message', { text: 'Phase two starts' }),
      item('command-3', 'command_execution', { command: 'git diff' }),
      item('reasoning-2', 'reasoning', { sections: [{ text: 'Second check' }] }),
      item('command-4', 'command_execution', { command: 'git log -1' }),
      item('assistant-3', 'assistant_message', { text: 'Done' })
    ]);

    expect(displayItems.map((displayItem) => displayItem.id)).toEqual([
      'assistant-1',
      'command-1',
      'reasoning-1',
      'command-2',
      'assistant-2',
      'command-3',
      'reasoning-2',
      'command-4',
      'assistant-3'
    ]);
    expect(
      displayItems
        .filter((displayItem) => displayItem.type === 'reasoning_group')
        .map((displayItem) =>
          displayItem.type === 'reasoning_group'
            ? displayItem.items.map((candidate) => candidate.id)
            : []
        )
    ).toEqual([['reasoning-1'], ['reasoning-2']]);
    expect(
      displayItems
        .filter((displayItem) => displayItem.type === 'command_group')
        .map((displayItem) =>
          displayItem.type === 'command_group'
            ? displayItem.items.map((candidate) => candidate.id)
            : []
        )
    ).toEqual([['command-1'], ['command-2'], ['command-3'], ['command-4']]);
  });
  it.each(['IN_PROGRESS', 'COMPLETED', 'FAILED'])(
    'keeps reasoning presentation independent of %s compaction status',
    (status) => {
      const items = [
        item('reasoning-before', 'reasoning', { sections: [{ text: 'Before compact' }] }),
        item('command-before', 'command_execution', { command: 'pwd' }),
        item('compact', 'context_compaction', { phase: 'STARTED' }, status),
        item('command-after', 'command_execution', { command: 'git status' }),
        item('reasoning-after', 'reasoning', { sections: [{ text: 'After compact' }] })
      ];
      const displayItems = conversationDisplayItems(items);
      expect(displayItems.map((entry) => entry.id)).toEqual([
        'reasoning-before',
        'command-before',
        'compact',
        'command-after',
        'reasoning-after'
      ]);
      expect(displayItems.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
        { id: 'reasoning-before', items: [{ id: 'reasoning-before' }], text: 'Before compact' },
        { id: 'reasoning-after', items: [{ id: 'reasoning-after' }], text: 'After compact' }
      ]);
      expect(items[0]?.status).toBe('COMPLETED');
      expect(conversationDisplayItems(items.slice(3))).toMatchObject([
        { id: 'command-after' },
        { id: 'reasoning-after', items: [{ id: 'reasoning-after' }], text: 'After compact' }
      ]);
    }
  );
  it('keeps background compaction and reasoning records in supplied order', () => {
    const before = item('reasoning-before', 'reasoning', {
      sections: [{ text: 'Before compact' }]
    });
    const anchor = item('anchor-message', 'assistant_message', {
      text: 'Snapshot anchor',
      format: 'markdown',
      model: null
    });
    const after = item('reasoning-after', 'reasoning', {
      sections: [{ text: 'Continued work' }]
    });
    const background = item(
      'compact',
      'context_compaction',
      { phase: 'STARTED', mode: 'BACKGROUND', stage: 'GENERATING', anchorItemId: anchor.id },
      'IN_PROGRESS'
    );
    const items = [before, anchor, after, background];

    const generating = conversationDisplayItems(items);
    expect(generating.map((entry) => entry.id)).toEqual([
      'reasoning-before',
      'anchor-message',
      'reasoning-after',
      'compact'
    ]);
    expect(generating.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
      { id: 'reasoning-before', items: [{ id: 'reasoning-before' }], text: 'Before compact' },
      { id: 'reasoning-after', items: [{ id: 'reasoning-after' }], text: 'Continued work' }
    ]);

    const waiting = {
      ...background,
      payload: {
        phase: 'STARTED',
        mode: 'BACKGROUND',
        stage: 'WAITING',
        anchorItemId: anchor.id
      }
    };
    const failed = {
      ...background,
      status: 'FAILED',
      payload: {
        phase: 'STARTED',
        mode: 'BACKGROUND',
        stage: 'GENERATING',
        anchorItemId: anchor.id,
        code: 'MAR_AGENT_COMPACT_FAILED'
      }
    };
    for (const state of [waiting, failed])
      expect(
        conversationDisplayItems([before, anchor, state, after]).map((entry) => entry.id)
      ).toEqual(['reasoning-before', 'anchor-message', 'compact', 'reasoning-after']);

    const installed = {
      ...background,
      status: 'COMPLETED',
      payload: {
        phase: 'COMPLETED',
        mode: 'BACKGROUND',
        retainedContext: true,
        anchorItemId: anchor.id
      }
    };
    expect(
      conversationDisplayItems([before, anchor, after, installed]).map((entry) => entry.id)
    ).toEqual(['reasoning-before', 'anchor-message', 'reasoning-after', 'compact']);

    const unresolved = {
      ...installed,
      payload: { ...installed.payload, anchorItemId: 'not-on-this-page' }
    };
    const unresolvedDisplay = conversationDisplayItems([before, unresolved, after]);
    expect(unresolvedDisplay.map((entry) => entry.id)).toEqual([
      'reasoning-before',
      'compact',
      'reasoning-after'
    ]);
    expect(unresolvedDisplay.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
      { id: 'reasoning-before', text: 'Before compact' },
      { id: 'reasoning-after', text: 'Continued work' }
    ]);
  });
  it('places background compaction after its anchored tool item', () => {
    const before = item('reasoning-before', 'reasoning', {
      sections: [{ text: 'Compacted prefix' }]
    });
    const anchor = item('snapshot-tool', 'tool_call', {
      namespace: 'mar-agent',
      toolName: 'read'
    });
    const after = item('reasoning-after', 'reasoning', {
      sections: [{ text: 'Continued after snapshot' }]
    });
    const compact = item(
      'compact',
      'context_compaction',
      {
        phase: 'COMPLETED',
        mode: 'BACKGROUND',
        anchorItemId: anchor.id
      },
      'COMPLETED'
    );

    const displayItems = conversationDisplayItems([before, anchor, compact, after]);
    expect(displayItems.map((entry) => entry.id)).toEqual([
      'reasoning-before',
      'snapshot-tool',
      'compact',
      'reasoning-after'
    ]);
    expect(displayItems.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
      { id: 'reasoning-before', text: 'Compacted prefix' },
      { id: 'reasoning-after', text: 'Continued after snapshot' }
    ]);
  });
  it('keeps an explicitly blocking wait at its Node-provided anchor position', () => {
    const before = item('reasoning-before', 'reasoning', {
      sections: [{ text: 'Compacted prefix' }]
    });
    const anchor = item('snapshot-anchor', 'assistant_message', {
      text: 'Snapshot anchor',
      format: 'markdown',
      model: null
    });
    const after = item('reasoning-after', 'reasoning', {
      sections: [{ text: 'Continued after snapshot' }]
    });
    const compact = (mode: string, stage: string, phase = 'STARTED', status = 'IN_PROGRESS') =>
      item(
        'compact',
        'context_compaction',
        { phase, mode, stage, anchorItemId: anchor.id },
        status
      );
    const ids = ['reasoning-before', 'snapshot-anchor', 'compact', 'reasoning-after'];

    for (const state of [compact('BACKGROUND', 'GENERATING'), compact('BLOCKING', 'WAITING')]) {
      const display = conversationDisplayItems([before, anchor, state, after]);
      expect(display.map((entry) => entry.id)).toEqual(ids);
      expect(display.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
        { id: 'reasoning-before', text: 'Compacted prefix' },
        { id: 'reasoning-after', text: 'Continued after snapshot' }
      ]);
    }

    const installed = compact('BACKGROUND', 'GENERATING', 'COMPLETED', 'COMPLETED');
    const display = conversationDisplayItems([before, anchor, installed, after]);
    expect(display.map((entry) => entry.id)).toEqual(ids);
    expect(display.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
      { id: 'reasoning-before', text: 'Compacted prefix' },
      { id: 'reasoning-after', text: 'Continued after snapshot' }
    ]);
  });
  it.each(['assistant_message', 'context_compaction'])(
    'keeps reasoning records separate when %s occurs in an unsplit Segment',
    (kind) => {
      const displayItems = conversationDisplayItems([
        item('reasoning-before', 'reasoning', { sections: [{ text: 'Before boundary' }] }),
        item('boundary', kind, { text: 'Phase complete' }),
        item('reasoning-after', 'reasoning', { sections: [{ text: 'After boundary' }] })
      ]);
      expect(displayItems.map((entry) => entry.id)).toEqual([
        'reasoning-before',
        'boundary',
        'reasoning-after'
      ]);
      expect(displayItems.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
        { id: 'reasoning-before', items: [{ id: 'reasoning-before' }], text: 'Before boundary' },
        { id: 'reasoning-after', items: [{ id: 'reasoning-after' }], text: 'After boundary' }
      ]);
    }
  );
  it.each(['reasoning', 'tool_call', 'command_execution', 'file_change'])(
    'keeps each %s item separate across consecutive compactions and preserves updates',
    (kind) => {
      const groupedItem = (id: string) =>
        item(id, kind, kind === 'reasoning' ? { sections: [{ text: id }] } : undefined);
      const items = [
        groupedItem('before-1'),
        groupedItem('before-2'),
        item('compact-1', 'context_compaction', { phase: 'STARTED' }, 'IN_PROGRESS'),
        item('compact-2', 'context_compaction', { phase: 'STARTED' }, 'IN_PROGRESS'),
        groupedItem('after-1'),
        groupedItem('after-2')
      ];
      const before = conversationDisplayItems(items);
      expect(before.map((entry) => entry.id)).toEqual([
        'before-1',
        'before-2',
        'compact-1',
        'compact-2',
        'after-1',
        'after-2'
      ]);
      expect(
        before
          .filter((entry) => 'items' in entry)
          .map((entry) => ('items' in entry ? entry.items.map((member) => member.id) : []))
      ).toEqual([['before-1'], ['before-2'], ['after-1'], ['after-2']]);
      items[1] = {
        ...items[1]!,
        status: 'FAILED',
        completedAt: 999,
        payload: kind === 'reasoning' ? { sections: [{ text: 'Updated' }] } : { text: 'Updated' }
      };
      items[2] = { ...items[2]!, status: 'COMPLETED', payload: { phase: 'COMPLETED' } };
      const updated = conversationDisplayItems(items);
      expect(updated.map((entry) => entry.id)).toEqual(before.map((entry) => entry.id));
      expect(updated.find((entry) => entry.id === 'before-2')).toMatchObject({
        ...(kind === 'reasoning' ? { text: 'Updated' } : {}),
        items: [{ id: 'before-2', status: 'FAILED' }]
      });
    }
  );
  it('keeps non-adjacent command and file-change items in their source order', () => {
    const displayItems = conversationDisplayItems([
      item('command-1', 'command_execution', { command: 'one' }),
      item('warning', 'warning', { message: 'A notice in between' }),
      item('command-2', 'command_execution', { command: 'two' }),
      item('change-1', 'file_change', {
        changes: [{ path: 'src/a.ts', change: 'MODIFIED' }]
      }),
      item('change-2', 'file_change', {
        changes: [{ path: 'src/b.ts', change: 'ADDED' }]
      })
    ]);

    expect(displayItems.map((displayItem) => displayItem.id)).toEqual([
      'command-1',
      'warning',
      'command-2',
      'change-1',
      'change-2'
    ]);
    expect(
      displayItems
        .filter((displayItem) => displayItem.type === 'command_group')
        .map((displayItem) => (displayItem.type === 'command_group' ? displayItem.items.length : 0))
    ).toEqual([1, 1]);
  });
  it('keeps thinking and command records interleaved in their source order', () => {
    const displayItems = conversationDisplayItems([
      item('user', 'user_message', { text: 'Run the check' }),
      item('command-1', 'command_execution', { command: 'pwd' }),
      item('reasoning-1', 'reasoning', { sections: [{ text: 'Check the catalog first' }] }),
      item('command-2', 'command_execution', { command: 'git status' }),
      item('reasoning-2', 'reasoning', { sections: [{ text: 'Then check the status' }] }),
      item('command-3', 'command_execution', { command: 'git diff' }),
      item('assistant', 'assistant_message', { text: 'The results look normal' })
    ]);

    expect(displayItems.map((displayItem) => displayItem.id)).toEqual([
      'user',
      'command-1',
      'reasoning-1',
      'command-2',
      'reasoning-2',
      'command-3',
      'assistant'
    ]);
    expect(displayItems.filter((displayItem) => displayItem.type === 'command_group')).toHaveLength(
      3
    );
    expect(
      displayItems.filter((displayItem) => displayItem.type === 'reasoning_group')
    ).toMatchObject([
      {
        id: 'reasoning-1',
        items: [{ id: 'reasoning-1' }],
        text: 'Check the catalog first'
      },
      {
        id: 'reasoning-2',
        items: [{ id: 'reasoning-2' }],
        text: 'Then check the status'
      }
    ]);
  });
  it('expands Read calls into ordered file rows without merging separate calls or changing details', () => {
    const first = item('read-first', 'tool_call', {
      toolName: 'read',
      toolPresentation: {
        kind: 'READ',
        paths: ['src/a.ts', 'src/a.ts', 'test/a.ts', 'C:\\src\\b.ts', '目录/c.ts']
      },
      inputSummary: 'Original ranges',
      outputSummary: 'Original batch output'
    });
    const second = item('read-second', 'tool_call', {
      toolName: 'Read',
      toolPresentation: { kind: 'READ', paths: ['src/a.ts'] }
    });
    const calls = [first, second];
    const original = structuredClone(calls);
    const entries = conversationToolEntries(calls);
    expect(entries.map(({ path }) => path)).toEqual([
      'src/a.ts',
      'test/a.ts',
      'C:\\src\\b.ts',
      '目录/c.ts',
      'src/a.ts'
    ]);
    expect(conversationReadFileCount(calls)).toBe(5);
    expect(new Set(entries.map(({ id }) => id)).size).toBe(5);
    expect(entries.slice(0, 4).every(({ item }) => item === first)).toBe(true);
    expect(entries[4]?.item).toBe(second);
    expect(conversationItemDetail(first.kind, first.payload)).toContain('Original batch output');
    expect(conversationToolEntries([second])[0]?.id).toBe(entries[4]?.id);
    expect(calls).toEqual(original);
  });
  it('retains pathless and failed Read calls without inventing files or inferring ordinary tools', () => {
    const calls = [
      item('missing', 'tool_call', { toolPresentation: { kind: 'READ' } }),
      item(
        'failed',
        'tool_call',
        {
          toolPresentation: { kind: 'READ', paths: ['', 'missing.ts'] },
          errorCode: 'READ_FAILED'
        },
        'FAILED'
      ),
      item('ordinary', 'tool_call', {
        toolName: 'read',
        inputSummary: '{"path":"not-inferred.ts"}'
      })
    ];
    const entries = conversationToolEntries(calls);
    expect(entries.map(({ path }) => path)).toEqual([undefined, 'missing.ts', undefined]);
    expect(entries[0]?.id).toBe('missing');
    expect(entries[1]?.item.status).toBe('FAILED');
    expect(entries[2]?.id).toBe('ordinary');
    expect(conversationReadFileCount(calls)).toBe(1);
  });
  it('aggregates eligible categories only within explicit process groups with stable identities', () => {
    const firstProcess = { id: 'process-1' } as const;
    const secondProcess = { id: 'process-2' } as const;
    const tool = (id: string, processGroup?: ConversationItem['processGroup']) =>
      item(id, 'tool_call', { toolName: id }, 'COMPLETED', processGroup);
    const read = (id: string) =>
      item(
        id,
        'tool_call',
        { toolName: 'read', toolPresentation: { kind: 'READ', paths: [id] } },
        'COMPLETED',
        firstProcess
      );
    const inFirstProcess = (id: string, kind: string, payload: unknown) =>
      item(id, kind, payload, 'COMPLETED', firstProcess);
    const displayItems = conversationDisplayItems([
      inFirstProcess('search-1', 'tool_call', { toolPresentation: { kind: 'WEB_SEARCH' } }),
      inFirstProcess('fetch-1', 'tool_call', { toolPresentation: { kind: 'WEB_FETCH' } }),
      tool('tool-1', firstProcess),
      inFirstProcess('command-1', 'command_execution', { command: 'one' }),
      read('read-1'),
      inFirstProcess('summary-1', 'reasoning', {
        representation: 'summary',
        sections: [{ text: 'Summary one' }]
      }),
      inFirstProcess('thinking-1', 'reasoning', {
        representation: 'visible_thinking',
        sections: [{ text: 'Thinking one' }]
      }),
      inFirstProcess('file-1', 'file_change', {
        changes: [{ path: 'src/one.ts', change: 'MODIFIED' }]
      }),
      tool('tool-2', firstProcess),
      inFirstProcess('command-2', 'command_execution', { command: 'two' }),
      read('read-2'),
      inFirstProcess('fetch-2', 'tool_call', { toolPresentation: { kind: 'WEB_FETCH' } }),
      inFirstProcess('search-2', 'tool_call', { toolPresentation: { kind: 'WEB_SEARCH' } }),
      inFirstProcess('summary-2', 'reasoning', {
        representation: 'summary',
        sections: [{ text: 'Summary two' }]
      }),
      inFirstProcess('thinking-2', 'reasoning', {
        representation: 'visible_thinking',
        sections: [{ text: 'Thinking two' }]
      }),
      inFirstProcess('file-2', 'file_change', {
        changes: [{ path: 'src/two.ts', change: 'ADDED' }]
      }),
      tool('other-process-1', secondProcess),
      tool('other-process-2', secondProcess),
      tool('unassigned-1'),
      tool('unassigned-2')
    ]);

    expect(displayItems.map(({ id, type }) => [id, type])).toEqual([
      ['tool-1', 'tool_group'],
      ['command-1', 'command_group'],
      ['read-1', 'read_group'],
      ['fetch-1', 'tool_group'],
      ['search-1', 'tool_group'],
      ['summary-1', 'reasoning_group'],
      ['file-1', 'file_change_group'],
      ['other-process-1', 'tool_group'],
      ['unassigned-1', 'tool_group'],
      ['unassigned-2', 'tool_group']
    ]);
    expect(
      displayItems.map((entry) => ('items' in entry ? entry.items.map(({ id }) => id) : [entry.id]))
    ).toEqual([
      ['tool-1', 'tool-2'],
      ['command-1', 'command-2'],
      ['read-1', 'read-2'],
      ['fetch-1', 'fetch-2'],
      ['search-1', 'search-2'],
      ['summary-1', 'thinking-1', 'summary-2', 'thinking-2'],
      ['file-1', 'file-2'],
      ['other-process-1', 'other-process-2'],
      ['unassigned-1'],
      ['unassigned-2']
    ]);
    expect(displayItems.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
      {
        text: 'Summary one\n\nThinking one\n\nSummary two\n\nThinking two',
        preview: { id: 'summary-2', text: 'Summary two', representation: 'summary' }
      }
    ]);
  });
  it.each([
    ['reasoning', 'reasoning', { sections: [{ text: 'Inspect fixtures' }] }],
    ['command', 'command_execution', { command: 'verify' }],
    ['tool', 'tool_call', { toolName: 'inspect' }],
    ['read', 'tool_call', { toolPresentation: { kind: 'READ', paths: ['src/main.ts'] } }],
    ['web search', 'tool_call', { toolPresentation: { kind: 'WEB_SEARCH' } }],
    ['web fetch', 'tool_call', { toolPresentation: { kind: 'WEB_FETCH' } }],
    ['subagent', 'tool_call', { subagentOperation: 'STATUS', subagentId: 'child-1' }],
    ['file change', 'file_change', { changes: [{ path: 'src/main.ts', change: 'MODIFIED' }] }]
  ])('keeps %s aggregation across an in-process Compact marker', (_category, kind, payload) => {
    const processGroup = { id: 'process-compact' };
    const before = item('before', kind, payload, 'COMPLETED', processGroup);
    const marker = item(
      'marker',
      'context_compaction',
      { phase: 'COMPLETED', trigger: 'AUTOMATIC', summary: null },
      'COMPLETED',
      processGroup
    );
    const after = item('after', kind, payload, 'IN_PROGRESS', processGroup);
    const initial = conversationDisplayItems([before, marker]);
    const appended = conversationDisplayItems([before, marker, after]);

    expect(initial.map((entry) => entry.id)).toEqual(['before', 'marker']);
    expect(appended.map((entry) => entry.id)).toEqual(['marker', 'before']);
    expect(appended[0]).toEqual({ type: 'item', id: 'marker', item: marker });
    expect(appended[1]).toMatchObject({ id: initial[0]!.id, items: [before, after] });

    const { processGroup: _processGroup, ...unassignedMarker } = marker;
    expect(
      conversationDisplayItems([before, unassignedMarker, after]).map((entry) => entry.id)
    ).toEqual(['before', 'marker', 'after']);
    const nextProcess = { ...after, processGroup: { id: 'next-process' } };
    expect(
      conversationDisplayItems([before, marker, nextProcess]).map((entry) => entry.id)
    ).toEqual(['before', 'marker', 'after']);
  });
  it('does not hide permission stops at category boundaries', () => {
    const processGroup = { id: 'command-boundaries' };
    const command = (id: string) =>
      item(
        id,
        'command_execution',
        { command: 'pwd', cwd: null, exitCode: null, durationMs: null },
        'COMPLETED',
        processGroup
      );
    const source = {
      sessionId: 'session',
      executionId: 'execution',
      callId: 'call',
      toolName: 'run_command'
    };
    const reason = 'Confirmation required';
    const stop: ConversationItem = {
      ...command('permission-stop'),
      status: 'DECLINED',
      permissionStop: { action: 'ask', reason, source }
    };
    const approval = item(
      'approval',
      'approval_request',
      {
        approvalId: 'approval',
        approvalStatus: 'PENDING',
        expiresAt: 1000,
        approval: { toolName: source.toolName, reason, input: { command: 'pwd' }, source }
      },
      'PENDING',
      processGroup
    );
    for (const boundary of [stop, approval]) {
      expect(
        conversationDisplayItems([command('before'), boundary, command('after')])
      ).toMatchObject([
        { type: 'command_group', id: 'before' },
        { type: 'item', item: boundary },
        { type: 'command_group', id: 'after' }
      ]);
    }
  });
  it('moves an interleaved group to its latest record without moving on content or status updates', () => {
    const processGroup = { id: 'process-order' } as const;
    const records = [
      item('command-1', 'command_execution', { command: 'one' }, 'IN_PROGRESS', processGroup),
      item(
        'thinking-1',
        'reasoning',
        { representation: 'visible_thinking', sections: [{ text: 'One' }] },
        'IN_PROGRESS',
        processGroup
      ),
      item('command-2', 'command_execution', { command: 'two' }, 'IN_PROGRESS', processGroup),
      item(
        'file-1',
        'file_change',
        { changes: [{ path: 'a.ts', change: 'MODIFIED' }] },
        'COMPLETED',
        processGroup
      ),
      item(
        'thinking-2',
        'reasoning',
        { representation: 'summary', sections: [{ text: 'Two' }] },
        'IN_PROGRESS',
        processGroup
      )
    ];
    expect(conversationDisplayItems(records.slice(0, 3)).map(({ id }) => id)).toEqual([
      'thinking-1',
      'command-1'
    ]);
    const afterSummary = conversationDisplayItems(records);
    expect(afterSummary.map(({ id }) => id)).toEqual(['command-1', 'file-1', 'thinking-1']);
    expect(afterSummary.at(-1)).toMatchObject({
      id: 'thinking-1',
      items: [{ id: 'thinking-1' }, { id: 'thinking-2' }],
      preview: { id: 'thinking-2', representation: 'summary', text: 'Two' }
    });
    records.push(
      item('command-3', 'command_execution', { command: 'three' }, 'COMPLETED', processGroup)
    );
    const latest = conversationDisplayItems(records);
    expect(latest.map(({ id }) => id)).toEqual(['file-1', 'thinking-1', 'command-1']);
    expect(latest.at(-1)).toMatchObject({
      id: 'command-1',
      items: [{ id: 'command-1' }, { id: 'command-2' }, { id: 'command-3' }]
    });
    const updated = records.map((record) =>
      record.id === 'file-1'
        ? { ...record, status: 'FAILED', payload: { changes: [{ path: 'b.ts', change: 'ADDED' }] } }
        : record
    );
    expect(conversationDisplayItems(updated).map(({ id }) => id)).toEqual(
      latest.map(({ id }) => id)
    );
  });
});
