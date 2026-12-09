import { serializeComposerTag } from '@myagentroam/protocol';
import { describe, expect, it } from 'vitest';
import type { ConversationItem, ConversationTurn } from '../../src/model/workbench.js';
import {
  conversationProcessLabel,
  conversationProcessDuration,
  conversationWorkProcessBlocks,
  conversationWorkProcessProjection,
  conversationWorkProcessVisibleBlocks,
  conversationFileChangeResultBlocks,
  nextConversationRenderItemCount
} from '../../src/util/conversation-work-process.js';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';

const sessionId = 'session-1';
const runId = 'run-1';

describe('Latest completed reply file changes', () => {
  const changes = (id: string, group: string) =>
    item(id, 'file_change', {
      processGroup: { id: group, isStart: true },
      payload: { changes: [{ path: `${id}.ts`, change: 'MODIFIED' }] }
    });
  const reply = () => item('final-reply', 'assistant_message', { payload: { text: 'Done.' } });
  const result = (
    turns: readonly ConversationTurn[],
    runs: { id: string; status: string }[] = []
  ) => conversationFileChangeResultBlocks(turns, conversationWorkProcessBlocks(turns, runs), runs);
  const replyBlock = (blocks: ReturnType<typeof result>) =>
    blocks.find((block) => block.id === `${sessionId}:final-reply`)!;

  it('adds loaded change groups after the final reply without moving original process entries', () => {
    const turns = [
      turn([changes('first', 'first-process')], { turnId: 'round', segmentIndex: 3 }),
      turn([changes('second', 'second-process'), reply()], {
        id: 'segment-2',
        turnId: 'round',
        segmentIndex: 4,
        status: 'SUCCEEDED'
      })
    ];
    const original = conversationWorkProcessBlocks(turns);
    const blocks = conversationFileChangeResultBlocks(turns, original);
    expect(replyBlock(blocks).entries.map(({ displayItem }) => displayItem.type)).toEqual([
      'item',
      'file_change_group'
    ]);
    expect(
      blocks.filter((block) => block.groupId !== undefined).map((block) => block.entries)
    ).toEqual(
      original.filter((block) => block.groupId !== undefined).map((block) => block.entries)
    );
    expect(blocks[0]).toBe(original[0]);
    expect(
      original.filter((block) => block.groupId !== undefined).map((block) => block.entries.length)
    ).toEqual([1, 1]);
    expect(blocks[0]).toMatchObject({ partial: false, status: 'history' });
    const result = replyBlock(blocks).entries[1]!.displayItem;
    expect(result.type).toBe('file_change_group');
    if (result.type === 'file_change_group')
      expect(result.items.map((item) => item.id)).toEqual(['first', 'second']);
  });

  it.each(['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'])(
    'keeps recorded changes visible after a %s round',
    (status) => {
      expect(
        replyBlock(result([turn([changes('change', 'process'), reply()], { status })])).entries
      ).toHaveLength(2);
    }
  );

  it('hides only the extra result when the next round starts and keeps process entries unchanged', () => {
    const completed = turn([changes('change', 'process'), reply()], { status: 'SUCCEEDED' });
    const next = turn([item('next-input', 'user_message')], {
      id: 'next-turn',
      runId: 'next-run',
      status: 'RUNNING'
    });
    const blocks = result([completed, next]);
    expect(replyBlock(blocks).entries).toHaveLength(1);
    expect(processBlock(blocks, 'process').entries).toHaveLength(1);
  });

  it('does not show a terminal snapshot result while a Run is active', () => {
    const turns = [turn([changes('change', 'process'), reply()], { status: 'SUCCEEDED' })];
    expect(
      replyBlock(result(turns, [{ id: 'next-run', status: 'PREPARING' }])).entries
    ).toHaveLength(1);
  });

  it('does not move changes from another round or fabricate a reply in a partial window', () => {
    const previous = turn([changes('previous', 'previous-process')], { id: 'previous-round' });
    const latest = turn([changes('current', 'current-process'), reply()], { status: 'SUCCEEDED' });
    const blocks = result([previous, latest]);
    expect(processBlock(blocks, 'previous-process').entries).toHaveLength(1);
    expect(replyBlock(blocks).entries).toHaveLength(2);
    const withoutReply = [turn([changes('current', 'current-process')], { status: 'SUCCEEDED' })];
    const original = conversationWorkProcessBlocks(withoutReply);
    expect(conversationFileChangeResultBlocks(withoutReply, original)).toBe(original);
  });

  it('does not create an empty result or revive an older round after a later round completes', () => {
    const empty = turn(
      [
        item('empty-change', 'file_change', {
          payload: { changes: [] },
          processGroup: { id: 'empty-process', isStart: true }
        }),
        reply()
      ],
      { status: 'SUCCEEDED' }
    );
    expect(replyBlock(result([empty])).entries).toHaveLength(1);
    const previous = turn([changes('old-change', 'old-process'), reply()], {
      id: 'previous',
      status: 'SUCCEEDED'
    });
    const next = turn([{ ...reply(), id: 'next-reply' }], {
      id: 'next-round',
      status: 'SUCCEEDED'
    });
    const blocks = result([previous, next]);
    expect(blocks.at(-1)!.entries).toHaveLength(1);
    expect(
      blocks.find((block) => block.groupId === 'old-process')!.entries[0]!.displayItem.type
    ).toBe('file_change_group');
  });

  it('keeps the result identity when an older segment joins the same change group', () => {
    const current = changes('current-change', 'process');
    const loaded = turn([current], { turnId: 'round', segmentIndex: 2 });
    const latest = turn([reply()], {
      id: 'reply-segment',
      turnId: 'round',
      segmentIndex: 3,
      status: 'SUCCEEDED'
    });
    const before = replyBlock(result([loaded, latest])).entries[1]!.displayItem;
    const prefix = turn([changes('older-change', 'process')], {
      id: 'older-segment',
      turnId: 'round',
      segmentIndex: 1
    });
    const after = replyBlock(result([prefix, loaded, latest])).entries[1]!.displayItem;
    expect(after.id).toBe(before.id);
    expect(after.type).toBe('file_change_group');
    if (after.type === 'file_change_group') {
      expect(after.items.map((item) => item.id)).toEqual(['older-change', 'current-change']);
      expect(after.items[1]).toBe(current);
    }
  });

  it('includes received changes from a segment that is not mounted', () => {
    const prefix = turn([changes('older-change', 'process')], { turnId: 'round', segmentIndex: 2 });
    const latest = turn([changes('current-change', 'process'), reply()], {
      id: 'latest',
      turnId: 'round',
      segmentIndex: 3,
      status: 'SUCCEEDED'
    });
    const turns = [prefix, latest];
    const mounted = conversationWorkProcessProjection(turns, [latest]).blocks;
    const result = replyBlock(conversationFileChangeResultBlocks(turns, mounted)).entries[1]!
      .displayItem;
    expect(result.type).toBe('file_change_group');
    if (result.type === 'file_change_group')
      expect(result.items.map((item) => item.id)).toEqual(['older-change', 'current-change']);
  });

  it('waits for the real final reply to mount instead of attaching results to an earlier reply', () => {
    const prefix = turn([changes('change', 'process'), item('earlier-reply', 'assistant_message')]);
    const latest = turn([reply()], { id: 'last-segment', turnId: prefix.id, status: 'SUCCEEDED' });
    const turns = [prefix, latest];
    const projection = conversationWorkProcessProjection(turns, [prefix]);
    expect(conversationFileChangeResultBlocks(turns, projection.blocks)).toBe(projection.blocks);
  });
});

describe('Visible history render budget', () => {
  const commands = (group: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      item(`${group}-${index}`, 'command_execution', {
        processGroup: { id: group, ...(index === 0 ? { isStart: true } : {}) },
        payload: { command: 'echo test' }
      })
    );

  it('skips folded contents but budgets each newly mounted heading', () => {
    const turns = [
      turn(Array.from({ length: 20 }, (_, index) => commands(`g${index}`, 30)).flat())
    ];
    const blocks = conversationWorkProcessBlocks(turns);
    expect(nextConversationRenderItemCount(turns, 0, blocks, () => undefined, 8)).toBe(240);
    expect(
      nextConversationRenderItemCount(
        turns,
        40,
        blocks,
        (id) => (['session-1:g18', 'session-1:g19'].includes(id) ? false : undefined),
        8
      )
    ).toBe(300);
  });

  it.each(['summary', 'visible_thinking', 'unspecified'])(
    'budgets visible %s previews as well as process headings',
    (representation) => {
      const turns = [
        turn(
          Array.from({ length: 10 }, (_, index) => [
            item(`summary-${index}`, 'reasoning', {
              processGroup: { id: `g${index}`, isStart: true },
              payload: { representation, sections: [{ text: 'Visible preview' }] }
            }),
            ...commands(`g${index}`, 10)
          ]).flat()
        )
      ];
      expect(
        nextConversationRenderItemCount(
          turns,
          0,
          conversationWorkProcessBlocks(turns),
          () => undefined,
          8
        )
      ).toBe(44);
    }
  );

  it('uses actual manual/focus disclosure state instead of terminal status', () => {
    const turns = [turn(commands('group', 50))];
    const blocks = conversationWorkProcessBlocks(turns);
    expect(nextConversationRenderItemCount(turns, 10, blocks, () => true, 8)).toBe(18);
    expect(nextConversationRenderItemCount(turns, 10, blocks, () => false, 8)).toBe(50);
    const active = conversationWorkProcessBlocks(turns, [{ id: runId, status: 'RUNNING' }]);
    expect(nextConversationRenderItemCount(turns, 0, active, () => undefined, 8)).toBe(7);
    expect(nextConversationRenderItemCount(turns, 10, active, () => false, 8)).toBe(50);
  });

  it.each(['summary', 'visible_thinking', 'unspecified'])(
    'budgets newly backfilled %s previews of already mounted folded processes',
    (representation) => {
      const summaries = Array.from({ length: 10 }, (_, index) =>
        item(`summary-${index}`, 'reasoning', {
          processGroup: { id: `g${index}`, isStart: true },
          payload: { representation, sections: [{ text: 'Visible preview' }] }
        })
      );
      const turns = [
        turn([
          ...summaries,
          ...Array.from({ length: 10 }, (_, index) => commands(`g${index}`, 1)).flat()
        ])
      ];
      expect(
        nextConversationRenderItemCount(
          turns,
          10,
          conversationWorkProcessBlocks(turns),
          () => false,
          8
        )
      ).toBe(18);
    }
  );

  it('preserves the raw-item budget for ordinary visible records', () => {
    const turns = [
      turn(
        Array.from({ length: 40 }, (_, index) =>
          item(`reply-${index}`, 'assistant_message', { payload: { text: 'Reply' } })
        )
      )
    ];
    expect(
      nextConversationRenderItemCount(
        turns,
        10,
        conversationWorkProcessBlocks(turns),
        () => undefined,
        8
      )
    ).toBe(18);
    expect(
      nextConversationRenderItemCount(
        turns,
        38,
        conversationWorkProcessBlocks(turns),
        () => undefined,
        8
      )
    ).toBe(40);
  });

  it('limits large visible records by content size across progressive frames', () => {
    const turns = [
      turn(
        Array.from({ length: 3 }, (_, index) =>
          item(`reply-${index}`, 'assistant_message', { payload: { text: 'x'.repeat(96) } })
        )
      )
    ];
    const blocks = conversationWorkProcessBlocks(turns);

    expect(nextConversationRenderItemCount(turns, 0, blocks, () => undefined, 8, 128)).toBe(1);
    expect(nextConversationRenderItemCount(turns, 1, blocks, () => undefined, 8, 128)).toBe(2);
  });

  it.each([undefined, false])('does not charge folded payloads to the content budget', (open) => {
    const turns = [
      turn(
        Array.from({ length: 30 }, (_, index) =>
          item(`tool-${index}`, 'command_execution', {
            processGroup: { id: 'large-folded', ...(index === 0 ? { isStart: true } : {}) },
            payload: { output: 'x'.repeat(96) }
          })
        )
      )
    ];
    const blocks = conversationWorkProcessBlocks(turns);

    expect(nextConversationRenderItemCount(turns, 0, blocks, () => open, 8, 64)).toBe(30);
  });

  it('does not share group visibility across session identities', () => {
    const turns = [
      turn(commands('same', 20)),
      turn(commands('same', 20), { sessionId: 'session-2' })
    ];
    const blocks = conversationWorkProcessBlocks(turns);
    expect(
      nextConversationRenderItemCount(
        turns,
        20,
        blocks,
        (id) => (id === 'session-1:same' ? true : false),
        8
      )
    ).toBe(28);
  });
});

describe('Latest work process labels', () => {
  it.each([
    ['reasoning', { sections: [{ text: 'Think' }] }, '正在思考中'],
    ['command_execution', { command: 'echo done' }, '正在运行命令'],
    ['tool_call', { toolName: 'lookup' }, '正在调用工具：lookup'],
    ['tool_call', { toolPresentation: { kind: 'READ' } }, '正在读取文件'],
    ['tool_call', { toolPresentation: { kind: 'WEB_SEARCH' } }, '正在搜索网页'],
    ['tool_call', { toolPresentation: { kind: 'WEB_FETCH' } }, '正在读取网页'],
    ['tool_call', { toolPresentation: { kind: 'SKILL', name: 'Review' } }, '正在加载技能：Review'],
    ['tool_call', { toolPresentation: { kind: 'SKILL' } }, '正在加载技能'],
    ['tool_call', { toolPresentation: { kind: 'SLEEP' } }, '正在等待'],
    ['tool_call', { toolCategory: 'IMAGE_GENERATION' }, '正在生成图片'],
    ['tool_call', { subagentOperation: 'START' }, '正在协作'],
    ['file_change', { changes: [{ path: 'a.ts', change: 'MODIFIED' }] }, '正在修改文件']
  ])(
    'labels the last %s record regardless of its completion state (%j)',
    (kind, payload, expected) => {
      localePreferenceService().setLocale('zh-CN');
      for (const status of ['COMPLETED', 'FAILED', 'IN_PROGRESS']) {
        const block = conversationWorkProcessBlocks(
          [
            turn([
              item('older-tool', 'tool_call', {
                processGroup: { id: 'latest', isStart: true },
                status: 'IN_PROGRESS',
                payload: { toolName: 'older' }
              }),
              item('middle', 'reasoning', {
                processGroup: { id: 'latest' },
                payload: { sections: [{ text: 'Earlier thought' }] }
              }),
              item('latest', kind as string, { processGroup: { id: 'latest' }, status, payload })
            ])
          ],
          [{ id: runId, status: 'RUNNING' }]
        )[0]!;
        expect(conversationProcessLabel(block, true)).toBe(expected);
        expect(conversationProcessLabel(block, false)).toBe('等待同步');
        expect(conversationProcessLabel(block, false, true)).toBe(expected);
        expect(conversationProcessLabel({ ...block, status: 'stopping' }, false, true)).toBe(
          '正在停止'
        );
        expect(conversationProcessLabel({ ...block, status: 'stopping' }, true)).toBe('正在停止');
        expect(
          conversationProcessLabel({ ...block, active: false, status: 'completed' }, true)
        ).toBe('已完成');
      }
    }
  );

  it('keeps names unchanged in English and has a neutral fallback', () => {
    localePreferenceService().setLocale('en-US');
    const block = conversationWorkProcessBlocks(
      [
        turn([
          item('tool', 'tool_call', {
            processGroup: { id: 'named', isStart: true },
            payload: { toolName: '工具 Original' }
          })
        ])
      ],
      [{ id: runId, status: 'RUNNING' }]
    )[0]!;
    expect(conversationProcessLabel(block, true)).toBe('Calling tool: 工具 Original');
    expect(
      conversationProcessLabel({ ...block, latestWork: item('thought', 'reasoning') }, true)
    ).toBe('Reasoning');
    const { latestWork: _, ...withoutWork } = block;
    expect(conversationProcessLabel(withoutWork, true)).toBe('Processing');
    localePreferenceService().setLocale('zh-CN');
  });

  it.each([
    { kind: 'IMAGE_VIEW' },
    { kind: 'TOOL_SEARCH' },
    { kind: 'WEB_FETCH', detailOnly: true },
    { kind: 'WEB_SEARCH', detailOnly: true }
  ])('keeps the ordinary activity label for $kind details', (presentation) => {
    const makeBlock = (toolPresentation?: unknown) =>
      conversationWorkProcessBlocks(
        [
          turn([
            item('tool', 'tool_call', {
              processGroup: { id: 'named', isStart: true },
              payload: { toolName: 'native', ...(toolPresentation ? { toolPresentation } : {}) }
            })
          ])
        ],
        [{ id: runId, status: 'RUNNING' }]
      )[0]!;
    expect(conversationProcessLabel(makeBlock(presentation), true)).toBe(
      conversationProcessLabel(makeBlock(), true)
    );
  });
});

describe('Installed Compact reasoning prefixes', () => {
  function snapshot(
    kind: 'assistant_message' | 'tool_call',
    state = 'COMPLETED',
    mode = 'BACKGROUND'
  ) {
    const before = item('before', 'reasoning', {
      status: 'IN_PROGRESS',
      processGroup: { id: 'prefix', isStart: true },
      payload: { representation: 'summary', sections: [{ text: 'Prefix reasoning' }] }
    });
    const anchor = item('anchor', kind, {
      ...(kind === 'tool_call' ? { processGroup: { id: 'prefix' } } : {}),
      payload: kind === 'tool_call' ? { toolName: 'read' } : { text: 'Snapshot anchor' }
    });
    const compact = item('compact', 'context_compaction', {
      status: state === 'WAITING' || state === 'READY' ? 'IN_PROGRESS' : state,
      payload: {
        mode,
        phase: state === 'COMPLETED' ? 'COMPLETED' : 'STARTED',
        ...(state === 'WAITING' || state === 'READY' ? { stage: state } : {}),
        anchorItemId: anchor.id
      }
    });
    const after = item('after', 'reasoning', {
      status: 'IN_PROGRESS',
      processGroup: { id: 'tail', isStart: true },
      payload: { representation: 'summary', sections: [{ text: 'Tail reasoning' }] }
    });
    return { before, anchor, compact, after, items: [before, anchor, compact, after] };
  }

  for (const kind of ['assistant_message', 'tool_call'] as const) {
    for (const mode of ['BACKGROUND', 'BLOCKING']) {
      it.each(['PENDING', 'IN_PROGRESS', 'READY', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELLED'])(
        `projects only installed reasoning before a ${mode} ${kind} anchor: %s`,
        (state) => {
          const source = snapshot(kind, state, mode);
          const blocks = conversationWorkProcessBlocks(
            [turn(source.items)],
            [{ id: runId, status: 'RUNNING' }]
          );
          const prefix = processBlock(blocks, 'prefix');
          expect(prefix).toMatchObject({
            sealed: true,
            active: state !== 'COMPLETED',
            status: state === 'COMPLETED' ? 'completed' : 'running'
          });
          expect(prefix.preview?.text).toBe(state === 'COMPLETED' ? undefined : 'Prefix reasoning');
          expect(processBlock(blocks, 'tail')).toMatchObject({
            active: true,
            preview: { text: 'Tail reasoning' }
          });
          expect(prefix.entries[0]?.displayItem).toMatchObject({
            type: 'reasoning_group',
            preview: { text: 'Prefix reasoning' },
            items: [{ status: 'IN_PROGRESS' }]
          });
          const showsCompact =
            state !== 'READY' &&
            (mode === 'BLOCKING' || state === 'COMPLETED' || state === 'WAITING');
          expect(
            blocks.flatMap((block) => block.entries.map((entry) => entry.displayItem.id))
          ).toEqual(
            source.items
              .filter((entry) => showsCompact || entry !== source.compact)
              .map((entry) => entry.id)
          );
          expect(source.before.status).toBe('IN_PROGRESS');
        }
      );
    }
  }

  it('does not display a ready candidate whose status was finalized by the Run', () => {
    const { before, anchor, compact, after } = snapshot('tool_call', 'READY');
    const blocks = conversationWorkProcessBlocks([
      turn([before, anchor, { ...compact, status: 'COMPLETED' }, after], { status: 'SUCCEEDED' })
    ]);
    expect(
      blocks.flatMap((block) => block.entries.map(({ displayItem }) => displayItem.id))
    ).toEqual([before.id, anchor.id, after.id]);
  });

  it('keeps a pending tool active when its earlier reasoning prefix is installed', () => {
    const source = snapshot('tool_call');
    const anchor = { ...source.anchor, status: 'IN_PROGRESS' };
    const prefix = processBlock(
      conversationWorkProcessBlocks(
        [turn([source.before, anchor, source.compact, source.after])],
        [{ id: runId, status: 'RUNNING' }]
      ),
      'prefix'
    );
    expect(prefix).toMatchObject({ active: true, status: 'executing' });
    expect(prefix.preview).toBeUndefined();
    expect(anchor.status).toBe('IN_PROGRESS');
  });

  it('retires the installed reasoning preview without ending its process or retiring the tail', () => {
    const { before, anchor, compact, after } = snapshot('tool_call');
    const tail = { ...after, processGroup: { id: 'prefix' } };
    const installed = { ...compact, processGroup: { id: 'prefix' } };
    const runs = [{ id: runId, status: 'RUNNING' }];
    const beforeInstall = conversationWorkProcessBlocks([turn([before, anchor, tail])], runs);
    expect(beforeInstall).toHaveLength(1);
    expect(beforeInstall[0]).toMatchObject({ groupId: 'prefix', active: true, sealed: false });
    const all = conversationWorkProcessBlocks([turn([before, anchor, tail, installed])], runs);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({
      id: beforeInstall[0]?.id,
      active: true,
      sealed: false,
      preview: { text: 'Tail reasoning' },
      latestWork: { id: after.id }
    });
    expect(all[0]?.entries.map(({ displayItem }) => displayItem)).toMatchObject([
      { id: anchor.id },
      { type: 'reasoning_group', items: [{ id: before.id }, { id: tail.id }] }
    ]);
    expect(all[1]?.groupId).toBeUndefined();
    expect(all[1]?.entries[0]?.displayItem.id).toBe(compact.id);
    const installedWithoutTail = conversationWorkProcessBlocks(
      [turn([before, anchor, installed])],
      runs
    );
    expect(installedWithoutTail[0]?.preview).toBeUndefined();
  });

  it.each(['missing', 'later', 'other-run', 'other-session'])(
    'does not infer installation from an anchor that is %s',
    (invalid) => {
      const source = snapshot('assistant_message');
      const turns =
        invalid === 'other-run' || invalid === 'other-session'
          ? [
              turn([source.before, source.anchor], {
                ...(invalid === 'other-run'
                  ? { runId: 'other-run' }
                  : { sessionId: 'other-session' })
              }),
              turn([source.compact, source.after], { id: 'segment-2' })
            ]
          : [
              turn(
                invalid === 'later'
                  ? [source.before, source.compact, source.anchor, source.after]
                  : [source.before, source.compact, source.after]
              )
            ];
      const prefix = processBlock(
        conversationWorkProcessBlocks(turns, [
          { id: runId, status: 'RUNNING' },
          { id: 'other-run', status: 'RUNNING' }
        ]),
        'prefix'
      );
      expect(prefix).toMatchObject({ active: true, preview: { text: 'Prefix reasoning' } });
    }
  );

  it('does not complete an unrelated earlier process in the same run', () => {
    const source = snapshot('assistant_message');
    const earlier = item('earlier', 'reasoning', {
      status: 'IN_PROGRESS',
      processGroup: { id: 'earlier-process', isStart: true },
      payload: { representation: 'summary', sections: [{ text: 'Earlier process reasoning' }] }
    });
    const boundary = item('earlier-anchor', 'assistant_message', {
      payload: { text: 'Earlier reply' }
    });
    const blocks = conversationWorkProcessBlocks(
      [turn([earlier, boundary, ...source.items])],
      [{ id: runId, status: 'RUNNING' }]
    );
    expect(processBlock(blocks, 'earlier-process')).toMatchObject({
      active: true,
      preview: { text: 'Earlier process reasoning' }
    });
    expect(processBlock(blocks, 'prefix').active).toBe(false);
  });

  it('does not use another turn as the installed anchor scope in the same run', () => {
    const source = snapshot('tool_call');
    const blocks = conversationWorkProcessBlocks(
      [
        turn([source.before, source.anchor], { id: 'first-turn' }),
        turn([source.compact, source.after], { id: 'second-turn' })
      ],
      [{ id: runId, status: 'RUNNING' }]
    );
    expect(processBlock(blocks, 'prefix')).toMatchObject({
      active: true,
      preview: { text: 'Prefix reasoning' }
    });
  });

  it('completes the installed prefix across two segments of the same turn', () => {
    const source = snapshot('assistant_message');
    const blocks = conversationWorkProcessBlocks(
      [
        turn([source.before, source.anchor], { id: 'segment-0', turnId: 'logical-turn' }),
        turn([source.compact, source.after], { id: 'segment-1', turnId: 'logical-turn' })
      ],
      [{ id: runId, status: 'RUNNING' }]
    );
    expect(processBlock(blocks, 'prefix')).toMatchObject({ active: false, status: 'completed' });
    expect(processBlock(blocks, 'prefix').preview).toBeUndefined();
    expect(processBlock(blocks, 'tail')).toMatchObject({ active: true });
  });

  it('keeps the assistant anchor attached to its prefix across an unrelated Compact record', () => {
    const { before, anchor, compact, after } = snapshot('assistant_message');
    const uninstalled = item('other-compact', 'context_compaction', {
      status: 'FAILED',
      payload: { mode: 'BACKGROUND', phase: 'STARTED' }
    });
    const blocks = conversationWorkProcessBlocks(
      [turn([before, uninstalled, anchor, after, compact])],
      [{ id: runId, status: 'RUNNING' }]
    );
    expect(processBlock(blocks, 'prefix')).toMatchObject({ active: false, status: 'completed' });
    expect(processBlock(blocks, 'prefix').preview).toBeUndefined();
    expect(processBlock(blocks, 'tail')).toMatchObject({
      active: true,
      preview: { text: 'Tail reasoning' }
    });
  });

  it.each([false, true])(
    'attributes the last assistant anchor only within the same reply interval (boundary=%s)',
    (withBoundary) => {
      const { before, anchor, compact, after } = snapshot('assistant_message');
      const firstReply = item('first-reply', 'assistant_message', { payload: { text: 'Update' } });
      const intervening = withBoundary ? [item('plan', 'plan')] : [];
      const blocks = conversationWorkProcessBlocks(
        [turn([before, firstReply, ...intervening, anchor, compact, after])],
        [{ id: runId, status: 'RUNNING' }]
      );
      const prefix = processBlock(blocks, 'prefix');
      expect(prefix.active).toBe(withBoundary);
      expect(prefix.preview?.text).toBe(withBoundary ? 'Prefix reasoning' : undefined);
      expect(processBlock(blocks, 'tail')).toMatchObject({
        active: true,
        preview: { text: 'Tail reasoning' }
      });
    }
  );

  it('uses received anchors even before they mount, and re-evaluates a newly received prefix', () => {
    const source = snapshot('assistant_message');
    const runs = [{ id: runId, status: 'RUNNING' }];
    const missing = conversationWorkProcessProjection(
      [turn([source.before, source.compact, source.after])],
      [turn([source.after])],
      runs
    );
    expect(processBlock(missing.metadataBlocks, 'prefix').active).toBe(true);
    const received = conversationWorkProcessProjection(
      [turn(source.items)],
      [turn([source.after])],
      runs
    );
    expect(processBlock(received.metadataBlocks, 'prefix')).toMatchObject({
      active: false,
      status: 'completed'
    });
    expect(processBlock(received.metadataBlocks, 'prefix').preview).toBeUndefined();
    expect(processBlock(received.blocks, 'tail').active).toBe(true);
  });
});

function item(
  id: string,
  kind: string,
  options: {
    readonly processGroup?: ConversationItem['processGroup'];
    readonly parentItemId?: string | null;
    readonly status?: string;
    readonly payload?: unknown;
  } = {}
): ConversationItem {
  const payload = options.payload ?? {};
  return {
    id,
    kind,
    status: options.status ?? 'COMPLETED',
    payload:
      kind === 'reasoning' &&
      typeof payload === 'object' &&
      payload !== null &&
      !Array.isArray(payload)
        ? { representation: 'unspecified', ...payload }
        : payload,
    ...(options.processGroup === undefined ? {} : { processGroup: options.processGroup }),
    ...(options.parentItemId === undefined ? {} : { parentItemId: options.parentItemId })
  };
}

function turn(
  items: readonly ConversationItem[],
  options: Partial<ConversationTurn> = {}
): ConversationTurn {
  return {
    id: 'segment-1',
    sessionId,
    runId,
    status: 'RUNNING',
    items,
    ...options
  };
}

function processBlock(blocks: ReturnType<typeof conversationWorkProcessBlocks>, groupId: string) {
  const block = blocks.find((candidate) => candidate.groupId === groupId);
  if (block === undefined) throw new Error(`Missing process group ${groupId}`);
  return block;
}

describe('Conversation work process blocks', () => {
  it.each(['BACKGROUND', 'BLOCKING', undefined])(
    'keeps %s Compact separate without sealing the active process',
    (mode) => {
      const before = item('before', 'reasoning', {
        processGroup: { id: 'before-process', isStart: true },
        payload: { representation: 'summary', sections: [{ text: 'Before compact' }] }
      });
      const compact = item('compact', 'context_compaction', {
        status: 'IN_PROGRESS',
        processGroup: { id: 'before-process' },
        payload: { mode, phase: 'STARTED' }
      });
      const blocks = conversationWorkProcessBlocks(
        [turn([before, compact])],
        [{ id: runId, status: 'RUNNING' }]
      );
      expect(blocks).toHaveLength(mode === 'BACKGROUND' ? 1 : 2);
      expect(blocks[0]).toMatchObject({
        groupId: 'before-process',
        sealed: false,
        active: true,
        status: 'running',
        latestWork: { id: 'before' }
      });
      if (mode !== 'BACKGROUND') {
        expect(blocks[1]?.groupId).toBeUndefined();
        expect(blocks[1]?.entries[0]?.displayItem.id).toBe(compact.id);
      }

      const installed = conversationWorkProcessBlocks(
        [
          turn([before, { ...compact, status: 'COMPLETED', payload: { mode, phase: 'COMPLETED' } }])
        ],
        [{ id: runId, status: 'RUNNING' }]
      );
      expect(installed).toHaveLength(2);
      expect(installed[0]).toMatchObject({
        id: blocks[0]?.id,
        sealed: false,
        active: true,
        latestWork: { id: 'before' }
      });
      expect(installed[0]?.entries.map(({ displayItem }) => displayItem.id)).toEqual(['before']);
      expect(installed[1]?.groupId).toBeUndefined();
      expect(installed[1]?.entries[0]?.displayItem.id).toBe('compact');
      if (mode !== 'BACKGROUND') expect(installed[1]?.id).toBe(blocks[1]?.id);
    }
  );

  it('keeps unassigned compaction records visible without creating or sealing a process', () => {
    const work = item('work', 'tool_call', { processGroup: { id: 'work', isStart: true } });
    const compact = (id: string, trigger?: string) =>
      item(id, 'context_compaction', { payload: { phase: 'COMPLETED', trigger } });
    const legacy = compact('legacy');
    const automatic = compact('automatic', 'AUTOMATIC');
    const manual = compact('manual', 'MANUAL');
    const [active, flatLegacy, flatAutomatic, flatManual] = conversationWorkProcessBlocks(
      [turn([work, legacy, automatic]), turn([manual], { id: 'manual-turn', runId: 'manual-run' })],
      [{ id: runId, status: 'RUNNING' }]
    );
    expect(active).toMatchObject({ groupId: 'work', active: true, sealed: false });
    expect(flatLegacy?.groupId).toBeUndefined();
    expect(flatLegacy?.entries[0]?.displayItem.id).toBe('legacy');
    expect(flatAutomatic?.groupId).toBeUndefined();
    expect(flatAutomatic?.entries[0]?.displayItem.id).toBe('automatic');
    expect(flatManual?.groupId).toBeUndefined();
    expect(flatManual?.entries[0]?.displayItem.id).toBe('manual');
  });

  it('keeps reasoning and task snapshots aggregated across a separate Compact row', () => {
    const group = { id: 'work' };
    const reasoning = (id: string, isStart = false) =>
      item(id, 'reasoning', {
        processGroup: { ...group, ...(isStart ? { isStart: true as const } : {}) },
        payload: { sections: [{ text: id }] }
      });
    const todo = (id: string) =>
      item(id, 'todo_list', {
        processGroup: group,
        payload: { items: [{ text: id, status: 'PENDING' }] }
      });
    const [work, compact] = conversationWorkProcessBlocks([
      turn([
        reasoning('before', true),
        todo('old-tasks'),
        item('compact', 'context_compaction', {
          processGroup: group,
          payload: { phase: 'COMPLETED', trigger: 'AUTOMATIC' }
        }),
        reasoning('after'),
        todo('new-tasks')
      ])
    ]);
    expect(work?.entries.map(({ displayItem }) => displayItem)).toMatchObject([
      { type: 'reasoning_group', items: [{ id: 'before' }, { id: 'after' }] },
      { type: 'item', id: 'new-tasks' }
    ]);
    expect(compact?.groupId).toBeUndefined();
    expect(compact?.entries[0]?.displayItem.id).toBe('compact');
  });

  it('only renders the footer of the mounted session when turn ids coincide', () => {
    const first = turn([item('first', 'command_execution')]);
    const second = turn([item('second', 'command_execution')], { sessionId: 'session-2' });
    const { blocks } = conversationWorkProcessProjection(
      [first, second],
      [second],
      [],
      new Set([first.id])
    );
    expect(blocks.map((block) => block.id)).toEqual(['session-2:second', `duration:${second.id}`]);
  });

  it('keeps full process facts and budget while materializing only the rendered suffix', () => {
    const items: ConversationItem[] = [
      {
        ...item('start', 'command_execution', { processGroup: { id: 'p', isStart: true } }),
        startedAt: 100
      },
      item('summary', 'reasoning', {
        processGroup: { id: 'p' },
        payload: { representation: 'summary', sections: [{ text: '**Earlier summary**' }] }
      }),
      { ...item('end', 'command_execution', { processGroup: { id: 'p' } }), completedAt: 500 },
      item('reply', 'assistant_message', { payload: { text: 'Done' } })
    ];
    const turns = [turn(items, { status: 'SUCCEEDED' })];
    const rendered = [turn(items.slice(2), { status: 'SUCCEEDED' })];
    const full = conversationWorkProcessBlocks(turns);
    const { blocks, metadataBlocks } = conversationWorkProcessProjection(turns, rendered);
    const expected = processBlock(full, 'p');
    const actual = processBlock(blocks, 'p');
    expect({ ...actual, entries: [] }).toEqual({ ...expected, entries: [] });
    expect(
      actual.entries
        .flatMap(({ displayItem }) =>
          'items' in displayItem ? displayItem.items : [displayItem.item]
        )
        .map((entry) => entry.id)
    ).toEqual(['end']);
    expect(actual.partial).toBe(false);
    expect(actual.durationMs).toBe(400);
    expect(actual.preview?.text).toBe('Earlier summary');
    expect(metadataBlocks.every((block) => block.entries.length === 0)).toBe(true);
    expect(nextConversationRenderItemCount(turns, 2, metadataBlocks, () => false, 8)).toBe(
      nextConversationRenderItemCount(turns, 2, full, () => false, 8)
    );
  });

  it('does not materialize hidden ordinary grouped payloads', () => {
    let payloadReads = 0;
    const hidden = item('hidden', 'command_execution', {
      processGroup: { id: 'p', isStart: true }
    });
    Object.defineProperty(hidden, 'payload', {
      get() {
        payloadReads++;
        return { command: 'hidden command' };
      }
    });
    const visible = item('visible', 'command_execution', { processGroup: { id: 'p' } });
    const turns = [turn([hidden, visible])];
    const projected = conversationWorkProcessProjection(turns, [turn([visible])]);
    expect(processBlock(projected.blocks, 'p').partial).toBe(false);
    expect(payloadReads).toBe(0);
    expect(processBlock(projected.blocks, 'p').entries).toHaveLength(1);
  });

  it('preserves active process facts and render budgets across progressive windows', () => {
    const items: ConversationItem[] = [
      item('start', 'command_execution', { processGroup: { id: 'p', isStart: true } }),
      item('thinking', 'reasoning', {
        processGroup: { id: 'p' },
        payload: { representation: 'summary', sections: [{ text: 'Earlier summary' }] }
      }),
      item('running', 'command_execution', {
        processGroup: { id: 'p' },
        status: 'IN_PROGRESS'
      }),
      item('reply', 'assistant_message', { payload: { text: 'Latest reply' } })
    ];
    const turns = [{ ...turn(items), runId: 'run' }];
    const runs = [{ id: 'run', status: 'RUNNING' as const }];
    const full = conversationWorkProcessBlocks(turns, runs);
    for (const count of [1, 2, 3, 4]) {
      const rendered = [{ ...turns[0]!, items: items.slice(-count) }];
      const projected = conversationWorkProcessProjection(turns, rendered, runs);
      const normalize = (
        blocks: readonly ReturnType<typeof conversationWorkProcessBlocks>[number][]
      ) =>
        blocks.map((block) => ({
          ...block,
          entries: block.entries.map(({ turn, displayItem }) => ({ turnId: turn.id, displayItem }))
        }));
      expect(
        normalize(conversationWorkProcessVisibleBlocks(rendered, projected.metadataBlocks))
      ).toEqual(normalize(projected.blocks));
      for (const visible of projected.blocks.filter((block) => block.groupId)) {
        const expected = full.find((block) => block.id === visible.id)!;
        expect({ ...visible, entries: [] }).toEqual({ ...expected, entries: [] });
      }
      for (const open of [undefined, false, true]) {
        expect(
          nextConversationRenderItemCount(turns, count, projected.metadataBlocks, () => open, 2)
        ).toBe(nextConversationRenderItemCount(turns, count, full, () => open, 2));
      }
    }
  });

  it('reuses reasoning projections across process grouping and keeps preview identity', () => {
    let sectionReads = 0;
    const reasoning = item('thinking', 'reasoning', {
      processGroup: { id: 'p', isStart: true },
      payload: { representation: 'visible_thinking' }
    });
    Object.defineProperty(reasoning.payload, 'sections', {
      get() {
        sectionReads++;
        return [{ text: 'Inspect the files, then verify' }];
      }
    });
    const blocks = conversationWorkProcessBlocks([turn([reasoning])]);
    const entry = blocks[0]!.entries[0]!.displayItem;
    expect(entry.type).toBe('reasoning_group');
    if (entry.type !== 'reasoning_group') throw new Error('Expected reasoning projection');
    expect(blocks[0]!.preview).toBe(entry.preview);
    expect(entry.preview?.text).toBe('Inspect the files');
    // reasoningSections checks the array and reads it once; grouping must not repeat it.
    expect(sectionReads).toBe(2);
  });

  it('keeps the live preview current while the single reasoning row prefers its public summary', () => {
    const blocks = conversationWorkProcessBlocks(
      [
        turn([
          item('summary', 'reasoning', {
            processGroup: { id: 'p', isStart: true },
            payload: {
              representation: 'summary',
              sections: [{ text: '✦ Root cause identified' }]
            }
          }),
          item('thinking', 'reasoning', {
            processGroup: { id: 'p' },
            payload: {
              representation: 'visible_thinking',
              sections: [{ text: 'So, verify the result.' }]
            }
          })
        ])
      ],
      [{ id: runId, status: 'RUNNING' }]
    );
    expect(blocks[0]?.preview).toEqual({
      id: 'thinking',
      text: 'So',
      representation: 'visible_thinking'
    });
    expect(blocks[0]?.status).toBe('running');
    expect(blocks[0]?.entries).toHaveLength(1);
    expect(blocks[0]?.entries[0]?.displayItem).toMatchObject({
      type: 'reasoning_group',
      id: 'summary',
      items: [{ id: 'summary' }, { id: 'thinking' }],
      text: '✦ Root cause identified\n\nSo, verify the result.',
      preview: { id: 'summary', text: '✦ Root cause identified', representation: 'summary' }
    });
    const withoutSummary = conversationWorkProcessBlocks([
      turn([
        item('thinking', 'reasoning', {
          processGroup: { id: 'p', isStart: true },
          payload: {
            representation: 'visible_thinking',
            sections: [{ text: 'Visible thinking' }]
          }
        })
      ])
    ]);
    expect(withoutSummary[0]?.preview).toEqual({
      id: 'thinking',
      text: 'Visible thinking',
      representation: 'visible_thinking'
    });
  });

  it('selects the latest valid preview per process across segments without borrowing other summaries', () => {
    const thought = (
      id: string,
      groupId: string,
      text: string,
      representation = 'visible_thinking'
    ) =>
      item(id, 'reasoning', {
        processGroup: { id: groupId },
        payload: { representation, sections: [{ text }] }
      });
    const blocks = conversationWorkProcessBlocks([
      turn([
        thought('old', 'first', 'Old thought: details'),
        thought('other-summary', 'other', '**Other summary**', 'summary')
      ]),
      turn(
        [
          thought('latest', 'first', 'Latest thought: details\n\nLater paragraph'),
          thought('empty-summary', 'first', ' \n\t', 'summary'),
          thought('empty', 'empty', ' ')
        ],
        { id: 'segment-2' }
      )
    ]);
    expect(processBlock(blocks, 'first').preview).toEqual({
      id: 'latest',
      text: 'Latest thought',
      representation: 'visible_thinking'
    });
    expect(processBlock(blocks, 'other').preview).toEqual({
      id: 'other-summary',
      text: 'Other summary',
      representation: 'summary'
    });
    expect(blocks.some((block) => block.groupId === 'empty')).toBe(false);
    const entries = processBlock(blocks, 'first').entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.displayItem).toMatchObject({
      preview: { id: 'latest', text: 'Latest thought' },
      text: 'Old thought: details\n\nLatest thought: details\n\nLater paragraph'
    });
  });

  it.each([
    ['SUCCEEDED', 'completed'],
    ['FAILED', 'incomplete'],
    ['CANCELLED', 'stopped']
  ])(
    'uses the authoritative %s Run outcome for an unfinished final process',
    (status, expected) => {
      const blocks = conversationWorkProcessBlocks(
        [
          turn([
            item('failed', 'tool_call', {
              processGroup: { id: 'p', isStart: true },
              status: 'FAILED',
              payload: { toolName: 'read' }
            })
          ])
        ],
        [{ id: runId, status }]
      );
      expect(blocks[0]?.status).toBe(expected);
      expect(blocks[0]?.entries[0]?.displayItem).toMatchObject({ items: [{ status: 'FAILED' }] });
      expect(blocks[0]).not.toHaveProperty('warning');
    }
  );

  it('keeps a completed earlier process separate from a later cancelled process', () => {
    const blocks = conversationWorkProcessBlocks(
      [
        turn([
          item('first', 'tool_call', {
            processGroup: { id: 'first', isStart: true },
            payload: { toolName: 'read' }
          }),
          item('prose', 'assistant_message', { payload: { text: 'Continue with the next step.' } }),
          item('last', 'tool_call', {
            processGroup: { id: 'last', isStart: true },
            status: 'IN_PROGRESS',
            payload: { toolName: 'exec' }
          })
        ])
      ],
      [{ id: runId, status: 'CANCELLED' }]
    );
    expect(processBlock(blocks, 'first').status).toBe('completed');
    expect(processBlock(blocks, 'last').status).toBe('stopped');
  });

  it.each([
    ['RUNNING', 'executing'],
    ['CANCELLING', 'stopping']
  ] as const)('keeps the current process active for %s', (status, label) => {
    const blocks = conversationWorkProcessBlocks(
      [
        turn([
          item('tool', 'tool_call', {
            processGroup: { id: 'p', isStart: true },
            status: 'IN_PROGRESS',
            payload: { toolName: 'exec' }
          })
        ])
      ],
      [{ id: runId, status }]
    );
    expect(blocks[0]).toMatchObject({ active: true, status: label });
  });

  it('does not call a final failed process complete merely because an error seals it', () => {
    const blocks = conversationWorkProcessBlocks(
      [
        turn([
          item('failed', 'tool_call', {
            processGroup: { id: 'p', isStart: true },
            status: 'FAILED',
            payload: { toolName: 'exec' }
          }),
          item('error', 'error', { payload: { message: 'Execution failed' } })
        ])
      ],
      [{ id: runId, status: 'FAILED' }]
    );
    expect(blocks[0]).toMatchObject({ sealed: true, active: false, status: 'incomplete' });
    expect(blocks[1]?.groupId).toBeUndefined();
  });

  it('reprojects the same process across segments at category anchors without merging item types', () => {
    const groupId = 'process-1';
    const firstSegment = turn([
      item('reasoning-1', 'reasoning', {
        processGroup: { id: groupId, isStart: true },
        payload: { representation: 'summary', sections: [{ text: 'Inspect the source.' }] }
      }),
      item('reasoning-2', 'reasoning', {
        processGroup: { id: groupId },
        payload: { representation: 'visible_thinking', sections: [{ text: 'Check the result.' }] }
      }),
      item('tool-1', 'tool_call', {
        processGroup: { id: groupId },
        status: 'IN_PROGRESS',
        payload: { toolName: 'read' }
      })
    ]);
    const nextPage = turn(
      [
        item('file-1', 'file_change', {
          processGroup: { id: groupId },
          payload: { changes: [{ path: 'src/example.ts', change: 'MODIFIED' }] }
        }),
        item('tool-2', 'tool_call', {
          processGroup: { id: groupId },
          payload: { toolName: 'write' }
        }),
        item('file-2', 'file_change', {
          processGroup: { id: groupId },
          payload: { changes: [{ path: 'src/other.ts', change: 'ADDED' }] }
        })
      ],
      { id: 'segment-2', segmentIndex: 1, status: 'SUCCEEDED' }
    );

    const blocks = conversationWorkProcessBlocks(
      [firstSegment, nextPage],
      [{ id: runId, status: 'RUNNING' }]
    );
    const process = processBlock(blocks, groupId);

    expect(blocks).toHaveLength(1);
    expect(process).toMatchObject({
      id: `${sessionId}:${groupId}`,
      partial: false,
      sealed: false,
      active: true,
      status: 'executing'
    });
    expect(process.entries.map(({ displayItem }) => displayItem.id)).toEqual([
      'reasoning-1',
      'tool-1',
      'file-1'
    ]);
    expect(process.entries.map(({ displayItem }) => displayItem.type)).toEqual([
      'reasoning_group',
      'tool_group',
      'file_change_group'
    ]);
    expect(
      process.entries.find(({ displayItem }) => displayItem.type === 'reasoning_group')?.displayItem
    ).toMatchObject({
      type: 'reasoning_group',
      id: 'reasoning-1',
      items: [{ id: 'reasoning-1' }, { id: 'reasoning-2' }],
      text: 'Inspect the source.\n\nCheck the result.'
    });
    expect(
      process.entries.find(({ displayItem }) => displayItem.type === 'tool_group')?.displayItem
    ).toMatchObject({
      type: 'tool_group',
      id: 'tool-1',
      items: [{ id: 'tool-1' }, { id: 'tool-2' }]
    });
    expect(
      process.entries.find(({ displayItem }) => displayItem.type === 'file_change_group')
        ?.displayItem
    ).toMatchObject({
      type: 'file_change_group',
      id: 'file-1',
      items: [{ id: 'file-1' }, { id: 'file-2' }]
    });
  });

  it('replaces task snapshots across pages of one process while retaining other processes', () => {
    const task = (id: string, group: string) =>
      item(id, 'todo_list', {
        processGroup: { id: group, isStart: true },
        payload: { items: [{ text: id, status: 'IN_PROGRESS' }] }
      });
    const first = turn([task('tasks-old', 'first')]);
    const latest = task('tasks-latest', 'first');
    const next = turn([latest, task('other-tasks', 'second')], {
      id: 'segment-2',
      segmentIndex: 1
    });
    const records = [first, next];
    const original = structuredClone(records);
    const initial = conversationWorkProcessBlocks([first]);
    expect(processBlock(initial, 'first').entries.map(({ displayItem }) => displayItem.id)).toEqual(
      ['tasks-old']
    );
    const full = conversationWorkProcessBlocks(records);
    expect(processBlock(full, 'first').entries).toEqual([
      { turn: next, displayItem: { type: 'item', id: latest.id, item: latest } }
    ]);
    expect(processBlock(full, 'second').entries.map(({ displayItem }) => displayItem.id)).toEqual([
      'other-tasks'
    ]);
    // Backfilling the old page must not resurrect the superseded snapshot.
    const mounted = conversationWorkProcessProjection(records, [next]);
    const backfilled = conversationWorkProcessVisibleBlocks(records, mounted.metadataBlocks);
    expect(processBlock(backfilled, 'first').entries).toEqual(processBlock(full, 'first').entries);
    expect(records).toEqual(original);
  });

  it('groups Node-projected collaboration records within their original process', () => {
    const groupId = 'agent-process';
    const first = item('agent-first', 'tool_call', {
      processGroup: { id: groupId, isStart: true },
      status: 'IN_PROGRESS',
      payload: { toolName: 'agent_start', agentOperation: { action: 'START', targets: [] } }
    });
    const second = item('agent-second', 'tool_call', {
      processGroup: { id: groupId },
      status: 'FAILED',
      payload: {
        toolName: 'agent_wait',
        agentOperation: { action: 'WAIT', targets: [{ agentId: 'other' }] }
      }
    });
    const message = item('incoming', 'user_message', {
      processGroup: { id: groupId },
      payload: {
        text: `Status update.\n${serializeComposerTag('mar_session_origin', {
          sessionId: 'other-session',
          name: 'Reviewer',
          relation: 'other'
        })}`
      }
    });
    const human = item('human', 'user_message', { payload: { text: 'Human message' } });
    const reply = item('reply', 'assistant_message', { payload: { text: 'Current reply' } });
    const ordinaryTool = item('ordinary', 'tool_call', {
      processGroup: { id: groupId },
      payload: { toolName: 'ordinary' }
    });
    const warning = item('warning', 'warning', {
      processGroup: { id: groupId },
      payload: { message: 'A notice in the same process.' }
    });
    const segment = turn([first, warning, message, ordinaryTool, second, human, reply]);
    const later = turn(
      [{ ...second, id: 'next-agent', processGroup: { id: 'next-process', isStart: true } }],
      { id: 'segment-2', segmentIndex: 1 }
    );
    const blocks = conversationWorkProcessBlocks([segment, later]);
    const entries = processBlock(blocks, groupId).entries.map(({ displayItem }) => displayItem);
    expect(entries.map(({ type }) => type)).toEqual(['item', 'tool_group', 'subagent_group']);
    expect(entries[0]).toMatchObject({ item: warning });
    expect(entries[2]).toMatchObject({ id: 'agent-first', items: [first, message, second] });
    expect(blocks.slice(1).map(({ entries }) => entries[0]?.displayItem.id)).toEqual([
      'human',
      'reply',
      'next-agent'
    ]);
    const partial = conversationWorkProcessProjection([segment, later], [later]);
    expect(partial.blocks).toEqual([blocks.at(-1)]);
    expect(conversationWorkProcessVisibleBlocks([segment, later], partial.metadataBlocks)).toEqual(
      blocks
    );
  });

  it('keeps an unknown prefix without process metadata flat instead of inferring membership', () => {
    const blocks = conversationWorkProcessBlocks([
      turn([
        item('unknown-prefix', 'unknown', { payload: { summary: 'Older record unavailable.' } }),
        item('unassigned-tool', 'tool_call', { payload: { toolName: 'read' } })
      ])
    ]);

    expect(
      blocks.map(({ groupId, entries }) => [
        groupId,
        entries.map(({ displayItem }) => displayItem.id)
      ])
    ).toEqual([
      [undefined, ['unknown-prefix']],
      [undefined, ['unassigned-tool']]
    ]);
    expect(blocks.every((block) => block.partial === false && block.sealed)).toBe(true);
  });

  it('keeps approvals outside the parent process and starts a new process afterward', () => {
    const parentId = 'process-parent';
    const nextId = 'process-next';
    const blocks = conversationWorkProcessBlocks([
      turn([
        item('tool-parent', 'tool_call', {
          processGroup: { id: parentId, isStart: true },
          status: 'IN_PROGRESS',
          payload: { toolName: 'edit' }
        }),
        item('approval-1', 'approval_request', {
          parentItemId: 'tool-parent',
          status: 'PENDING',
          payload: { approvalId: 'approval-1' }
        }),
        item('tool-next', 'tool_call', {
          processGroup: { id: nextId, isStart: true },
          status: 'IN_PROGRESS',
          payload: { toolName: 'test' }
        })
      ])
    ]);

    expect(
      blocks.map(({ groupId, entries }) => [
        groupId,
        entries.map(({ displayItem }) => displayItem.id)
      ])
    ).toEqual([
      [parentId, ['tool-parent']],
      [undefined, ['approval-1']],
      [nextId, ['tool-next']]
    ]);
    expect(processBlock(blocks, parentId).sealed).toBe(true);
  });

  it('seals at later prose but keeps an in-progress tool active from its authoritative Run', () => {
    const groupId = 'process-active';
    const segment = turn(
      [
        item('tool-running', 'tool_call', {
          processGroup: { id: groupId, isStart: true },
          status: 'IN_PROGRESS',
          payload: { toolName: 'read' }
        }),
        item('assistant-reply', 'assistant_message', {
          payload: { text: 'The first result is ready.' }
        })
      ],
      { status: 'SUCCEEDED' }
    );

    const active = processBlock(
      conversationWorkProcessBlocks([segment], [{ id: runId, status: 'RUNNING' }]),
      groupId
    );
    expect(active).toMatchObject({ sealed: true, active: true });
    expect(active.entries.map(({ displayItem }) => displayItem.id)).toEqual(['tool-running']);

    const ended = processBlock(
      conversationWorkProcessBlocks([segment], [{ id: runId, status: 'SUCCEEDED' }]),
      groupId
    );
    expect(ended).toMatchObject({ sealed: true, active: false });
  });

  it('clears partial when the group start arrives without changing its identity', () => {
    const groupId = 'process-partial';
    const suffix = item('tool-later', 'tool_call', {
      processGroup: { id: groupId },
      payload: { toolName: 'write' }
    });
    const partial = processBlock(
      conversationWorkProcessBlocks([turn([suffix], { runId: null })]),
      groupId
    );
    expect(partial).toMatchObject({ partial: true, id: `${sessionId}:${groupId}` });

    const complete = processBlock(
      conversationWorkProcessBlocks([
        turn(
          [
            item('reasoning-first', 'reasoning', {
              processGroup: { id: groupId, isStart: true },
              payload: {
                representation: 'visible_thinking',
                sections: [{ text: 'Earlier history arrived.' }]
              }
            }),
            suffix
          ],
          { runId: null }
        )
      ]),
      groupId
    );
    expect(complete).toMatchObject({ partial: false, id: partial.id });
    expect(complete.entries.map(({ displayItem }) => displayItem.id)).toEqual([
      'reasoning-first',
      'tool-later'
    ]);
  });

  it('keeps failed tools in details without escalating a historical group', () => {
    const groupId = 'process-warning';
    const blocks = conversationWorkProcessBlocks([
      turn([
        item('tool-failed', 'tool_call', {
          processGroup: { id: groupId, isStart: true },
          status: 'FAILED',
          payload: { toolName: 'write' }
        })
      ])
    ]);

    expect(processBlock(blocks, groupId)).toMatchObject({ status: 'history', active: false });
  });

  it('retains the live Run association when an earlier native page joins the same process', () => {
    const prefix = turn(
      [
        item('first', 'reasoning', {
          processGroup: { id: 'joined', isStart: true },
          payload: { sections: [{ text: 'Earlier reasoning' }] }
        })
      ],
      { id: 'older', runId: null }
    );
    const latest = turn(
      [
        item('latest', 'tool_call', {
          processGroup: { id: 'joined' },
          status: 'IN_PROGRESS',
          payload: { toolName: 'read' }
        })
      ],
      { id: 'latest' }
    );
    expect(
      processBlock(
        conversationWorkProcessBlocks([prefix, latest], [{ id: runId, status: 'RUNNING' }]),
        'joined'
      )
    ).toMatchObject({ runId, active: true, status: 'executing' });
    expect(
      processBlock(
        conversationWorkProcessBlocks([prefix, latest], [{ id: runId, status: 'SUCCEEDED' }]),
        'joined'
      )
    ).toMatchObject({ runId, active: false, status: 'completed' });
  });

  it.each([
    [1000, 4500, 3500],
    [0, 0, 0],
    [5000, 1000, undefined],
    [null, 4500, undefined],
    [1000, null, undefined],
    [Number.NaN, 4500, undefined]
  ])(
    'measures process endpoint records without inventing missing time (%s, %s)',
    (start, end, expected) => {
      const first = {
        ...item('first', 'tool_call', { processGroup: { id: 'timed', isStart: true } }),
        startedAt: start
      };
      const last = {
        ...item('last', 'tool_call', { processGroup: { id: 'timed' } }),
        completedAt: end
      };
      const block = processBlock(
        conversationWorkProcessBlocks([turn([first, last], { status: 'SUCCEEDED' })]),
        'timed'
      );
      expect(block.durationMs).toBe(expected);
    }
  );

  it('uses the endpoint alternate timestamps, but not an incomplete historical prefix', () => {
    const first = {
      ...item('first', 'tool_call', { processGroup: { id: 'timed', isStart: true } }),
      completedAt: 1000
    };
    const last = {
      ...item('last', 'tool_call', { processGroup: { id: 'timed' } }),
      startedAt: 5000
    };
    expect(
      processBlock(conversationWorkProcessBlocks([turn([first, last])]), 'timed').durationMs
    ).toBe(4000);
    const partial = { ...first, processGroup: { id: 'timed' } };
    expect(
      processBlock(conversationWorkProcessBlocks([turn([partial, last])]), 'timed').durationMs
    ).toBeUndefined();
  });

  it('ticks active processes and recalculates from records when finished or unsynchronized', () => {
    const records = [
      {
        ...item('first', 'reasoning', {
          processGroup: { id: 'timed', isStart: true },
          payload: { sections: [{ text: 'Reviewing the change' }] }
        }),
        startedAt: 1000
      },
      {
        ...item('last', 'tool_call', { processGroup: { id: 'timed' } }),
        startedAt: 2000,
        completedAt: 3500
      }
    ];
    const block = {
      ...processBlock(conversationWorkProcessBlocks([turn(records)]), 'timed'),
      active: true
    };
    expect(conversationProcessDuration(block, 5000, true)).toBe(4000);
    expect(conversationProcessDuration(block, 6000, true)).toBe(5000);
    expect(conversationProcessDuration(block, 6000, false)).toBe(2500);
    expect(conversationProcessDuration({ ...block, active: false }, 6000, true)).toBe(2500);
    expect(conversationProcessDuration({ ...block, active: false }, 9000, true)).toBe(2500);
    const { durationMs: _duration, ...starting } = block;
    const { startedAt: _start, ...withoutOrigin } = starting;
    expect(conversationProcessDuration(withoutOrigin, 6000, true)).toBeUndefined();
    expect(conversationProcessDuration(block, 500, true)).toBe(2500);
    expect(conversationProcessDuration(starting, 2000, true)).toBe(1000);
  });

  it('retains source endpoints and the latest activity when category groups move', () => {
    const processGroup = { id: 'moving' };
    const block = processBlock(
      conversationWorkProcessBlocks([
        turn([
          {
            ...item('tool-first', 'tool_call', {
              processGroup: { ...processGroup, isStart: true }
            }),
            startedAt: 1000,
            completedAt: 1500
          },
          {
            ...item('command', 'command_execution', { processGroup }),
            startedAt: 2000,
            completedAt: 2500
          },
          {
            ...item('tool-last', 'tool_call', { processGroup }),
            startedAt: 3000,
            completedAt: 4000
          }
        ])
      ]),
      'moving'
    );
    expect(block.entries.map(({ displayItem }) => displayItem.id)).toEqual([
      'command',
      'tool-first'
    ]);
    expect(block.startedAt).toBe(1000);
    expect(block.durationMs).toBe(3000);
    expect(block.latestWork?.id).toBe('tool-last');
    expect(conversationProcessDuration({ ...block, active: true }, 6000, true)).toBe(5000);
  });

  it.each([
    ['SUCCEEDED', 'completed'],
    ['FAILED', 'incomplete'],
    ['CANCELLED', 'stopped'],
    ['RUNNING', 'history']
  ])('uses terminal history facts without reviving a missing Run: %s', (status, expected) => {
    const blocks = conversationWorkProcessBlocks([
      turn(
        [
          item('read', 'tool_call', {
            processGroup: { id: 'history', isStart: true },
            status: 'IN_PROGRESS',
            payload: { toolName: 'read' }
          })
        ],
        { runId: null, status }
      )
    ]);
    expect(processBlock(blocks, 'history')).toMatchObject({ status: expected, active: false });
  });
});
