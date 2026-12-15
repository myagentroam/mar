import { afterEach, describe, expect, it } from 'vitest';
import type { ConversationItem } from '../../src/model/workbench.js';
import { agentOperationTargets } from '../../src/util/agent-operation-presentation.js';
import {
  conversationDisplayItems,
  conversationItemDetail,
  conversationItemText,
  subagentOperationText
} from '../../src/util/conversation-presentation.js';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';

const locale = localePreferenceService().locale.value;
afterEach(() => localePreferenceService().setLocale(locale));
function item(id: string, payload: object): ConversationItem {
  return { id, kind: 'tool_call', status: 'COMPLETED', payload, processGroup: { id: 'process' } };
}

describe('Agent operation presentation', () => {
  it('uses structured whiteboard records in the same Agent collaboration group', () => {
    localePreferenceService().setLocale('en-US');
    const start = item('start', {
      toolName: 'agent_start',
      agentOperation: { action: 'START', targets: [] }
    });
    const whiteboard = item('board', {
      toolName: 'whiteboard',
      whiteboardOperation: { action: 'leave', changed: false }
    });
    const legacy = item('legacy', { toolName: 'whiteboard', inputSummary: '{"action":"read"}' });
    const next = {
      ...item('next', { toolName: 'whiteboard', whiteboardOperation: { action: 'read' } }),
      processGroup: { id: 'next-process' }
    };
    expect(conversationDisplayItems([start, legacy, whiteboard, next])).toMatchObject([
      { type: 'tool_group', items: [legacy] },
      { type: 'subagent_group', id: 'start', items: [start, whiteboard] },
      { type: 'subagent_group', id: 'next', items: [next] }
    ]);
    expect(conversationItemText('tool_call', whiteboard.payload)).toBe('Leave whiteboard');
    expect(agentOperationTargets(whiteboard.payload)).toEqual([]);
    localePreferenceService().setLocale('zh-CN');
    expect(conversationItemText('tool_call', whiteboard.payload)).toBe('离开协作白板');
  });
  it('groups all operations in one process regardless of targets and discovery', () => {
    const items = [
      item('start', {
        toolName: 'agent_start',
        agentOperation: {
          action: 'START',
          targets: [{ agentId: 'peer', sessionId: 'peer', title: 'Inspect changes' }]
        }
      }),
      item('send', {
        toolName: 'agent_send',
        agentOperation: { action: 'SEND', targets: [{ agentId: 'peer', sessionId: 'peer' }] }
      }),
      item('wait-many', {
        agentOperation: {
          action: 'WAIT',
          targets: [
            { agentId: 'peer', sessionId: 'peer' },
            { agentId: 'other', sessionId: 'other' }
          ]
        }
      }),
      item('list', {
        agentOperation: {
          action: 'LIST',
          scope: 'workspace',
          targets: [{ agentId: 'peer', sessionId: 'peer' }]
        }
      })
    ];
    const groups = conversationDisplayItems(items);
    expect(groups).toMatchObject([{ type: 'subagent_group', id: 'start', items }]);
    expect(conversationItemText('tool_call', items[0]!.payload)).toBe('start Inspect changes');
    expect(conversationItemText('tool_call', items[1]!.payload)).toBe('send');
    expect(agentOperationTargets(items[2]!.payload)).toEqual([
      { agentId: 'peer', sessionId: 'peer' },
      { agentId: 'other', sessionId: 'other' }
    ]);
  });

  it('uses explicit public fields for all Runners and never tool names for grouping', () => {
    for (const toolName of ['agent_start', 'spawn_agent', 'Agent', 'task']) {
      expect(conversationDisplayItems([item(toolName, { toolName })])[0]?.type).toBe('tool_group');
    }
    for (const toolName of ['spawn_agent', 'Agent', 'task']) {
      const entry = item(toolName, {
        toolName,
        subagentOperation: 'START',
        subagentId: 'native-id',
        title: 'Native task'
      });
      expect(conversationDisplayItems([entry])[0]?.type).toBe('subagent_group');
      expect(agentOperationTargets(entry.payload)).toEqual([{ agentId: 'native-id' }]);
      expect(conversationItemText('tool_call', entry.payload)).toBe('start Native task');
    }
    const entry = item('failed', {
      toolName: 'agent_send',
      agentOperation: { action: 'SEND', targets: [{ agentId: 'input-only' }] }
    });
    expect(agentOperationTargets(entry.payload)).toEqual([{ agentId: 'input-only' }]);
  });

  it('preserves independent calls and boundaries across processes and segments', () => {
    const calls = [
      item('first', { toolName: 'agent_start', agentOperation: { action: 'START', targets: [] } }),
      {
        ...item('failed', {
          toolName: 'agent_send',
          agentOperation: { action: 'SEND', targets: [{ agentId: 'unknown' }] }
        }),
        status: 'FAILED' as const
      },
      item('truncated', {
        toolName: 'agent_wait',
        agentOperation: {
          action: 'WAIT',
          targetsTruncated: true,
          targets: [
            { agentId: 'a', title: 'First' },
            { agentId: 'b', title: 'Second' }
          ]
        }
      }),
      item('legacy', { toolName: 'Task', subagentOperation: 'STATUS', title: 'Task' }),
      item('list', {
        toolName: 'agent_list',
        agentOperation: { action: 'LIST', scope: 'profile', targets: [] }
      })
    ];
    const next = {
      ...item('next', { toolName: 'agent_wait', subagentOperation: 'STATUS' }),
      processGroup: { id: 'next-process' }
    };
    const groups = conversationDisplayItems([...calls, next]);
    expect(groups).toMatchObject([
      { type: 'subagent_group', id: 'first', items: calls },
      { type: 'subagent_group', id: 'next', items: [next] }
    ]);
    expect(conversationItemText('tool_call', calls[1]!.payload)).toBe('send');
    expect(conversationItemText('tool_call', calls[2]!.payload)).toBe('wait First, Second');
    expect(conversationItemText('tool_call', calls[3]!.payload)).toBe('view');
    expect(conversationItemText('tool_call', calls[4]!.payload)).toBe('list profile');
    expect(calls.map((call) => call.status)).toEqual([
      'COMPLETED',
      'FAILED',
      'COMPLETED',
      'COMPLETED',
      'COMPLETED'
    ]);
    localePreferenceService().setLocale('zh-CN');
    expect(
      conversationItemText('tool_call', {
        toolName: 'task',
        subagentOperation: 'START',
        title: 'Image generated'
      })
    ).toBe('start Image generated');
  });

  it('renders original Tool, identities, output and error in the shared detail surface', () => {
    localePreferenceService().setLocale('en-US');
    const entry = item('wait', {
      toolName: 'agent_wait',
      inputSummary: '{"agentIds":["a","b"]}',
      agentOperation: {
        action: 'WAIT',
        targets: [{ agentId: 'a' }, { agentId: 'b' }],
        targetsTruncated: true
      },
      output: { blocks: [{ channel: 'TEXT', text: 'timeout, target still running' }] },
      errorCode: 'AGENT_ERROR',
      errorMessage: 'Target unavailable',
      inputTruncated: true
    });
    expect(subagentOperationText(entry.payload)).toBe('Wait');
    const detail = conversationItemDetail(entry.kind, entry.payload);
    expect(detail).toContain('Tool: agent_wait');
    expect(detail).toContain('Agent ID: a');
    expect(detail).toContain('Agent ID: b');
    expect(detail).toContain('AGENT_ERROR');
    expect(detail).toContain('Target unavailable');
    expect(detail).toContain('Truncated');
    expect(detail).toContain('timeout, target still running');
  });

  it.each(['zh-CN', 'en-US'] as const)(
    'keeps empty list results beside the actual query and pagination in %s',
    (language) => {
      localePreferenceService().setLocale(language);
      const input = { scope: 'workspace', query: '活跃', limit: 10, cursor: 'next-page' };
      const payload = {
        toolName: 'agent_list',
        inputSummary: JSON.stringify(input),
        agentOperation: { action: 'LIST', scope: 'workspace', targets: [] },
        output: { blocks: [{ channel: 'TEXT', text: '{"count":0}' }] }
      };
      const detail = conversationItemDetail('tool_call', payload);
      expect(detail).toContain('agent_list');
      expect(detail).toContain(JSON.stringify(input));
      expect(detail).toContain('{"count":0}');
    }
  );
});
