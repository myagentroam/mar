import { directories } from './support/native-session-history-fixture.js';
import { appendFile, mkdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  discoverAllNativeSessions,
  discoverNativeSessions,
  readNativeSession
} from '../../src/native-session-history.js';
import type { NativeTranscriptItem } from '../../src/native-transcript-model.js';
import type { NodeAgentSession } from '../../src/database.js';
import { nativeConversationPage } from '../../src/session/runner-native-session-parsers.js';
import { claudeAssistantBlocks } from '../../src/runner/claude/conversation-parser.js';
import { projectConversationWorkProcesses } from '../../src/session/runtime/work-process.js';

describe('native session history adapter', () => {
  it('keeps sourced native Item IDs stable when content changes or sibling blocks arrive', () => {
    const session = { id: 'session', runner: 'claude-code' } as NodeAgentSession;
    const user = {
      kind: 'message' as const,
      role: 'USER' as const,
      text: 'Inspect.',
      nativeId: 'user',
      createdAt: 1
    };
    const thought = {
      kind: 'reasoning_summary' as const,
      nativeId: 'assistant',
      sourceItemId: 'block-0',
      sections: [{ index: 0, text: 'Inspect.' }],
      createdAt: 2
    };
    const text = {
      kind: 'message' as const,
      role: 'ASSISTANT' as const,
      nativeId: 'assistant',
      sourceItemId: 'block-1',
      text: 'Working.',
      createdAt: 2
    };
    const history = {
      runner: 'claude-code' as const,
      externalSessionId: 'session',
      cwd: '/workspace',
      digest: 'test',
      lastActivityAt: 2
    };
    const project = (items: readonly NativeTranscriptItem[]) =>
      nativeConversationPage(session, { ...history, items }, {}).turns[0]!.items;
    const initial = project([user, thought]);
    const expanded = project([
      user,
      { ...thought, sections: [{ index: 0, text: 'Inspect the files.' }] },
      text
    ]);
    const updated = project([user, thought, { ...text, text: 'Finished.' }]);
    expect(expanded[1]?.id).toBe(initial[1]?.id);
    expect(updated[1]?.id).toBe(initial[1]?.id);
    expect(updated[2]?.id).toBe(expanded[2]?.id);
    expect(expanded[1]?.id).not.toBe(expanded[2]?.id);
    const { nativeId: _nativeId, ...partialThought } = thought;
    expect(
      project([{ ...partialThought, sections: [{ index: 0, text: 'Updated.' }] }])[0]?.id
    ).toBe(project([partialThought])[0]?.id);
  });
  it('preserves Claude public thinking and mixed block order with SDK source identities', async () => {
    const home = join(tmpdir(), `mar-native-claude-blocks-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.claude', 'projects', 'workspace');
    await mkdir(directory, { recursive: true });
    const assistant = {
      type: 'assistant',
      uuid: 'assistant-record',
      message: {
        content: [
          { type: 'thinking', thinking: 'Inspect first.', signature: 'private-signature' },
          { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'a.ts' } },
          { type: 'text', text: 'Now verify.' },
          { type: 'redacted_thinking', data: 'private-redacted' },
          { type: 'thinking', thinking: '  ' },
          { type: 'tool_use', id: 'read-2', name: 'Read', input: { file_path: 'b.ts' } }
        ]
      }
    };
    await writeFile(
      join(directory, 'blocks.jsonl'),
      [
        { type: 'user', uuid: 'user-record', message: { role: 'user', content: 'Inspect.' } },
        assistant
      ]
        .map((record) =>
          JSON.stringify({ sessionId: 'blocks', cwd: '/workspace/current', ...record })
        )
        .join('\n')
    );
    await discoverNativeSessions('claude-code', '/workspace/current');
    const history = await readNativeSession('claude-code', '/workspace/current', 'blocks');
    expect(history).toBeDefined();
    const page = nativeConversationPage(
      { id: 'session', runner: 'claude-code' } as NodeAgentSession,
      history!,
      {}
    );
    const turn = projectConversationWorkProcesses(page.turns[0]!);
    expect(turn.items.map((item) => item.kind)).toEqual([
      'user_message',
      'reasoning',
      'tool_call',
      'assistant_message',
      'tool_call'
    ]);
    const sources = claudeAssistantBlocks(assistant).map((block) => block.sourceItemId);
    expect(turn.items.slice(1).map((item) => item.sourceItemId)).toEqual([
      sources[0],
      sources[1],
      sources[2],
      sources[5]
    ]);
    expect(turn.items[1]?.payload).toEqual({
      representation: 'visible_thinking',
      sections: [{ index: 0, text: 'Inspect first.' }]
    });
    expect(turn.items[1]?.processGroup?.id).toBeDefined();
    expect(turn.items[1]?.processGroup?.id).toBe(turn.items[2]?.processGroup?.id);
    expect(turn.items[4]?.processGroup?.id).not.toBe(turn.items[2]?.processGroup?.id);
    expect(JSON.stringify(history)).not.toContain('private-signature');
    expect(JSON.stringify(history)).not.toContain('private-redacted');
  });
  it('keeps Claude subagent identity stable when earlier turns fall outside the requested page', () => {
    const tool = (id: string, toolName: string, input: unknown, output: unknown) => ({
      kind: 'tool_call' as const,
      toolUseId: id,
      toolName,
      input,
      inputSummary: JSON.stringify(input),
      inputTruncated: false,
      outputSummary: JSON.stringify(output),
      outputTruncated: false,
      failed: false,
      createdAt: 1
    });
    const session = { id: 'session', runner: 'claude-code' } as NodeAgentSession;
    const history = {
      runner: 'claude-code' as const,
      externalSessionId: 'session',
      cwd: '/workspace',
      digest: 'test',
      lastActivityAt: 1,
      items: [
        { kind: 'message' as const, role: 'USER' as const, text: 'Start', createdAt: 1 },
        tool('start', 'Agent', { description: 'Review' }, { agentId: 'child' }),
        { kind: 'message' as const, role: 'USER' as const, text: 'Check', createdAt: 2 },
        tool('wait', 'TaskOutput', { task_id: 'child', block: true }, 'Still running')
      ]
    };
    const full = nativeConversationPage(session, history, { limit: 2 }).turns.at(-1)?.items.at(-1);
    const page = nativeConversationPage(session, history, { limit: 1 }).turns.at(-1)?.items.at(-1);
    expect(full?.payload).toMatchObject({
      subagentId: 'child',
      subagentOperation: 'STATUS',
      title: 'Review'
    });
    expect(page?.payload).toEqual(full?.payload);
  });
  it('links Claude subagent controls by confirmed identities in native history', () => {
    const tool = (id: string, name: string, input: unknown, output: unknown) => ({
      kind: 'tool_call' as const,
      toolUseId: id,
      toolName: name,
      input,
      inputSummary: JSON.stringify(input),
      inputTruncated: false,
      outputSummary: JSON.stringify(output),
      outputTruncated: false,
      failed: false,
      createdAt: 1
    });
    const page = nativeConversationPage(
      { id: 'session', runner: 'claude-code' } as NodeAgentSession,
      {
        runner: 'claude-code',
        externalSessionId: 'session',
        cwd: '/workspace',
        digest: 'test',
        lastActivityAt: 1,
        items: [
          tool('start', 'Agent', { description: 'Review' }, { agentId: 'child' }),
          tool('wait', 'TaskOutput', { task_id: 'child', block: true }, {}),
          tool('shell', 'TaskStop', { task_id: 'shell' }, { task_type: 'local_bash' })
        ]
      },
      {}
    );
    const items = page.turns.flatMap((turn) => turn.items);
    expect(items[0]?.payload).toMatchObject({ subagentId: 'child', subagentOperation: 'START' });
    expect(items[1]?.payload).toMatchObject({
      subagentId: 'child',
      subagentOperation: 'STATUS',
      subagentWait: true,
      title: 'Review'
    });
    expect(items[2]?.payload).not.toHaveProperty('subagentOperation');
  });
  it('preserves the complete managed Claude Turn when native history backfills only part of the Agent response', () => {
    const session = {
      id: 'claude-partial-history',
      runner: 'claude-code',
      externalSessionId: 'claude-partial-history'
    } as NodeAgentSession;
    const runtimeTurn = {
      id: 'managed-claude-partial-turn',
      sessionId: session.id,
      runId: 'run-claude-partial',
      userItemId: 'local-user',
      status: 'SUCCEEDED',
      model: null,
      effort: null,
      access: null,
      startedAt: 10,
      completedAt: 30,
      items: [
        {
          id: 'local-user',
          sessionId: session.id,
          turnId: 'managed-claude-partial-turn',
          runId: 'run-claude-partial',
          parentItemId: null,
          sourceSequence: 1,
          revision: 1,
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { text: 'hello', clientMessageId: 'claude-partial-message' },
          startedAt: 10,
          completedAt: 10
        },
        ...['First live message', 'Second live message', 'Third live message'].map(
          (text, index) => ({
            id: `run-claude-partial:assistant:${index + 2}`,
            sessionId: session.id,
            turnId: 'managed-claude-partial-turn',
            runId: 'run-claude-partial',
            parentItemId: null,
            sourceSequence: index + 2,
            revision: 1,
            kind: 'assistant_message' as const,
            status: 'COMPLETED' as const,
            payload: { text, format: 'markdown', model: null },
            startedAt: 11 + index,
            completedAt: 11 + index
          })
        )
      ]
    } as const;

    const page = nativeConversationPage(
      session,
      {
        runner: 'claude-code',
        externalSessionId: 'claude-partial-history',
        cwd: '/workspace',
        digest: 'claude-partial-history',
        lastActivityAt: 11,
        items: [
          { kind: 'message', role: 'USER', text: 'hello', createdAt: 10 },
          { kind: 'message', role: 'ASSISTANT', text: 'First', createdAt: 11 }
        ]
      },
      { limit: 30 },
      [runtimeTurn as never]
    );

    expect(
      page.turns[0]?.items
        .filter((item) => item.kind === 'assistant_message')
        .map((item) => (item.payload as { text?: string }).text)
    ).toEqual(['First live message', 'Second live message', 'Third live message']);
  });
  it.each(['codex', 'claude-code'] as const)(
    '%s preserves the final non-image attachment prompt from native history after a Node restart',
    (runner) => {
      const runnerInput =
        'Read the attachment\n\nAttachments available in the Workspace:\n- .mar/temp-files/run/notes.pdf';
      const session = {
        id: `${runner}-attachment-history`,
        runner,
        externalSessionId: `${runner}-attachment-history`,
        cwd: '/workspace'
      } as NodeAgentSession;
      const page = nativeConversationPage(
        session,
        {
          runner,
          externalSessionId: session.externalSessionId!,
          cwd: session.cwd,
          digest: `${runner}-attachment-history`,
          lastActivityAt: 11,
          items: [
            { kind: 'message', role: 'USER', text: runnerInput, createdAt: 10 },
            { kind: 'message', role: 'ASSISTANT', text: 'Attachment read', createdAt: 11 }
          ]
        },
        { limit: 30 }
      );

      const user = page.turns[0]?.items.find((item) => item.kind === 'user_message');
      expect(user?.payload).toMatchObject({ text: runnerInput });
    }
  );
  it('merges a Codex attachment marker into the current local message while preserving the image', () => {
    const session = {
      id: 'codex-image-echo',
      runner: 'codex',
      externalSessionId: 'codex-image-echo',
      cwd: '/workspace'
    } as NodeAgentSession;
    const page = nativeConversationPage(
      session,
      {
        runner: 'codex',
        externalSessionId: 'codex-image-echo',
        cwd: '/workspace',
        digest: 'codex-image-echo',
        lastActivityAt: 11,
        items: [
          {
            kind: 'message',
            role: 'USER',
            text: 'Add a down arrow icon\n<image name=[Image #1] path="/tmp/myagentroam-attachment-example/1.png">\n</image>',
            createdAt: 10
          },
          { kind: 'message', role: 'ASSISTANT', text: 'Processed', createdAt: 11 }
        ]
      },
      { limit: 30 },
      [
        {
          id: 'runtime-turn',
          sessionId: session.id,
          runId: 'run-image-echo',
          userItemId: 'runtime-user',
          status: 'SUCCEEDED',
          model: null,
          effort: null,
          access: null,
          items: [
            {
              id: 'runtime-user',
              sessionId: session.id,
              turnId: 'runtime-turn',
              runId: 'run-image-echo',
              parentItemId: null,
              sourceSequence: null,
              revision: 0,
              kind: 'user_message',
              status: 'COMPLETED',
              payload: {
                clientMessageId: 'image-echo-message',
                text: 'Add a down arrow icon',
                contexts: [],
                delivery: 'ACCEPTED',
                attachments: [
                  {
                    name: '1.png',
                    mime: 'image/png',
                    runId: 'run-image-echo',
                    imageIndex: 0
                  }
                ]
              },
              startedAt: 10,
              completedAt: 10
            }
          ],
          startedAt: 10,
          completedAt: 11
        }
      ]
    );

    expect(page.turns).toHaveLength(1);
    expect(page.turns[0]?.items[0]?.payload).toMatchObject({
      clientMessageId: 'image-echo-message',
      text: 'Add a down arrow icon',
      attachments: [{ name: '1.png', imageIndex: 0 }]
    });
    expect(JSON.stringify(page.turns)).not.toContain('myagentroam-attachment');
  });
  it('converts Codex JSONL Composer image markers into internal attachment metadata', async () => {
    const home = join(tmpdir(), `mar-native-history-codex-image-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    const localPath = join(tmpdir(), 'myagentroam-attachment-history', '1.png');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'codex-image.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'codex-image', cwd: '/workspace/current' }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Add a down arrow icon' },
              {
                type: 'input_text',
                text: `<image name=[Image #1] path="${localPath}">`
              },
              { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' },
              { type: 'input_text', text: '</image>' }
            ]
          }
        })
      ].join('\n')
    );

    await discoverNativeSessions('codex', '/workspace/current');
    const history = await readNativeSession('codex', '/workspace/current', 'codex-image');
    expect(history).toMatchObject({
      title: 'Add a down arrow icon',
      items: [
        {
          kind: 'message',
          role: 'USER',
          text: 'Add a down arrow icon',
          imageAttachments: [{ localPath, mime: 'image/png' }]
        }
      ]
    });
    const session = {
      id: 'codex-image',
      runner: 'codex',
      externalSessionId: 'codex-image',
      cwd: '/workspace/current'
    } as NodeAgentSession;
    const page = nativeConversationPage(session, history!, {}, [], () => [
      { name: 'image.png', mime: 'image/png', runId: 'run-image', imageIndex: 0 }
    ]);
    expect(page.turns[0]?.items[0]?.payload).toMatchObject({
      text: 'Add a down arrow icon',
      attachments: [{ runId: 'run-image', imageIndex: 0 }]
    });
  });
  it('projects Codex task IDs as native Rewind boundaries', async () => {
    const home = join(tmpdir(), `mar-native-history-codex-rewind-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'codex-rewind.jsonl'),
      [
        { type: 'session_meta', payload: { id: 'codex-rewind', cwd: '/workspace/current' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'setup-turn' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '# AGENTS.md instructions for /workspace/current <INSTRUCTIONS>context</INSTRUCTIONS>'
              }
            ]
          }
        },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'First' }]
          }
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'First answer' }]
          }
        },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Second' }]
          }
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Second answer' }]
          }
        }
      ]
        .map((record) => JSON.stringify(record))
        .join('\n')
    );

    await discoverNativeSessions('codex', '/workspace/current');
    const history = await readNativeSession('codex', '/workspace/current', 'codex-rewind');
    const session = {
      id: 'codex-rewind',
      runner: 'codex',
      externalSessionId: 'codex-rewind',
      cwd: '/workspace/current'
    } as NodeAgentSession;
    const page = nativeConversationPage(session, history!, {});
    expect(page.turns.map((turn) => turn.rewind)).toEqual([
      { before: null, after: 'turn-1' },
      { before: 'turn-1', after: 'turn-2' }
    ]);
    expect(nativeConversationPage(session, history!, { limit: 1 }).turns[0]?.rewind).toEqual({
      before: 'turn-1',
      after: 'turn-2'
    });
    expect(
      nativeConversationPage(session, { ...history!, truncated: true }, {}).turns.map(
        (turn) => turn.rewind
      )
    ).toEqual([undefined, { before: 'turn-1', after: 'turn-2' }]);
  });
  it.each(['codex', 'claude-code'] as const)(
    '%s reuses the global discovery snapshot across workspaces and refreshes only changed files after expiration',
    async (runner) => {
      const home = join(tmpdir(), `mar-native-discovery-cache-${runner}-${crypto.randomUUID()}`);
      directories.push(home);
      vi.stubEnv('HOME', home);
      const directory =
        runner === 'codex'
          ? join(home, '.codex', 'sessions', '2026', '08')
          : join(home, '.claude', 'projects', 'workspaces');
      await mkdir(directory, { recursive: true });
      const transcript = (id: string, cwd: string, title: string) =>
        runner === 'codex'
          ? [
              JSON.stringify({ type: 'session_meta', payload: { id, cwd } }),
              JSON.stringify({
                type: 'response_item',
                payload: { role: 'user', content: [{ type: 'input_text', text: title }] }
              })
            ].join('\n')
          : JSON.stringify({
              type: 'user',
              sessionId: id,
              cwd,
              message: { role: 'user', content: title }
            });
      const firstPath = join(directory, 'first.jsonl');
      const secondPath = join(directory, 'second.jsonl');
      await writeFile(firstPath, transcript('first', '/workspace/first', 'First workspace'));
      await writeFile(secondPath, transcript('second', '/workspace/second', 'Old title'));
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      await expect(discoverNativeSessions(runner, '/workspace/first')).resolves.toEqual([
        expect.objectContaining({ externalSessionId: 'first' })
      ]);
      await writeFile(secondPath, transcript('second', '/workspace/second', 'Refreshed title'));
      now += 14_999;
      await expect(discoverNativeSessions(runner, '/workspace/second')).resolves.toEqual([
        expect.objectContaining({ externalSessionId: 'second', title: 'Old title' })
      ]);

      now += 2;
      await expect(discoverNativeSessions(runner, '/workspace/second')).resolves.toEqual([
        expect.objectContaining({
          externalSessionId: 'second',
          title: 'Refreshed title'
        })
      ]);
      await expect(discoverNativeSessions(runner, '/workspace/first')).resolves.toEqual([
        expect.objectContaining({
          externalSessionId: 'first',
          title: 'First workspace'
        })
      ]);

      await unlink(secondPath);
      now += 15_001;
      await expect(discoverNativeSessions(runner, '/workspace/second')).resolves.toEqual([]);
    }
  );
  it('keeps the native history cursor anchored to the live snapshot and switches to the preceding byte window when a page is exhausted', () => {
    const session = {
      id: 'session-native-cursor',
      runner: 'codex',
      externalSessionId: 'native-cursor',
      cwd: '/workspace/current'
    } as NodeAgentSession;
    const history = {
      runner: 'codex' as const,
      externalSessionId: 'native-cursor',
      cwd: '/workspace/current',
      digest: 'digest',
      lastActivityAt: 4,
      truncated: true,
      windowStart: 100,
      windowEnd: 300,
      snapshotEnd: 500,
      fileAnchor: 'stable-anchor',
      anchorBytes: 4096,
      items: [
        {
          kind: 'message' as const,
          role: 'USER' as const,
          text: 'Question one',
          createdAt: 1
        },
        {
          kind: 'message' as const,
          role: 'ASSISTANT' as const,
          text: 'Answer one',
          createdAt: 2
        },
        {
          kind: 'message' as const,
          role: 'USER' as const,
          text: 'Question two',
          createdAt: 3
        },
        {
          kind: 'message' as const,
          role: 'ASSISTANT' as const,
          text: 'Answer two',
          createdAt: 4
        }
      ]
    };

    const latest = nativeConversationPage(session, history, { limit: 1 });
    const withinWindow = JSON.parse(Buffer.from(latest.nextCursor!, 'base64url').toString('utf8'));
    expect(withinWindow).toMatchObject({
      sessionId: session.id,
      snapshotEnd: 500,
      nextEnd: 300,
      fileAnchor: 'stable-anchor',
      anchorBytes: 4096,
      readLimit: 1,
      end: 1
    });

    const older = nativeConversationPage(session, history, {
      cursor: latest.nextCursor!,
      limit: 1
    });
    expect(JSON.parse(Buffer.from(older.nextCursor!, 'base64url').toString('utf8'))).toEqual({
      sessionId: session.id,
      snapshotEnd: 500,
      nextEnd: 100,
      fileAnchor: 'stable-anchor',
      anchorBytes: 4096,
      readLimit: 1
    });

    const reset = nativeConversationPage(
      session,
      { ...history, cursorReset: true },
      { cursor: latest.nextCursor!, limit: 1 }
    );
    expect(reset.turns[0]?.items[0]?.payload).toMatchObject({ text: 'Question two' });

    const shiftedWindow = nativeConversationPage(
      session,
      { ...history, windowStart: 200, windowEnd: 400, snapshotEnd: 600 },
      { limit: 1 }
    );
    expect(shiftedWindow.turns[0]?.id).toBe(latest.turns[0]?.id);
    expect(shiftedWindow.turns[0]?.items.map((item) => item.id)).toEqual(
      latest.turns[0]?.items.map((item) => item.id)
    );

    const appended = nativeConversationPage(
      session,
      {
        ...history,
        items: [
          ...history.items,
          {
            kind: 'message' as const,
            role: 'ASSISTANT' as const,
            text: 'Answer two appended in real time',
            createdAt: 5
          }
        ]
      },
      { limit: 1 }
    );
    expect(appended.turns[0]?.id).toBe(latest.turns[0]?.id);
    expect(appended.turns[0]?.items.slice(0, -1).map((item) => item.id)).toEqual(
      latest.turns[0]?.items.map((item) => item.id)
    );
  });
  it.each(['codex', 'claude-code'] as const)(
    '%s JSONL fallback groups the user message and following contiguous events into one Turn',
    (runner) => {
      const session = {
        id: `session-${runner}`,
        runner,
        externalSessionId: `native-${runner}`,
        cwd: '/workspace/current'
      } as NodeAgentSession;
      const page = nativeConversationPage(
        session,
        {
          runner,
          externalSessionId: `native-${runner}`,
          cwd: '/workspace/current',
          digest: 'digest',
          lastActivityAt: 4,
          items: [
            {
              kind: 'message',
              role: 'USER',
              text: 'Inspect the project',
              createdAt: 1,
              nativeId: 'user-1',
              ...(runner === 'claude-code' ? { rewindAfter: 'user-1' } : {})
            },
            {
              kind: 'tool_call',
              toolUseId: 'read-1',
              toolName: 'Read',
              input: { file_path: 'a.ts' },
              inputSummary: '{"file_path":"a.ts"}',
              inputTruncated: false,
              outputSummary: 'Content A',
              outputTruncated: false,
              failed: false,
              createdAt: 2
            },
            {
              kind: 'tool_call',
              toolUseId: 'read-2',
              toolName: 'Read',
              input: { file_path: 'b.ts' },
              inputSummary: '{"file_path":"b.ts"}',
              inputTruncated: false,
              outputSummary: 'Content B',
              outputTruncated: false,
              failed: false,
              createdAt: 3
            },
            {
              kind: 'message',
              role: 'ASSISTANT',
              text: 'Inspection complete',
              createdAt: 4,
              nativeId: 'assistant-1',
              ...(runner === 'claude-code' ? { rewindAfter: 'assistant-1' } : {})
            }
          ]
        },
        {}
      );

      expect(page.turns).toHaveLength(1);
      expect(page.turns[0]?.items.map((item) => item.kind)).toEqual([
        'user_message',
        'tool_call',
        'tool_call',
        'assistant_message'
      ]);
      expect(page.turns[0]?.rewind).toEqual(
        runner === 'claude-code' ? { before: null, after: 'assistant-1' } : undefined
      );
      expect(new Set(page.turns[0]?.items.map((item) => item.turnId))).toEqual(
        new Set([page.turns[0]?.id])
      );
    }
  );
  it('scans complete history before filtering by Workspace instead of truncating at a fixed file count', async () => {
    const home = join(tmpdir(), `mar-native-history-all-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    await Promise.all(
      Array.from({ length: 513 }, (_, index) => {
        const id = `session-${index}`;
        return writeFile(
          join(directory, `${id}.jsonl`),
          JSON.stringify({
            type: 'session_meta',
            payload: {
              session_id: id,
              cwd: index === 512 ? '/workspace/target' : '/workspace/other'
            }
          })
        );
      })
    );

    await expect(discoverAllNativeSessions('codex')).resolves.toHaveLength(513);
    await expect(discoverNativeSessions('codex', '/workspace/target')).resolves.toEqual([
      expect.objectContaining({ externalSessionId: 'session-512' })
    ]);
  });
  it('builds an index only for the current Workspace during discovery and reads details from one JSONL file', async () => {
    const home = join(tmpdir(), `mar-native-history-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    const path = join(directory, 'session-1.jsonl');
    await writeFile(
      path,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: {
            session_id: 'session-1',
            cwd: '/workspace/current'
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '# AGENTS.md instructions for /workspace/current <INSTRUCTIONS> injected context </INSTRUCTIONS>'
              }
            ]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<turn_aborted>internal interruption state</turn_aborted>'
              }
            ]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<subagent_notification>{"status":"completed"}</subagent_notification>'
              }
            ]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<environment_context><timezone>Asia/Shanghai</timezone></environment_context>'
              }
            ]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '<codex_internal_context source="goal">hidden</codex_internal_context>'
              }
            ]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [{ type: 'input_text', text: 'Title read from file' }]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'assistant',
            content: [{ type: 'output_text', text: 'First response' }]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'future_codex_item' }
        })
      ].join('\n')
    );

    const discovered = await discoverNativeSessions('codex', '/workspace/current');
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      externalSessionId: 'session-1',
      title: 'Title read from file'
    });

    const [detail, concurrentDetail] = await Promise.all([
      readNativeSession('codex', '/workspace/current', 'session-1'),
      readNativeSession('codex', '/workspace/current', 'session-1')
    ]);
    expect(concurrentDetail).toBe(detail);
    expect(detail?.items).toEqual([
      {
        kind: 'message',
        role: 'USER',
        text: 'Title read from file',
        createdAt: null
      },
      {
        kind: 'message',
        role: 'ASSISTANT',
        text: 'First response',
        createdAt: null
      },
      {
        kind: 'unknown',
        sourceEventType: 'codex:future_codex_item',
        label: 'Codex future_codex_item',
        createdAt: null
      }
    ]);
    expect(detail?.truncated).toBe(false);

    await appendFile(
      path,
      `\n${JSON.stringify({
        type: 'response_item',
        payload: {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Response after file changes' }]
        }
      })}`
    );
    await expect(
      readNativeSession('codex', '/workspace/current', 'session-1')
    ).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          kind: 'message',
          text: 'Response after file changes'
        })
      ])
    });
  });
  it('marks Codex JSONL records beyond the detail-read window instead of treating them as complete history', async () => {
    const home = join(tmpdir(), `mar-native-history-truncated-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'truncated.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'truncated', cwd: '/workspace/current' }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [{ type: 'input_text', text: `Large record${'x'.repeat(17 * 1024 * 1024)}` }]
          }
        })
      ].join('\n')
    );

    await discoverNativeSessions('codex', '/workspace/current');
    await expect(
      readNativeSession('codex', '/workspace/current', 'truncated')
    ).resolves.toMatchObject({
      truncated: true
    });
  });
  it('reads complete Codex JSONL history across windows using stable byte cursors', async () => {
    const home = join(tmpdir(), `mar-native-history-pages-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    const records: string[] = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'paged-history', cwd: '/workspace/current' }
      })
    ];
    for (let index = 0; index < 300; index += 1) {
      records.push(
        JSON.stringify({
          type: 'response_item',
          timestamp: index * 2 + 1,
          payload: {
            role: 'user',
            content: [{ type: 'input_text', text: `Question-${index}` }]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: index * 2 + 2,
          payload: {
            role: 'assistant',
            content: [{ type: 'output_text', text: `Answer-${index}` }]
          }
        })
      );
    }
    await writeFile(join(directory, 'paged-history.jsonl'), records.join('\n'));
    await discoverNativeSessions('codex', '/workspace/current');
    const session = {
      id: 'session-paged-history',
      runner: 'codex',
      externalSessionId: 'paged-history',
      cwd: '/workspace/current'
    } as NodeAgentSession;
    const questions: string[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      const decoded =
        cursor === undefined
          ? undefined
          : (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
              snapshotEnd?: number;
              nextEnd?: number;
              fileAnchor?: string;
              anchorBytes?: number;
            });
      const history = await readNativeSession(
        'codex',
        '/workspace/current',
        'paged-history',
        decoded?.snapshotEnd !== undefined &&
          decoded.nextEnd !== undefined &&
          decoded.fileAnchor !== undefined &&
          decoded.anchorBytes !== undefined
          ? {
              snapshotEnd: decoded.snapshotEnd,
              nextEnd: decoded.nextEnd,
              fileAnchor: decoded.fileAnchor,
              anchorBytes: decoded.anchorBytes
            }
          : undefined,
        10
      );
      expect(history).toBeDefined();
      const page = nativeConversationPage(session, history!, {
        ...(cursor === undefined ? {} : { cursor }),
        limit: 10
      });
      questions.unshift(
        ...page.turns.flatMap((turn) =>
          turn.items.flatMap((item) =>
            item.kind === 'user_message' &&
            typeof (item.payload as { text?: unknown }).text === 'string'
              ? [(item.payload as { text: string }).text]
              : []
          )
        )
      );
      cursor = page.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }
    expect(questions).toEqual(Array.from({ length: 300 }, (_, index) => `Question-${index}`));
  });
});
