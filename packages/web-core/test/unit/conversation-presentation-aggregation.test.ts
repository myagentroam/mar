import { item } from './support/conversation-presentation-fixture.js';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  conversationDisplayItems,
  conversationFileChangeEntries,
  conversationItemDetail,
  conversationItemLabel,
  conversationItemText,
  subagentOperationText,
  reasoningPreview
} from '../../src/util/conversation-presentation';
import { activePlanContinuation } from '../../src/util/conversation-domain';
import { conversationUiEnUS, conversationUiZhCN } from '../../src/i18n/conversation-ui';
import { localePreferenceService, translate } from '../../src/service/locale-preference-service';
import { contextUsageAfterCompaction } from '../../src/service/conversation-state-service';

const zhPresentation = conversationUiZhCN.presentation;
const enPresentation = conversationUiEnUS.presentation;
const zhGeneratedPresentation = conversationUiZhCN.generated.conversationPresentation;
const enGeneratedPresentation = conversationUiEnUS.generated.conversationPresentation;
const zhNodeMessages = conversationUiZhCN.nodeMessages;
const zhDomain = conversationUiZhCN.generated.conversationDomain;

describe('Conversation Show Aggregation', () => {
  beforeEach(() => localePreferenceService().setLocale('zh-CN'));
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
});
