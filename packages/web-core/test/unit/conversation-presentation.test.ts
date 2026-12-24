import { serializeComposerTag } from '@myagentroam/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  conversationDisplayItems,
  conversationCommandSummary,
  conversationGroupPreview,
  conversationErrorCodeVisible,
  conversationErrorPresentation,
  conversationFileChangeEntries,
  conversationToolEntries,
  conversationReadFileCount,
  conversationItemDetail,
  conversationItemLabel,
  conversationItemText,
  subagentOperationText,
  taskListItems,
  reasoningPreview,
  approvalDetail,
  approvalReason,
  permissionStopDetail
} from '../../src/util/conversation-presentation';
import { activePlanContinuation } from '../../src/util/conversation-domain';
import type { ConversationItem } from '../../src/model/workbench';
import { conversationUiEnUS, conversationUiZhCN } from '../../src/i18n/conversation-ui';
import { localePreferenceService, translate } from '../../src/service/locale-preference-service';
import { contextUsageAfterCompaction } from '../../src/service/conversation-state-service';
import { ApiError } from '../../src/util/api-error';
import { errorMessage } from '../../src/util/error-presentation';

function item(
  id: string,
  kind: string,
  payload: unknown = {},
  status: ConversationItem['status'] = 'COMPLETED',
  processGroup?: ConversationItem['processGroup']
): ConversationItem {
  const itemPayload =
    kind === 'reasoning' &&
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload)
      ? { representation: 'unspecified', ...payload }
      : payload;
  return {
    id,
    kind,
    status,
    payload: itemPayload,
    ...(processGroup === undefined ? {} : { processGroup })
  };
}

const originalLocale = localePreferenceService().locale.value;
afterEach(() => localePreferenceService().setLocale(originalLocale));
const zhPresentation = conversationUiZhCN.presentation;
const enPresentation = conversationUiEnUS.presentation;
const zhGeneratedPresentation = conversationUiZhCN.generated.conversationPresentation;
const enGeneratedPresentation = conversationUiEnUS.generated.conversationPresentation;
const zhNodeMessages = conversationUiZhCN.nodeMessages;
const zhDomain = conversationUiZhCN.generated.conversationDomain;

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
  beforeEach(() => localePreferenceService().setLocale('zh-CN'));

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
  ])('keeps %s aggregation across an in-process task list', (_category, kind, payload) => {
    const processGroup = { id: 'process-todo' };
    const before = item('before', kind, payload, 'COMPLETED', processGroup);
    const tasks = item(
      'tasks',
      'todo_list',
      { items: [{ text: 'Verify fixtures', status: 'IN_PROGRESS' }] },
      'COMPLETED',
      processGroup
    );
    const after = item('after', kind, payload, 'IN_PROGRESS', processGroup);
    const initial = conversationDisplayItems([before, tasks]);
    const appended = conversationDisplayItems([before, tasks, after]);

    expect(initial.map((entry) => entry.id)).toEqual(['before', 'tasks']);
    expect(appended.map((entry) => entry.id)).toEqual(['tasks', 'before']);
    expect(appended[0]).toEqual({ type: 'item', id: 'tasks', item: tasks });
    expect(appended[1]).toMatchObject({ id: initial[0]!.id, items: [before, after] });

    const { processGroup: _processGroup, ...unassignedTasks } = tasks;
    expect(
      conversationDisplayItems([before, unassignedTasks, after]).map((entry) => entry.id)
    ).toEqual(['before', 'tasks', 'after']);
    const nextProcess = { ...after, processGroup: { id: 'next-process' } };
    expect(conversationDisplayItems([before, tasks, nextProcess]).map((entry) => entry.id)).toEqual(
      ['before', 'tasks', 'after']
    );
  });

  it('shows only the latest task snapshot at its own position without mutating records', () => {
    const processGroup = { id: 'task-snapshots' };
    const records = [
      item('command-1', 'command_execution', { command: 'inspect' }, 'COMPLETED', processGroup),
      item(
        'tasks-1',
        'todo_list',
        { items: [{ text: 'Inspect', status: 'PENDING' }] },
        'COMPLETED',
        processGroup
      ),
      item('command-2', 'command_execution', { command: 'verify' }, 'COMPLETED', processGroup),
      item(
        'tasks-2',
        'todo_list',
        { items: [{ text: 'Verify', status: 'COMPLETED' }] },
        'COMPLETED',
        processGroup
      )
    ];
    const original = structuredClone(records);
    const projected = conversationDisplayItems(records);
    expect(projected.map(({ id }) => id)).toEqual(['command-1', 'tasks-2']);
    expect(projected[0]).toMatchObject({ items: [records[0], records[2]] });
    expect(projected[1]).toEqual({ type: 'item', id: 'tasks-2', item: records[3] });
    expect(records).toEqual(original);
    expect(conversationDisplayItems(records.slice(0, 2)).map(({ id }) => id)).toEqual([
      'command-1',
      'tasks-1'
    ]);
    const cleared = item('tasks-3', 'todo_list', { items: [] }, 'COMPLETED', processGroup);
    expect(conversationDisplayItems([...records, cleared]).map(({ id }) => id)).toEqual([
      'command-1',
      'tasks-3'
    ]);
    expect(conversationDisplayItems([...records, cleared]).at(-1)).toEqual({
      type: 'item',
      id: 'tasks-3',
      item: cleared
    });
  });

  it('keeps task snapshots separate across processes and unassigned records', () => {
    const tasks = (id: string, group?: string) =>
      item(id, 'todo_list', { items: [] }, 'COMPLETED', group ? { id: group } : undefined);
    expect(
      conversationDisplayItems([
        tasks('first-old', 'first'),
        tasks('first-latest', 'first'),
        tasks('second-old', 'second'),
        tasks('second-latest', 'second'),
        tasks('unassigned-1'),
        tasks('unassigned-2')
      ]).map(({ id }) => id)
    ).toEqual(['first-latest', 'second-latest', 'unassigned-1', 'unassigned-2']);
  });

  it('does not hide permission stops or reset task snapshots at category boundaries', () => {
    const processGroup = { id: 'task-boundaries' };
    const tasks = (id: string) => item(id, 'todo_list', { items: [] }, 'COMPLETED', processGroup);
    const stop: ConversationItem = {
      ...tasks('permission-stop'),
      permissionStop: {
        action: 'ask',
        reason: 'Confirmation required',
        source: {
          sessionId: 'session',
          executionId: 'execution',
          callId: 'call',
          toolName: 'todo_write'
        }
      }
    };
    const approval = item('approval', 'approval_request', {}, 'COMPLETED', processGroup);
    expect(
      conversationDisplayItems([tasks('old'), stop, approval, tasks('latest')]).map(({ id }) => id)
    ).toEqual(['permission-stop', 'approval', 'latest']);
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

  it('keeps command and read aggregation stable across different parents', () => {
    const processGroup = { id: 'process-derived' } as const;
    const command = (id: string) =>
      item(id, 'command_execution', { command: id }, 'COMPLETED', processGroup);
    const derivedRead = (id: string, parentItemId: string) => ({
      ...item(
        id,
        'tool_call',
        { toolName: 'read', toolPresentation: { kind: 'READ', paths: [id] } },
        'COMPLETED',
        processGroup
      ),
      parentItemId
    });
    const roots = [{ ...command('cell-1'), parentItemId: null }, command('cell-2')];
    const records = [roots[0]!, derivedRead('read-1', 'cell-1'), roots[1]!];
    for (const items of [
      roots,
      records,
      [...records, derivedRead('read-2', 'cell-2'), command('cell-3')]
    ]) {
      const projected = conversationDisplayItems(items);
      const commands = projected.filter((entry) => entry.type === 'command_group');
      expect(commands).toHaveLength(1);
      expect(commands[0]?.id).toBe('cell-1');
      expect(commands[0]?.items.map(({ id }) => id)).toEqual(
        items.filter(({ kind }) => kind === 'command_execution').map(({ id }) => id)
      );
      const reads = projected.filter((entry) => entry.type === 'read_group');
      expect(reads.map(({ items }) => items.map(({ parentItemId }) => parentItemId))).toEqual(
        items.some(({ kind }) => kind === 'tool_call')
          ? [items.filter(({ kind }) => kind === 'tool_call').map((record) => record.parentItemId)]
          : []
      );
      expect(
        projected.flatMap((entry) => ('items' in entry ? entry.items : [entry.item]))
      ).toHaveLength(items.length);
    }
  });

  it.each(['SKILL', 'WEB_SEARCH', 'WEB_FETCH', 'SLEEP'])(
    'projects %s calls without splitting process reasoning and commands',
    (kind) => {
      const processGroup = { id: 'process-independent-calls' };
      for (const status of ['IN_PROGRESS', 'COMPLETED', 'FAILED'] as const) {
        const records = [
          item(
            'reasoning-1',
            'reasoning',
            { sections: [{ text: 'Before call' }] },
            'COMPLETED',
            processGroup
          ),
          item('command-1', 'command_execution', { command: 'first' }, 'COMPLETED', processGroup),
          item(
            'call-1',
            'tool_call',
            { toolName: 'external', toolPresentation: { kind } },
            'COMPLETED',
            processGroup
          ),
          item(
            'reasoning-2',
            'reasoning',
            { sections: [{ text: 'After call' }] },
            status,
            processGroup
          ),
          item('command-2', 'command_execution', { command: 'second' }, status, processGroup),
          item(
            'call-2',
            'tool_call',
            { toolName: 'external', toolPresentation: { kind } },
            status,
            processGroup
          )
        ];
        const display = conversationDisplayItems(records);
        if (kind !== 'SLEEP') {
          expect(display.map(({ id }) => id)).toEqual(['reasoning-1', 'command-1', 'call-1']);
          expect(display[2]).toMatchObject({
            ...(kind === 'SKILL' ? { type: 'skill_group' } : { type: 'tool_group', webKind: kind }),
            items: [records[2], records[5]]
          });
        } else {
          expect(display.map(({ id }) => id)).toEqual([
            'call-1',
            'reasoning-1',
            'command-1',
            'call-2'
          ]);
          expect(display.filter((entry) => entry.type === 'item')).toMatchObject([
            { id: 'call-1', item: records[2] },
            { id: 'call-2', item: records[5] }
          ]);
        }
        expect(display.filter((entry) => entry.type === 'reasoning_group')).toMatchObject([
          {
            id: 'reasoning-1',
            text: 'Before call\n\nAfter call',
            items: [{ id: 'reasoning-1' }, { id: 'reasoning-2' }]
          }
        ]);
        expect(display.filter((entry) => entry.type === 'command_group')).toMatchObject([
          { id: 'command-1', items: [{ id: 'command-1' }, { id: 'command-2' }] }
        ]);
      }
    }
  );

  it.each(['START', 'STATUS', 'WAIT', 'CANCEL', 'MESSAGE', 'RESUME'])(
    'aggregates same-agent %s calls without splitting other process categories',
    (operation) => {
      const processGroup = { id: 'process-subagent-interleaving' };
      const categories = [
        ['reasoning', 'reasoning', { sections: [{ text: 'Thinking' }] }],
        ['command', 'command_execution', { command: 'pwd' }],
        ['read', 'tool_call', { toolPresentation: { kind: 'READ', paths: ['file.ts'] } }],
        ['tool', 'tool_call', { toolName: 'custom' }],
        ['change', 'file_change', { changes: [{ path: 'file.ts', change: 'MODIFIED' }] }]
      ] as const;
      for (const status of ['IN_PROGRESS', 'COMPLETED', 'FAILED'] as const) {
        const members = (suffix: string) =>
          categories.map(([id, kind, payload]) =>
            item(`${id}-${suffix}`, kind, payload, status, processGroup)
          );
        const call = (id: string) =>
          item(
            id,
            'tool_call',
            {
              subagentOperation: operation === 'WAIT' ? 'STATUS' : operation,
              subagentWait: operation === 'WAIT',
              subagentId: 'same-child',
              title: 'Same task'
            },
            status,
            processGroup
          );
        const records = [...members('first'), call('call-1'), ...members('last'), call('call-2')];
        const original = structuredClone(records);
        const display = conversationDisplayItems(records);
        expect(display.map(({ id }) => id)).toEqual([
          ...categories.map(([id]) => `${id}-first`),
          'call-1'
        ]);
        for (const [id] of categories) {
          expect(display.find((entry) => entry.id === `${id}-first`)).toMatchObject({
            items: [{ id: `${id}-first` }, { id: `${id}-last` }]
          });
        }
        expect(display.filter((entry) => entry.type === 'subagent_group')).toMatchObject([
          {
            id: 'call-1',
            items: [
              { id: 'call-1', status },
              { id: 'call-2', status }
            ]
          }
        ]);
        expect(records).toEqual(original);
      }
    }
  );

  it('does not aggregate ordinary tools across special card or permission boundaries', () => {
    const processGroup = { id: 'process-boundaries' } as const;
    const permissionStop = {
      ...item('permission-stop', 'tool_call', { toolName: 'write' }, 'COMPLETED', processGroup),
      permissionStop: {
        action: 'ask' as const,
        reason: 'Confirm target.',
        source: {
          sessionId: 'session',
          executionId: 'execution',
          callId: 'call',
          toolName: 'write'
        }
      }
    };
    const boundaries = [
      {
        item: item(
          'image-card',
          'tool_call',
          {
            toolCategory: 'IMAGE_GENERATION',
            attachments: [
              { name: 'generated.png', mime: 'image/png', runId: 'run-1', imageIndex: 0 }
            ]
          },
          'COMPLETED',
          processGroup
        ),
        type: 'image_generation'
      },
      { item: permissionStop, type: 'item' },
      {
        item: { ...permissionStop, payload: { subagentOperation: 'START', subagentId: 'child' } },
        type: 'item'
      }
    ];

    for (const { item: boundary, type } of boundaries) {
      const displayItems = conversationDisplayItems([
        item('before', 'tool_call', { toolName: 'read' }, 'COMPLETED', processGroup),
        boundary,
        item('after', 'tool_call', { toolName: 'write' }, 'COMPLETED', processGroup)
      ]);
      expect(displayItems.map(({ id, type: displayType }) => [id, displayType])).toEqual([
        ['before', 'tool_group'],
        [boundary.id, type],
        ['after', 'tool_group']
      ]);
      expect(
        displayItems
          .filter((entry) => entry.type === 'tool_group')
          .map((entry) => (entry.type === 'tool_group' ? entry.items.map(({ id }) => id) : []))
      ).toEqual([['before'], ['after']]);
    }
  });

  it('keeps ordinary tools separate and preserves subagent and other item boundaries', () => {
    const ordinaryTool = (id: string) =>
      item(id, 'tool_call', { namespace: 'codex', toolName: 'read', title: 'read' });
    const displayItems = conversationDisplayItems([
      ordinaryTool('tool-1'),
      item('reasoning-1', 'reasoning', { sections: [{ text: 'Keep reading' }] }),
      ordinaryTool('tool-2'),
      item('reasoning-2', 'reasoning', { sections: [{ text: 'Keep checking' }] }),
      ordinaryTool('tool-3'),
      item('subagent', 'tool_call', {
        namespace: 'collaboration',
        toolName: 'spawn_agent',
        title: 'Inspect the implementation',
        subagentOperation: 'START',
        subagentId: null
      }),
      ordinaryTool('tool-4'),
      item('plan', 'plan', { explanation: 'Next step' }),
      ordinaryTool('tool-5')
    ]);

    expect(displayItems.map((displayItem) => displayItem.id)).toEqual([
      'tool-1',
      'reasoning-1',
      'tool-2',
      'reasoning-2',
      'tool-3',
      'subagent',
      'tool-4',
      'plan',
      'tool-5'
    ]);
    expect(
      displayItems
        .filter((displayItem) => displayItem.type === 'tool_group')
        .map((displayItem) => (displayItem.type === 'tool_group' ? displayItem.items.length : 0))
    ).toEqual([1, 1, 1, 1, 1]);
    expect(displayItems.find((displayItem) => displayItem.id === 'subagent')).toMatchObject({
      type: 'subagent_group',
      items: [{ id: 'subagent' }]
    });
  });

  it('keeps image-generation records distinct from ordinary tool records', () => {
    const displayItems = conversationDisplayItems([
      item('tool-1', 'tool_call', {
        namespace: 'workspace',
        toolName: 'read',
        title: 'read'
      }),
      item('image', 'tool_call', {
        namespace: 'media',
        toolName: 'generate',
        title: 'generate',
        toolCategory: 'IMAGE_GENERATION',
        attachments: [
          {
            name: 'generated.png',
            mime: 'image/png',
            runId: 'native-history:session-1',
            imageIndex: 0
          }
        ]
      }),
      item('tool-2', 'tool_call', {
        namespace: 'workspace',
        toolName: 'write',
        title: 'write'
      })
    ]);

    expect(displayItems.map((displayItem) => displayItem.id)).toEqual([
      'tool-1',
      'image',
      'tool-2'
    ]);
    expect(displayItems.map((displayItem) => displayItem.type)).toEqual([
      'tool_group',
      'image_generation',
      'tool_group'
    ]);
    expect(displayItems[0]).toMatchObject({
      type: 'tool_group',
      id: 'tool-1',
      items: [{ id: 'tool-1' }]
    });
    expect(displayItems[0]).toMatchObject({
      type: 'tool_group',
      items: [{ id: 'tool-1' }]
    });
    expect(displayItems[1]).toMatchObject({
      type: 'image_generation',
      item: { id: 'image' }
    });
    expect(displayItems[2]).toMatchObject({
      type: 'tool_group',
      items: [{ id: 'tool-2' }]
    });
    const imageGeneration = displayItems[1];
    expect(
      conversationItemLabel(
        'tool_call',
        imageGeneration?.type === 'image_generation' ? imageGeneration.item.payload : undefined
      )
    ).toBe(zhPresentation.imageGeneration);

    localePreferenceService().setLocale('en-US');
    expect(
      conversationItemLabel(
        'tool_call',
        imageGeneration?.type === 'image_generation' ? imageGeneration.item.payload : undefined
      )
    ).toBe(enPresentation.imageGeneration);
  });

  it('Do not classify an ordinary tool as image generation just because it returns an image', () => {
    const [displayItem] = conversationDisplayItems([
      item('view-image', 'tool_call', {
        namespace: 'workspace',
        toolName: 'view_image',
        title: 'view_image',
        attachments: [
          {
            name: 'screenshot.png',
            mime: 'image/png',
            runId: 'run-1',
            imageIndex: 0
          }
        ]
      })
    ]);

    expect(displayItem).toMatchObject({
      type: 'tool_group',
      items: [{ id: 'view-image' }]
    });
    expect(
      conversationItemLabel('tool_call', {
        toolCategory: 'IMAGE_GENERATION'
      })
    ).toBe(zhPresentation.imageGeneration);
  });

  it('Show a dedicated image-generation card and running status before an attachment exists', () => {
    const [displayItem] = conversationDisplayItems([
      item(
        'image-running',
        'tool_call',
        {
          namespace: 'media',
          toolName: 'generate',
          title: 'generate',
          toolCategory: 'IMAGE_GENERATION'
        },
        'IN_PROGRESS'
      )
    ]);

    expect(displayItem).toMatchObject({
      type: 'image_generation',
      item: { id: 'image-running' }
    });
    expect(
      conversationItemText(
        'tool_call',
        displayItem?.type === 'image_generation' ? displayItem.item.payload : undefined,
        'IN_PROGRESS'
      )
    ).toBe(zhNodeMessages.generatingImage);
  });

  it('preserves file names, statuses, and order for file changes', () => {
    const entries = conversationFileChangeEntries([
      item('change-1', 'file_change', {
        changes: [{ path: 'src/a.ts', change: 'MODIFIED' }]
      }),
      item('change-2', 'file_change', {
        changes: [
          { path: 'src/b.ts', change: 'ADDED' },
          { path: 'src/c.ts', change: 'DELETED' }
        ]
      })
    ]);

    expect(entries).toEqual([
      { path: 'src/a.ts', change: 'MODIFIED', status: zhPresentation.fileChangeModified },
      { path: 'src/b.ts', change: 'ADDED', status: zhPresentation.fileChangeAdded },
      { path: 'src/c.ts', change: 'DELETED', status: zhPresentation.fileChangeDeleted }
    ]);

    localePreferenceService().setLocale('en-US');
    expect(
      conversationFileChangeEntries([
        item('change-en', 'file_change', {
          changes: [{ path: 'src/a.ts', change: 'MODIFIED' }]
        })
      ])
    ).toEqual([{ path: 'src/a.ts', change: 'MODIFIED', status: 'Modified' }]);
  });

  it('Retain a displayable command record when only its output is available', () => {
    expect(conversationItemText('command_execution', { outputPreview: 'Command output' })).toBe(
      zhGeneratedPresentation.commandExecution
    );
  });

  it('keeps public reasoning text and identity independent of Item status', () => {
    expect(conversationItemLabel('reasoning')).toBe(zhGeneratedPresentation.reasoning);
    const inProgress = item(
      'reasoning-running',
      'reasoning',
      {
        representation: 'summary',
        sections: [{ text: 'The public check is continuing.' }]
      },
      'IN_PROGRESS'
    );
    const completed = item(
      'reasoning-completed',
      'reasoning',
      {
        representation: 'visible_thinking',
        sections: [{ text: 'The public check is complete.' }]
      },
      'COMPLETED'
    );
    expect(conversationDisplayItems([inProgress, completed])).toMatchObject([
      {
        type: 'reasoning_group',
        id: 'reasoning-running',
        text: 'The public check is continuing.',
        items: [{ id: 'reasoning-running', status: 'IN_PROGRESS' }]
      },
      {
        type: 'reasoning_group',
        id: 'reasoning-completed',
        text: 'The public check is complete.',
        items: [{ id: 'reasoning-completed', status: 'COMPLETED' }]
      }
    ]);
  });

  it('Uses the item status for context-compaction labels', () => {
    expect(conversationItemLabel('context_compaction')).toBe('上下文压缩');
    expect(conversationItemText('context_compaction', { phase: 'STARTED' }, 'IN_PROGRESS')).toBe(
      '整理中'
    );
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'STARTED', mode: 'BACKGROUND', stage: 'GENERATING' },
        'IN_PROGRESS'
      )
    ).toBe('');
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'STARTED', mode: 'BACKGROUND', stage: 'READY' },
        'IN_PROGRESS'
      )
    ).toBe('');
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'STARTED', mode: 'BACKGROUND', stage: 'WAITING' },
        'IN_PROGRESS'
      )
    ).toBe(zhGeneratedPresentation.contextCompactionRunning);
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'COMPLETED', mode: 'BACKGROUND' },
        'COMPLETED'
      )
    ).toBe('上下文已压缩');
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'COMPLETED', summaryCode: 'CONTEXT_COMPACTED' },
        'COMPLETED'
      )
    ).toBe(zhNodeMessages.contextCompacted);
    expect(conversationItemText('context_compaction', { phase: 'STARTED' }, 'CANCELLED')).toBe(
      zhGeneratedPresentation.stopped
    );
    expect(conversationItemText('context_compaction', { phase: 'STARTED' }, 'INTERRUPTED')).toBe(
      zhGeneratedPresentation.stopped
    );
    expect(conversationItemText('context_compaction', { phase: 'STARTED' }, 'FAILED')).toBe(
      zhGeneratedPresentation.failed
    );
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'STARTED', code: 'MAR_AGENT_COMPACT_FAILED' },
        'FAILED'
      )
    ).toBe(zhGeneratedPresentation.contextCompactionFailed);
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'STARTED', code: 'MAR_AGENT_COMPACT_CANCELLED' },
        'CANCELLED'
      )
    ).toBe(zhGeneratedPresentation.contextCompactionCancelled);
    localePreferenceService().setLocale('en-US');
    expect(conversationItemLabel('context_compaction')).toBe('Context compaction');
    expect(conversationItemText('context_compaction', { phase: 'STARTED' }, 'IN_PROGRESS')).toBe(
      'Compacting'
    );
    expect(
      conversationItemText(
        'context_compaction',
        { phase: 'STARTED', mode: 'BACKGROUND', stage: 'WAITING' },
        'IN_PROGRESS'
      )
    ).toBe(enGeneratedPresentation.contextCompactionRunning);
  });

  it('does not present a candidate as compaction when only its generic status was completed', () => {
    const payload = { phase: 'STARTED', mode: 'BACKGROUND', stage: 'READY' };
    const usage = { model: 'coding', usedTokens: 18_000, maxTokens: 200_000, percentage: 9 };
    expect(conversationItemText('context_compaction', payload, 'COMPLETED')).toBe('');
    expect(
      contextUsageAfterCompaction(
        { kind: 'context_compaction', status: 'COMPLETED', payload },
        usage
      )
    ).toBe(usage);
  });

  it('treats retained post-compaction context usage as unknown but preserves the empty reset baseline', () => {
    const previous = { model: 'coding', usedTokens: 18_000, maxTokens: 200_000, percentage: 9 };
    const zero = { model: 'coding', usedTokens: 0, maxTokens: 200_000, percentage: 0 };
    expect(
      contextUsageAfterCompaction(
        { kind: 'context_compaction', status: 'COMPLETED', payload: { retainedContext: false } },
        { ...previous, gcCount: 3, gcReclaimedTokens: 12345 }
      )
    ).toEqual({ ...zero, gcCount: 0, gcReclaimedTokens: 0 });
    expect(
      contextUsageAfterCompaction(
        { kind: 'context_compaction', status: 'COMPLETED', payload: { retainedContext: false } },
        { ...previous, gcCount: 3 }
      )
    ).toEqual({ ...zero, gcCount: 0, gcReclaimedTokens: 0 });
    for (const status of ['IN_PROGRESS', 'FAILED', 'CANCELLED']) {
      const usage = { ...previous, gcCount: 3, gcReclaimedTokens: 12345 };
      expect(
        contextUsageAfterCompaction({ kind: 'context_compaction', status, payload: {} }, usage)
      ).toBe(usage);
    }
    expect(
      contextUsageAfterCompaction(
        { kind: 'context_compaction', status: 'COMPLETED', payload: { retainedContext: true } },
        previous
      )
    ).toBeNull();
    expect(
      contextUsageAfterCompaction(
        { kind: 'context_compaction', status: 'COMPLETED', payload: { retainedContext: false } },
        previous
      )
    ).toEqual(zero);
    expect(
      contextUsageAfterCompaction(
        { kind: 'context_compaction', status: 'IN_PROGRESS', payload: { retainedContext: true } },
        previous
      )
    ).toBe(previous);
    expect(
      contextUsageAfterCompaction(
        { kind: 'context_compaction', status: 'COMPLETED', payload: { phase: 'COMPLETED' } },
        previous
      )
    ).toEqual(zero);
  });

  it('Do not create expandable content for empty context compaction, plans, or file changes', () => {
    const compacted = item('compaction', 'context_compaction', {
      phase: 'COMPLETED',
      summaryCode: 'CONTEXT_COMPACTED'
    });
    expect(conversationItemDetail(compacted.kind, compacted.payload)).toBe('');
    expect(conversationItemText(compacted.kind, compacted.payload)).toBe(
      zhNodeMessages.contextCompacted
    );

    const emptyPlan = item('plan', 'plan');
    expect(conversationItemText(emptyPlan.kind, emptyPlan.payload)).toBe('');

    expect(conversationFileChangeEntries([item('change', 'file_change')])).toEqual([]);
  });

  it('Keep extra details available for otherwise ordinary items', () => {
    expect(
      conversationItemDetail('context_compaction', {
        summaryCode: 'CONTEXT_COMPACTED',
        reason: 'Context compressed'
      })
    ).toBe('Context compressed');
  });

  it('hides empty public reasoning without changing its identity or underlying items', () => {
    const empty = item('empty', 'reasoning', { sections: [{ text: '  ' }] });
    const reply = item('reply', 'assistant_message', { text: 'Reply' });
    const source = [empty, reply];
    const original = structuredClone(source);
    expect(conversationDisplayItems(source).map((value) => value.id)).toEqual(['reply']);
    expect(source).toEqual(original);

    const restored = { ...empty, payload: { sections: [{ text: 'Public thought' }] } };
    expect(conversationDisplayItems([restored, reply])[0]).toMatchObject({
      type: 'reasoning_group',
      id: empty.id,
      items: [{ id: empty.id }],
      text: 'Public thought'
    });

    const continuation = item('continuation', 'reasoning', {
      sections: [{ text: 'Continued public thought' }]
    });
    expect(conversationDisplayItems([empty, continuation])).toMatchObject([
      {
        type: 'reasoning_group',
        id: 'continuation',
        items: [{ id: 'continuation' }],
        text: 'Continued public thought'
      }
    ]);
  });

  it('keeps long punctuation-heavy thinking responsive without truncating it', () => {
    const text = `${'.'.repeat(64 * 1024)}x`;
    const started = performance.now();
    const preview = reasoningPreview(text, 'visible_thinking');
    const elapsed = performance.now() - started;
    expect(preview).toBe(text);
    // A broad ceiling catches multi-second backtracking, not normal machine variance.
    expect(elapsed).toBeLessThan(1000);
  });

  it.each([
    ['Inspect `a,b.c` first. Then continue', 'Inspect `a,b.c` first'],
    ['Inspect ``a`b,c`` first: next', 'Inspect ``a`b,c`` first'],
    ['Inspect `unfinished, next', 'Inspect `unfinished'],
    ['Check https://example.com/a.b?q=x,y. Then continue', 'Check https://example.com/a.b?q=x,y'],
    ['Check ../src/file.ts and v1.2.3. Next', 'Check ../src/file.ts and v1.2.3'],
    ['Wait... Next', 'Wait'],
    ['Wait...x, next', 'Wait...x'],
    ['检查实现，然后继续', '检查实现'],
    [', keep the original line', ', keep the original line']
  ])('preserves thinking clause boundaries for %s', (text, expected) => {
    expect(reasoningPreview(text, 'visible_thinking')).toBe(expected);
    expect(reasoningPreview(text, 'unspecified')).toBe(expected);
  });

  it('handles long unmatched code delimiters without repeated suffix searches', () => {
    const text = `${'`'.repeat(64 * 1024)}x, next`;
    const started = performance.now();
    expect(reasoningPreview(text)).toBe(text.slice(0, text.indexOf(',')));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(reasoningPreview('Inspect ``a`b,c`` then, next')).toBe('Inspect ``a`b,c`` then');
  });

  it('previews the first summary line and clause without a character limit', () => {
    const summaryPreview = (text: string) => reasoningPreview(text, 'summary');
    expect(summaryPreview('  First\nsummary  and another thought ')).toBe('First');
    expect(summaryPreview('\n\n First\t summary  \r\nFurther reasoning\r\n')).toBe('First summary');
    expect(summaryPreview('Old paragraph\r\n\r\n Latest summary\r\nFurther detail')).toBe(
      'Old paragraph'
    );
    expect(summaryPreview('  **Checking the implementation**\n\nFurther reasoning')).toBe(
      'Checking the implementation'
    );
    expect(summaryPreview('**检查实现**\n正文继续')).toBe('检查实现');
    expect(summaryPreview('** ** further reasoning')).toBe('further reasoning');
    expect(summaryPreview('**unfinished reasoning')).toBe('**unfinished reasoning');
    expect(summaryPreview('Intro **emphasis** remains')).toBe('Intro **emphasis** remains');
    expect(summaryPreview('First summary\n\nthen detailed thinking')).toBe('First summary');
    expect(
      summaryPreview('**Inspecting source and logs**\n\n**Checking service logs**\n\nMore detail')
    ).toBe('Inspecting source and logs');
    const longSummary = `${'word '.repeat(30)}following`;
    expect(summaryPreview(`${longSummary}\nHidden detail`)).toBe(longSummary);
    expect(summaryPreview(`**${longSummary}**\n\nFurther reasoning`)).toBe(longSummary);
    expect(summaryPreview('思'.repeat(81))).toBe('思'.repeat(81));
    expect(summaryPreview('🧠'.repeat(81))).toBe('🧠'.repeat(81));
    expect(summaryPreview('Narrowing the search...')).toBe('Narrowing the search');
    expect(summaryPreview('Checking the context…')).toBe('Checking the context');
    expect(summaryPreview(' ')).toBe('');
  });

  it('preserves raw output whitespace across ordinary, command, and subagent details', () => {
    const output = '  first\n\n  last\n';
    expect(
      conversationItemDetail('tool_call', { toolName: 'read', outputSummary: output })
    ).toContain(`Output:\n${output}`);
    expect(
      conversationItemDetail('tool_call', { toolName: 'read', output: { text: output } })
    ).toContain(`Output:\n${output}`);
    expect(conversationItemDetail('command_execution', { outputPreview: output })).toContain(
      `Output:\n${output}`
    );
    expect(
      conversationItemDetail('tool_call', { subagentOperation: 'STATUS', outputSummary: output })
    ).toContain(`Result:\n${output}`);
  });

  it('Prefer an ordinary tool name over its native target title', () => {
    const payload = {
      namespace: 'opencode',
      toolName: 'read',
      title: 'docs/design/PROJECT_DESIGN.md'
    };

    expect(conversationItemLabel('tool_call', payload)).toBe(zhGeneratedPresentation.tool);
    expect(conversationItemText('tool_call', payload)).toBe('read');
    expect(conversationItemDetail('tool_call', payload)).toBe(
      `${enPresentation.detail}: docs/design/PROJECT_DESIGN.md`
    );
  });

  it.each([
    ['codex', 'exec'],
    ['mar-agent', 'run_code_wait'],
    ['mar-agent', 'custom_tool']
  ])('shows %s.%s input and output using ordinary tool details', (namespace, toolName) => {
    const code =
      'const value = await tools.read({ reads: [{ path: "README.md" }] });\nout.text(value.content);';
    const input = toolName === 'run_code_wait' ? '{"cellId":"cell-1","yieldMs":1500}' : code;
    const payload = {
      namespace,
      toolName,
      title: toolName,
      inputSummary: input,
      outputSummary: '# README'
    };
    expect(conversationItemText('tool_call', payload)).toBe(toolName);
    expect(conversationItemDetail('tool_call', payload)).toContain(
      `${enPresentation.input}: ${input}`
    );
    expect(conversationItemDetail('tool_call', payload)).toContain('# README');
    localePreferenceService().setLocale('en-US');
    expect(conversationItemDetail('tool_call', payload)).toContain(
      `${enPresentation.input}: ${input}`
    );
    expect(conversationItemDetail('tool_call', payload)).toContain('# README');
  });

  it.each(['run_command_wait', 'run_code_wait'])(
    'uses the original command, code or resource identity for %s wait rows without changing their details',
    (toolName) => {
      const targetId = toolName === 'run_command_wait' ? 'p_fixture' : 'c_fixture';
      for (const locale of ['zh-CN', 'en-US'] as const) {
        localePreferenceService().setLocale(locale);
        for (const [source, preview] of [
          [
            { kind: 'SHELL', text: 'pnpm test --filter fixture', truncated: false },
            'pnpm test --filter fixture'
          ],
          [{ kind: 'SHELL', text: '  ', truncated: false }, undefined],
          [
            {
              kind: 'CODE',
              text: 'await tools.run_command({ command: "not inferred" });',
              truncated: false
            },
            'await tools.run_command({ command: "not inferred" });'
          ],
          [{ kind: 'CODE', text: ' \n ', truncated: false }, undefined],
          [
            { kind: 'CODE', text: 'await tools.agent_wait(', truncated: true },
            'await tools.agent_wait('
          ],
          [undefined, undefined]
        ] as const) {
          const payload = {
            command: 'legacy command is not a source',
            toolPresentation: {
              kind: 'EXECUTION',
              execution: {
                kind: 'CONTROL',
                toolName,
                action: 'poll',
                targetId,
                ...(source === undefined ? {} : { source })
              }
            }
          };
          const expected = `wait <${preview ?? targetId}>`;
          const record = JSON.stringify(payload);
          const detail = conversationItemDetail('command_execution', payload);
          for (const status of ['IN_PROGRESS', 'COMPLETED', 'FAILED'] as const) {
            expect(conversationItemText('command_execution', payload, status)).toBe(expected);
          }
          expect(conversationItemDetail('command_execution', payload)).toBe(detail);
          expect(JSON.stringify(payload)).toBe(record);
        }
      }
    }
  );

  it.each(['run_command_wait', 'run_code_wait'])(
    'uses the original %s tool name for write, cancel and unspecified control actions',
    (toolName) => {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        localePreferenceService().setLocale(locale);
        for (const action of ['write', 'cancel', undefined]) {
          const payload = {
            command: '',
            title: 'Command wait',
            toolPresentation: {
              kind: 'EXECUTION',
              execution: {
                kind: 'CONTROL',
                toolName,
                action,
                source: { kind: 'SHELL', text: 'original command', truncated: false }
              }
            }
          };
          expect(conversationItemText('command_execution', payload, 'IN_PROGRESS')).toBe(toolName);
          expect(
            conversationItemText(
              'command_execution',
              { ...payload, output: { blocks: [{ channel: 'STDOUT', text: 'done' }] } },
              'COMPLETED'
            )
          ).toBe(toolName);
        }
      }
    }
  );

  it('keeps a source-free wait readable without inventing an execution target', () => {
    const payload = {
      command: 'legacy command',
      toolPresentation: {
        kind: 'EXECUTION',
        execution: { kind: 'CONTROL', toolName: 'run_command_wait', action: 'poll' }
      }
    };
    expect(conversationItemText('command_execution', payload)).toBe('wait');
  });

  it('shows a normalized Code Mode command with unchanged JavaScript and output in both locales', () => {
    const code =
      'const result = await tools.read({ reads: [{ path: "README.md" }] });\nout.text(result.content);';
    const payload = { command: code, outputPreview: '# README', cwd: null, exitCode: null };
    for (const locale of ['zh-CN', 'en-US'] as const) {
      localePreferenceService().setLocale(locale);
      expect(conversationItemText('command_execution', payload)).toBe(code);
      expect(conversationItemDetail('command_execution', payload)).toContain(code);
      expect(conversationItemDetail('command_execution', payload)).toContain('# README');
      expect(
        conversationDisplayItems([item('code-cell', 'command_execution', payload)])[0]?.type
      ).toBe('command_group');
    }
  });

  it.each(['zh-CN', 'en-US'] as const)(
    'keeps the full command available in details before output arrives in %s',
    (locale) => {
      localePreferenceService().setLocale(locale);
      const command = 'printf "%s" "  Original command  "\n\n# Full command tail';
      expect(conversationItemDetail('command_execution', { command })).toContain(command);
      const outputOnly = conversationItemDetail('command_execution', { outputPreview: 'done' });
      expect(outputOnly).toContain('done');
      expect(outputOnly).not.toContain(translate('presentation.command'));
    }
  );

  it('shows hosted search input when it arrives on a running tool card', () => {
    const payload = {
      namespace: 'hosted-web',
      toolName: 'web_search',
      title: 'Web search',
      inputSummary: 'current news',
      progressLabel: 'Running'
    };
    expect(conversationItemDetail('tool_call', payload)).toContain(
      `${enPresentation.input}: current news`
    );
    localePreferenceService().setLocale('en-US');
    expect(conversationItemDetail('tool_call', payload)).toContain(
      `${enPresentation.input}: current news`
    );
  });

  it.each([
    ['mar-agent', 'agent_start'],
    ['mar-agent', 'agent_wait'],
    ['mar-agent', 'agent_cancel'],
    ['opencode', 'task'],
    ['claude-code', 'Agent'],
    ['claude-code', 'TaskOutput'],
    ['claude-code', 'TaskStop'],
    ['codex', 'spawn_agent'],
    ['codex', 'wait_agent'],
    ['codex', 'close_agent'],
    ['codex', 'resume_agent'],
    ['codex', 'send_input'],
    ['collaboration', 'spawn_agent'],
    ['collaboration', 'wait_agent'],
    ['multi_agent_v1', 'spawn_agent'],
    ['multi_agent_v2', 'interrupt_agent']
  ])('Do not infer subagent semantics from %s.%s', (namespace, toolName) => {
    const payload = { namespace, toolName, title: 'Inspect the implementation' };

    expect(conversationItemLabel('tool_call', payload)).toBe(zhGeneratedPresentation.tool);
    expect(conversationItemText('tool_call', payload)).toBe(toolName);
  });

  it('Do not mistake Claude task-list or ordinary tools for subagent tasks', () => {
    expect(
      conversationItemLabel('tool_call', {
        namespace: 'claude-code',
        toolName: 'Task',
        title: 'Task'
      })
    ).toBe(zhGeneratedPresentation.tool);
    expect(
      conversationItemLabel('tool_call', {
        namespace: 'codex',
        toolName: 'read',
        title: 'read'
      })
    ).toBe(zhGeneratedPresentation.tool);
  });

  it.each([
    ['START', 'agent_start', 'start Inspect the implementation'],
    ['STATUS', 'agent_wait', 'view Inspect the implementation'],
    ['CANCEL', 'agent_cancel', 'stop Inspect the implementation'],
    ['MESSAGE', 'send_message', 'send Inspect the implementation'],
    ['RESUME', 'resume_agent', 'resume Inspect the implementation']
  ])('Render subagent actions with shared semantics: %s', (operation, toolName, expected) => {
    const payload = {
      namespace: 'mar-agent',
      toolName,
      title: 'Inspect the implementation',
      subagentOperation: operation,
      subagentId:
        toolName === 'agent_start'
          ? null
          : toolName === 'agent_wait' || toolName === 'agent_cancel'
            ? 'task-1'
            : 'worker-1'
    };

    expect(conversationItemLabel('tool_call', payload)).toBe(zhGeneratedPresentation.subagent);
    expect(conversationItemText('tool_call', payload)).toBe(expected);
  });

  it('omits a task name when only an ID and tool-name placeholder exist', () => {
    expect(
      conversationItemText('tool_call', {
        namespace: 'mar-agent',
        toolName: 'agent_wait',
        title: 'agent_wait',
        subagentOperation: 'STATUS',
        subagentId: 'task-1'
      })
    ).toBe('view');
  });

  it('preserves each subagent operation and its explicit identity', () => {
    const call = (id: string, agentId: string | null, operation: string) =>
      item(id, 'tool_call', {
        toolName: 'control',
        title: 'Review',
        subagentId: agentId,
        subagentOperation: operation
      });
    const start = call('start', 'child-a', 'START');
    const wait = call('wait', 'child-a', 'STATUS');
    const display = conversationDisplayItems([
      start,
      call('other', 'child-b', 'START'),
      call('unknown', null, 'START'),
      call('many', null, 'STATUS'),
      wait,
      item('tool', 'tool_call', { toolName: 'read' })
    ]);
    expect(display.map(({ id }) => id)).toEqual([
      'start',
      'other',
      'unknown',
      'many',
      'wait',
      'tool'
    ]);
    expect(display[0]).toMatchObject({ type: 'subagent_group', id: 'start', items: [start] });
    expect(display[4]).toMatchObject({ type: 'subagent_group', id: 'wait', items: [wait] });
    expect(conversationItemText(start.kind, start.payload)).toBe('start Review');
    expect(
      conversationDisplayItems([start, { ...wait, status: 'FAILED' }]).map(({ id }) => id)
    ).toEqual(['start', 'wait']);
  });

  it('merges operations in the same process regardless of identity and parent', () => {
    const call = (id: string, agentId: string | null, process = 'p', parentItemId?: string) => ({
      ...item(
        id,
        'tool_call',
        {
          subagentOperation: 'MESSAGE',
          subagentId: agentId,
          title: 'Same title'
        },
        'COMPLETED',
        { id: process }
      ),
      ...(parentItemId ? { parentItemId } : {})
    });
    const first = call('first', 'a');
    const last = call('last', 'a');
    const records = [
      first,
      call('other-agent', 'b'),
      call('unknown', null),
      call('parent', 'a', 'p', 'parent-call'),
      last,
      call('next-process', 'a', 'q')
    ];
    const display = conversationDisplayItems(records);
    expect(display.map(({ id }) => id)).toEqual(['first', 'next-process']);
    expect(display[0]).toMatchObject({ items: records.slice(0, 5) });
    expect(
      conversationDisplayItems([first, item('error', 'error', {}, 'FAILED'), last]).map(
        ({ id }) => id
      )
    ).toEqual(['first', 'error', 'last']);
    expect(conversationDisplayItems([first, { ...last, status: 'FAILED' }])[0]).toMatchObject({
      id: 'first',
      items: [first, { ...last, status: 'FAILED' }]
    });
  });

  it('keeps subagent operation order across replies and compaction', () => {
    const call = (id: string) =>
      item(id, 'tool_call', { subagentOperation: 'STATUS', subagentId: 'child' });
    const display = conversationDisplayItems([
      call('a'),
      item('reply', 'assistant_message', { text: 'Progress' }),
      call('b'),
      item('compact', 'context_compaction'),
      call('c')
    ]);
    expect(display.map(({ id }) => id)).toEqual(['a', 'reply', 'b', 'compact', 'c']);
    expect(display.filter((entry) => entry.type === 'subagent_group').map(({ id }) => id)).toEqual([
      'a',
      'b',
      'c'
    ]);
  });

  it('retains explicit identity when later subagent calls provide an ID', () => {
    const start = item('start', 'tool_call', {
      toolName: 'agent_start',
      title: 'Review',
      subagentOperation: 'START',
      subagentId: null
    });
    const wait = item('wait', 'tool_call', {
      toolName: 'agent_wait',
      title: 'agent_wait',
      subagentOperation: 'STATUS',
      subagentId: 'child'
    });
    expect(conversationDisplayItems([start, wait])).toHaveLength(2);
    const identified = { ...start, payload: { ...(start.payload as object), subagentId: 'child' } };
    expect(conversationDisplayItems([identified, wait])).toMatchObject([
      { type: 'subagent_group', id: 'start', items: [identified] },
      { type: 'subagent_group', id: 'wait', items: [wait] }
    ]);
    expect(conversationItemText(identified.kind, identified.payload)).toBe('start Review');
  });

  it.each(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'] as const)(
    'keeps subagent operation text independent of %s status',
    (status) => {
      const payload = { toolName: 'agent_start', title: 'Review', subagentOperation: 'START' };
      expect(conversationItemText('tool_call', payload, status)).toBe('start Review');
    }
  );

  it('uses only explicit normalized wait semantics', () => {
    expect(subagentOperationText({ subagentOperation: 'STATUS', subagentWait: true })).toBe(
      zhPresentation.subagentOperation.WAIT
    );
    expect(subagentOperationText({ subagentOperation: 'STATUS', toolName: 'agent_wait' })).toBe(
      zhPresentation.subagentOperation.STATUS
    );
  });

  it('keeps duplicate titles and untitled targets paired with their own IDs', () => {
    const payload = {
      toolName: 'agent_wait',
      agentOperation: {
        action: 'WAIT',
        targets: [
          { agentId: 'first', title: 'Shared task' },
          { agentId: 'middle' },
          { agentId: 'last', title: 'Shared task' }
        ]
      }
    };
    expect(conversationItemText('tool_call', payload)).toBe('wait Shared task, Shared task');
    expect(conversationItemDetail('tool_call', payload)).toContain(
      'Task: Shared task\nAgent ID: first\nAgent ID: middle\nTask: Shared task\nAgent ID: last'
    );
  });

  it('keeps task previews local to each operation', () => {
    const start = item('start', 'tool_call', {
      subagentOperation: 'START',
      subagentId: 'child',
      title: 'Review',
      toolName: 'agent_start'
    });
    const wait = item('wait', 'tool_call', {
      subagentOperation: 'STATUS',
      subagentWait: true,
      subagentId: 'child',
      title: 'agent_wait',
      toolName: 'agent_wait'
    });
    expect(conversationItemText(start.kind, start.payload)).toBe('start Review');
    expect(subagentOperationText({ subagentOperation: 'STATUS', subagentWait: false })).toBe(
      zhPresentation.subagentOperation.STATUS
    );
    expect(conversationItemText(wait.kind, wait.payload, 'FAILED')).toBe('wait');
  });

  it('keeps subagent operations and ordinary tool calls independently displayed', () => {
    const displayItems = conversationDisplayItems([
      item('read-1', 'tool_call', { namespace: 'codex', toolName: 'read', title: 'read' }),
      item('status', 'tool_call', {
        namespace: 'codex',
        toolName: 'wait_agent',
        title: 'wait_agent',
        subagentOperation: 'STATUS',
        subagentId: 'worker-1'
      }),
      item('read-2', 'tool_call', { namespace: 'codex', toolName: 'read', title: 'read' })
    ]);

    expect(displayItems.map((entry) => entry.id)).toEqual(['read-1', 'status', 'read-2']);
    expect(displayItems.map((entry) => entry.type)).toEqual([
      'tool_group',
      'subagent_group',
      'tool_group'
    ]);
    expect(displayItems[0]).toMatchObject({
      type: 'tool_group',
      items: [{ id: 'read-1' }]
    });
    expect(displayItems[1]).toMatchObject({ type: 'subagent_group', items: [{ id: 'status' }] });
    expect(displayItems[2]).toMatchObject({
      type: 'tool_group',
      items: [{ id: 'read-2' }]
    });
  });

  it('Use only Node-normalized public fields for subagent titles', () => {
    expect(
      conversationItemText('tool_call', {
        namespace: 'claude-code',
        toolName: 'Agent',
        title: 'Troubleshoot authorization logic',
        subagentOperation: 'START',
        subagentId: null
      })
    ).toBe('start Troubleshoot authorization logic');
    expect(
      conversationItemText('tool_call', {
        namespace: 'collaboration',
        toolName: 'spawn_agent',
        title: 'review_oauth',
        subagentOperation: 'START',
        subagentId: null
      })
    ).toBe('start review_oauth');
  });

  it('Sub-Agent details show Node-normalized model and latest public message fields', () => {
    const detail = conversationItemDetail('tool_call', {
      namespace: 'opencode',
      toolName: 'task',
      title: 'Check implementation',
      subagentOperation: 'START',
      subagentId: 'ses_child',
      inputSummary: JSON.stringify({ subagent_type: 'explore', prompt: 'Check Resolve Link' }),
      outputSummary: 'Check Complete',
      subagentModelId: 'review',
      subagentModelName: 'Review Agent',
      subagentReasoningEffort: 'high',
      subagentLatestMessage: {
        itemId: 'message-1',
        turnId: 'turn-child-1',
        phase: 'commentary',
        text: 'Still checking.',
        timestamp: '2026-09-12T00:00:00.000Z',
        truncated: true
      }
    });

    expect(detail).toContain(
      `${enPresentation.operation}: ${zhPresentation.subagentOperation.START}`
    );
    expect(detail).toContain(`${enPresentation.subagentId}: ses_child`);
    expect(detail).toContain(`${enPresentation.task}: Check implementation`);
    expect(detail).toContain(`${enPresentation.model}: Review Agent`);
    expect(detail).toContain(`${enPresentation.modelId}: review`);
    expect(detail).toContain(`${enPresentation.reasoningEffort}: high`);
    expect(detail).toContain(
      `${enPresentation.messagePhase}: ${zhPresentation.subagentMessagePhase.commentary}`
    );
    expect(detail).toContain(`${enPresentation.latestMessage}: Still checking.`);
    expect(detail).toContain(`${enPresentation.truncated}: ${zhPresentation.yes}`);
    expect(detail).toContain(
      `${enPresentation.input}: {"subagent_type":"explore","prompt":"Check Resolve Link"}`
    );
    expect(detail).toContain(`${enPresentation.result}:\nCheck Complete`);
    expect(detail).not.toContain('<task');
  });

  it('The latest historical plan provides a direct implementation continuation even after the plan status has ended', () => {
    const plan = item('plan-latest', 'plan', { explanation: 'Embodiment' });
    expect(
      activePlanContinuation({
        item: plan,
        turns: [{ id: 'turn-plan', items: [plan] } as never],
        commandStates: [],
        steering: false,
        canStartTurn: true
      })
    ).toMatchObject({
      active: false,
      closeInput: null,
      continuation: {
        label: zhDomain.implement,
        prompt: zhDomain.implementThePlanAbove
      }
    });
  });

  it('Mar Agent task list displays friendly status labels by interface language and uses dedicated status colors', () => {
    const taskList = item('todo-latest', 'todo_list', {
      items: [
        { id: 'one', text: 'Check Existing Implementation', status: 'PENDING' },
        { id: 'two', text: 'Modify projection', status: 'IN_PROGRESS' },
        { id: 'three', text: 'Run Validation', status: 'COMPLETED' }
      ]
    });

    expect(conversationItemLabel(taskList.kind)).toBe(zhGeneratedPresentation.taskList);
    expect(conversationItemText(taskList.kind, taskList.payload)).toBe(
      zhGeneratedPresentation.taskListItems.replace('{value0}', '3')
    );
    expect(taskListItems(taskList.payload)).toEqual([
      {
        text: 'Check Existing Implementation',
        status: zhGeneratedPresentation.taskStatusTodo,
        tone: 'todo'
      },
      {
        text: 'Modify projection',
        status: zhGeneratedPresentation.taskStatusInProgress,
        tone: 'in-progress'
      },
      {
        text: 'Run Validation',
        status: zhGeneratedPresentation.taskStatusDone,
        tone: 'done'
      }
    ]);
    localePreferenceService().setLocale('en-US');
    expect(taskListItems(taskList.payload)).toEqual([
      { text: 'Check Existing Implementation', status: 'To-do', tone: 'todo' },
      { text: 'Modify projection', status: 'In progress', tone: 'in-progress' },
      { text: 'Run Validation', status: 'Done', tone: 'done' }
    ]);
    expect(
      activePlanContinuation({
        item: taskList,
        turns: [{ id: 'turn-todo', items: [taskList] } as never],
        commandStates: [],
        steering: false,
        canStartTurn: true
      })
    ).toBeUndefined();
  });
});
