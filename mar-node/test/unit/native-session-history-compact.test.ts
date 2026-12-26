import { directories } from './support/native-session-history-fixture.js';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  discoverNativeSessions,
  readNativeSession,
  removeNativeSession
} from '../../src/native-session-history.js';
import {
  claudeContextWindowTokens,
  readClaudeNativeContextUsage
} from '../../src/runner/claude/native-context-usage.js';
import { readCodexNativeContextUsage } from '../../src/runner/codex/native-context-usage.js';
import type { NodeAgentSession } from '../../src/database.js';
import { nativeConversationPage } from '../../src/session/runner-native-session-parsers.js';
import { projectConversationWorkProcesses } from '../../src/session/runtime/work-process.js';

describe('native session history adapter', () => {
  it('preserves structured Claude subagent identity without copying the raw result into history', async () => {
    const home = join(tmpdir(), `mar-native-claude-subagent-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.claude', 'projects', 'workspace');
    await mkdir(directory, { recursive: true });
    const record = (value: Record<string, unknown>) =>
      JSON.stringify({ sessionId: 'claude-subagent', cwd: '/workspace/current', ...value });
    await writeFile(
      join(directory, 'claude-subagent.jsonl'),
      [
        record({ type: 'user', message: { role: 'user', content: 'Review' } }),
        record({
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'start', name: 'Agent', input: { description: 'Review' } }
            ]
          }
        }),
        record({
          type: 'user',
          tool_use_result: { content: 'x'.repeat(12_000), agentId: 'child' },
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'start', content: 'Agent started' }]
          }
        }),
        record({
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'wait',
                name: 'TaskOutput',
                input: { task_id: 'child', block: true }
              }
            ]
          }
        }),
        record({
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'wait', content: 'Wait timed out' }]
          }
        })
      ].join('\n')
    );
    await discoverNativeSessions('claude-code', '/workspace/current');
    const history = await readNativeSession('claude-code', '/workspace/current', 'claude-subagent');
    expect(history).toBeDefined();
    const page = nativeConversationPage(
      { id: 'session', runner: 'claude-code' } as NodeAgentSession,
      history!,
      {}
    );
    const tools = page.turns
      .flatMap((turn) => turn.items)
      .filter((item) => item.kind === 'tool_call');
    expect(tools).toMatchObject([
      {
        payload: {
          subagentId: 'child',
          subagentOperation: 'START',
          output: { blocks: [{ channel: 'TEXT', text: 'Agent started' }] }
        }
      },
      {
        payload: {
          subagentId: 'child',
          subagentOperation: 'STATUS',
          title: 'Review',
          output: { blocks: [{ channel: 'TEXT', text: 'Wait timed out' }] }
        }
      }
    ]);
    expect(JSON.stringify(history)).not.toContain('x'.repeat(100));
  });
  it('normalizes Claude tool_use and user/tool_result into one tool card', async () => {
    const home = join(tmpdir(), `mar-native-history-claude-tools-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.claude', 'projects', 'workspace');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'claude-tools.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-tools',
          cwd: '/workspace/current',
          message: { role: 'user', content: 'Inspect the current directory' }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-tools',
          cwd: '/workspace/current',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-pwd', name: 'Bash', input: { command: 'pwd' } }]
          }
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-tools',
          cwd: '/workspace/current',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tool-pwd', content: '/workspace/current\n' }
            ]
          }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-tools',
          cwd: '/workspace/current',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Directory confirmed.' }]
          }
        })
      ].join('\n')
    );

    await discoverNativeSessions('claude-code', '/workspace/current');
    await expect(
      readNativeSession('claude-code', '/workspace/current', 'claude-tools')
    ).resolves.toMatchObject({
      title: 'Inspect the current directory',
      items: [
        { kind: 'message', role: 'USER', text: 'Inspect the current directory' },
        {
          kind: 'tool_call',
          toolUseId: 'tool-pwd',
          toolName: 'Bash',
          inputSummary: '{"command":"pwd"}',
          outputSummary: '/workspace/current\n',
          failed: false
        },
        { kind: 'message', role: 'ASSISTANT', text: 'Directory confirmed.' }
      ]
    });
  });
  it('preserves line breaks and table whitespace in Claude Agent Markdown', async () => {
    const home = join(tmpdir(), `mar-native-history-claude-markdown-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.claude', 'projects', 'workspace');
    await mkdir(directory, { recursive: true });
    const markdown =
      '## Project overview\n\n- First item\n- Second item\n\n| Module | Responsibility |\n| --- | --- |\n| Web | Console |';
    await writeFile(
      join(directory, 'claude-markdown.jsonl'),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-markdown',
        cwd: '/workspace/current',
        message: { role: 'assistant', content: [{ type: 'text', text: markdown }] }
      })
    );

    await discoverNativeSessions('claude-code', '/workspace/current');
    await expect(
      readNativeSession('claude-code', '/workspace/current', 'claude-markdown')
    ).resolves.toMatchObject({ items: [{ kind: 'message', role: 'ASSISTANT', text: markdown }] });
  });
  it('normalizes Codex custom_tool_call/function_call output into tool cards by shared call_id', async () => {
    const home = join(tmpdir(), `mar-native-history-codex-tools-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'codex-tools.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'codex-tools', cwd: '/workspace/current' }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            id: 'ctc-read',
            call_id: 'call-read',
            name: 'exec',
            input: 'const file = await tools.exec_command({ cmd: \'sed -n "1,4p" README.md\' });'
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            id: 'ctco-read',
            call_id: 'call-read',
            output: [
              { type: 'input_text', text: 'Script completed\nOutput:\n' },
              { type: 'input_text', text: '# README\n' }
            ]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            id: 'fc-wait',
            call_id: 'call-wait',
            name: 'wait',
            arguments: '{"cell_id":"task-1"}'
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            id: 'fco-wait',
            call_id: 'call-wait',
            output: [{ type: 'input_text', text: 'Script completed' }]
          }
        })
      ].join('\n')
    );

    await discoverNativeSessions('codex', '/workspace/current');
    await expect(
      readNativeSession('codex', '/workspace/current', 'codex-tools')
    ).resolves.toMatchObject({
      items: [
        {
          kind: 'tool_call',
          toolUseId: 'call-read',
          toolName: 'exec',
          inputSummary:
            'const file = await tools.exec_command({ cmd: \'sed -n "1,4p" README.md\' });',
          outputSummary: 'Script completed\nOutput:\n# README\n',
          failed: false
        },
        {
          kind: 'tool_call',
          toolUseId: 'call-wait',
          toolName: 'wait',
          inputSummary: '{"cell_id":"task-1"}',
          outputSummary: 'Script completed',
          failed: false
        }
      ]
    });
  });
  it('ignores tool results without a preceding call in truncated or out-of-order records', async () => {
    const home = join(tmpdir(), `mar-native-history-orphan-tools-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    const records = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'orphan-tools', cwd: '/workspace/current' }
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          call_id: 'call-before-window',
          name: 'exec',
          input: 'echo before-window'
        }
      })
    ];
    for (let index = 0; index < 1_300; index += 1)
      records.push(JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', index } }));
    records.push(
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-before-window',
          output: 'orphaned by the bounded window'
        }
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call-out-of-order',
          output: 'must not attach to a later invocation'
        }
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call-out-of-order',
          name: 'wait',
          arguments: '{}'
        }
      })
    );
    for (let index = 1_300; index < 2_200; index += 1)
      records.push(JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', index } }));
    records.push(
      JSON.stringify({
        type: 'response_item',
        payload: {
          role: 'user',
          content: [{ type: 'input_text', text: 'Final question' }]
        }
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Final answer' }]
        }
      })
    );
    await writeFile(join(directory, 'orphan-tools.jsonl'), records.join('\n'));

    await discoverNativeSessions('codex', '/workspace/current');
    const initial = await readNativeSession(
      'codex',
      '/workspace/current',
      'orphan-tools',
      undefined,
      30
    );
    const refreshed = await readNativeSession(
      'codex',
      '/workspace/current',
      'orphan-tools',
      undefined,
      10
    );

    expect(initial).toMatchObject({ truncated: true });
    expect(initial?.items).toEqual([
      {
        kind: 'tool_call',
        toolUseId: 'call-out-of-order',
        toolName: 'wait',
        input: '{}',
        inputSummary: '{}',
        inputTruncated: false,
        outputSummary: null,
        outputTruncated: false,
        failed: false,
        createdAt: null
      },
      { kind: 'message', role: 'USER', text: 'Final question', createdAt: null },
      {
        kind: 'message',
        role: 'ASSISTANT',
        text: 'Final answer',
        createdAt: null
      }
    ]);
    expect(refreshed?.items).toEqual([
      { kind: 'message', role: 'USER', text: 'Final question', createdAt: null },
      {
        kind: 'message',
        role: 'ASSISTANT',
        text: 'Final answer',
        createdAt: null
      }
    ]);
  });
  it.each(['stdout', 'boundary', 'both'] as const)(
    'restores Claude Compact history without internal messages (manual evidence: %s)',
    async (evidence) => {
      const home = join(tmpdir(), `mar-native-history-claude-meta-${crypto.randomUUID()}`);
      directories.push(home);
      vi.stubEnv('HOME', home);
      const directory = join(home, '.claude', 'projects', 'workspace');
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, 'claude-meta.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'claude-meta',
            cwd: '/workspace/current',
            uuid: 'actual-user',
            message: { role: 'user', content: 'Actual user question' }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'claude-meta',
            cwd: '/workspace/current',
            uuid: 'interrupted',
            interruptedByShutdown: true,
            message: { role: 'user', content: '[Request interrupted by user]' }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'claude-meta',
            cwd: '/workspace/current',
            uuid: 'resume-meta',
            parentUuid: 'interrupted',
            isMeta: true,
            message: { role: 'user', content: 'Continue from where you left off.' }
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'claude-meta',
            cwd: '/workspace/current',
            uuid: 'meta-answer',
            parentUuid: 'resume-meta',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'No response requested.' }]
            }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'claude-meta',
            cwd: '/workspace/current',
            uuid: 'compact-summary',
            isVisibleInTranscriptOnly: true,
            isCompactSummary: true,
            message: {
              role: 'user',
              content: 'This session is being continued from a previous conversation.'
            }
          }),
          ...[
            {
              type: 'assistant',
              uuid: 'before',
              message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Before' }] }
            },
            {
              type: 'system',
              subtype: 'compact_boundary',
              uuid: 'auto-compact',
              compactMetadata: { trigger: 'auto' }
            },
            {
              type: 'assistant',
              uuid: 'after',
              message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'After' }] }
            }
          ].map((record) =>
            JSON.stringify({ ...record, sessionId: 'claude-meta', cwd: '/workspace/current' })
          ),
          ...(evidence === 'boundary'
            ? []
            : [
                JSON.stringify({
                  type: 'user',
                  sessionId: 'claude-meta',
                  cwd: '/workspace/current',
                  uuid: 'local-command',
                  message: { role: 'user', content: '<command-name>/compact</command-name>' }
                })
              ]),
          ...(evidence === 'stdout'
            ? []
            : [
                JSON.stringify({
                  type: 'system',
                  subtype: 'compact_boundary',
                  sessionId: 'claude-meta',
                  cwd: '/workspace/current',
                  uuid: 'manual-boundary',
                  logicalParentUuid: evidence === 'both' ? 'local-command' : 'after',
                  compactMetadata: { trigger: 'manual' }
                })
              ]),
          ...(evidence === 'boundary'
            ? []
            : [
                JSON.stringify({
                  type: 'user',
                  sessionId: 'claude-meta',
                  cwd: '/workspace/current',
                  uuid: 'local-output',
                  parentUuid: 'local-command',
                  message: {
                    role: 'user',
                    content: '<local-command-stdout>Compacted</local-command-stdout>'
                  }
                })
              ])
        ].join('\n')
      );

      await discoverNativeSessions('claude-code', '/workspace/current');
      const history = await readNativeSession('claude-code', '/workspace/current', 'claude-meta');
      expect(history).toMatchObject({
        title: 'Actual user question',
        items: [
          { kind: 'message', role: 'USER', text: 'Actual user question' },
          { kind: 'reasoning_summary', nativeId: 'before' },
          { kind: 'context_compaction', trigger: 'AUTOMATIC', nativeId: 'auto-compact' },
          { kind: 'reasoning_summary', nativeId: 'after' },
          {
            kind: 'context_compaction',
            phase: 'COMPLETED',
            summary: null,
            trigger: 'MANUAL',
            nativeId: evidence === 'boundary' ? 'manual-boundary' : 'local-command'
          }
        ]
      });
      expect(JSON.stringify(history?.items)).not.toContain(
        'This session is being continued from a previous conversation.'
      );
      const session = {
        id: 'managed-claude-meta',
        runner: 'claude-code',
        externalSessionId: 'claude-meta'
      } as NodeAgentSession;
      const page = nativeConversationPage(session, history!, { limit: 30 });
      const [work, manual] = page.turns.map(projectConversationWorkProcesses);
      expect(manual?.items).toEqual([
        expect.objectContaining({
          kind: 'context_compaction',
          status: 'COMPLETED',
          payload: { phase: 'COMPLETED', summary: null, trigger: 'MANUAL' }
        })
      ]);
      expect(manual?.items[0]?.processGroup).toBeUndefined();
      expect(work?.items[0]?.processGroup).toBeUndefined();
      expect(work?.items[1]?.processGroup).toMatchObject({ isStart: true });
      expect(work?.items[2]?.processGroup).toBeUndefined();
      expect(work?.items[3]?.processGroup).toMatchObject({ isStart: true });
      expect(work?.items[3]?.processGroup?.id).not.toBe(work?.items[1]?.processGroup?.id);

      const liveWork = {
        ...work!,
        id: 'live-work',
        runId: 'run',
        items: work!.items.map((item) => ({
          ...item,
          ...(item.kind === 'user_message'
            ? { payload: { clientMessageId: 'input', text: 'Actual user question' } }
            : {})
        }))
      };
      const recent = nativeConversationPage(session, history!, { limit: 1 }, [liveWork]);
      expect(recent.turns.map(({ id }) => id)).toEqual([manual?.id]);
      expect(recent.nextCursor).not.toBeNull();
      const older = nativeConversationPage(
        session,
        history!,
        { limit: 1, cursor: recent.nextCursor! },
        [liveWork]
      );
      expect(older.turns.map(({ id }) => id)).toEqual([liveWork.id]);
      expect(older.turns[0]?.items.map(({ kind }) => kind)).toEqual([
        'user_message',
        'reasoning',
        'context_compaction',
        'reasoning'
      ]);
    }
  );
  it('sorts long sessions by valid conversation records while ignoring transcript file modification time', async () => {
    const home = join(tmpdir(), `mar-native-history-recency-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    const path = join(directory, 'recent.jsonl');
    await writeFile(
      path,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'recent', cwd: '/workspace/current' }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2020-01-01T00:00:00.000Z',
          payload: {
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: `Old first message${'x'.repeat(130 * 1024)}`
              }
            ]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2025-08-16T01:00:00.000Z',
          payload: {
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Final response' }]
          }
        })
      ].join('\n')
    );
    const metadataTouchedAt = Date.parse('2026-08-16T01:00:00.000Z');
    await utimes(path, metadataTouchedAt / 1_000, metadataTouchedAt / 1_000);

    const [session] = await discoverNativeSessions('codex', '/workspace/current');
    expect(session?.lastActivityAt).toBe(Date.parse('2025-08-16T01:00:00.000Z'));
  });
  it('reads actual prompt tokens and context window from the Codex transcript tail only', async () => {
    const home = join(tmpdir(), `mar-native-context-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'context.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'context', cwd: '/workspace/current' }
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 156_000 },
              model_context_window: 258_400
            }
          }
        })
      ].join('\n')
    );
    await discoverNativeSessions('codex', '/workspace/current');
    await expect(readCodexNativeContextUsage('/workspace/current', 'context')).resolves.toEqual({
      usedTokens: 156_000,
      maxTokens: 258_400
    });
  });
  it('reads the latest valid Claude Assistant usage without accumulating history, output, or synthetic records', async () => {
    const home = join(tmpdir(), `mar-native-claude-context-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.claude', 'projects', '-workspace-current');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'claude-context.jsonl'),
      [
        JSON.stringify({ type: 'user', sessionId: 'claude-context', cwd: '/workspace/current' }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-context',
          cwd: '/workspace/current',
          message: {
            model: 'claude-sonnet',
            content: [{ type: 'text', text: 'x'.repeat(300 * 1024) }],
            usage: {
              input_tokens: 100,
              cache_read_input_tokens: 300,
              output_tokens: 9_999
            }
          }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-context',
          cwd: '/workspace/current',
          message: {
            model: '<synthetic>',
            usage: {
              input_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0
            }
          }
        })
      ].join('\n')
    );
    await expect(
      readClaudeNativeContextUsage('/workspace/current', 'claude-context', {
        environment: { MAR_CLAUDE_CONTEXT_WINDOW_TOKENS: '250000' }
      })
    ).resolves.toEqual({ model: 'claude-sonnet', usedTokens: 400, maxTokens: 250_000 });
  });
  it('uses the Node environment first, then settings env, and falls back for invalid Claude window values', async () => {
    const home = join(tmpdir(), `mar-native-claude-settings-${crypto.randomUUID()}`);
    directories.push(home);
    const settingsPath = join(home, 'settings.json');
    await mkdir(home, { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({ env: { MAR_CLAUDE_CONTEXT_WINDOW_TOKENS: '240000' } })
    );
    await expect(
      claudeContextWindowTokens({
        environment: { MAR_CLAUDE_CONTEXT_WINDOW_TOKENS: '300000' },
        settingsPath
      })
    ).resolves.toBe(300_000);
    await expect(claudeContextWindowTokens({ environment: {}, settingsPath })).resolves.toBe(
      240_000
    );
    await writeFile(
      settingsPath,
      JSON.stringify({ env: { MAR_CLAUDE_CONTEXT_WINDOW_TOKENS: 'invalid' } })
    );
    await expect(claudeContextWindowTokens({ environment: {}, settingsPath })).resolves.toBe(
      200_000
    );
  });
  it('excludes Codex subagent transcripts from session discovery without overriding the parent thread message index', async () => {
    const home = join(tmpdir(), `mar-native-history-subagent-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.codex', 'sessions', '2026', '08');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'parent.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: 'parent', session_id: 'parent', cwd: '/workspace/current' }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [{ type: 'input_text', text: 'Parent question' }]
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Parent answer' }]
          }
        })
      ].join('\n')
    );
    await writeFile(
      join(directory, 'child.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: {
            id: 'child',
            session_id: 'parent',
            parent_thread_id: 'parent',
            thread_source: 'subagent',
            source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } },
            cwd: '/workspace/current'
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [{ type: 'input_text', text: 'Child Agent question' }]
          }
        })
      ].join('\n')
    );
    await writeFile(
      join(directory, 'fork.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: {
            id: 'fork',
            session_id: 'fork',
            parent_thread_id: 'parent',
            thread_source: 'cli',
            cwd: '/workspace/current'
          }
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            role: 'user',
            content: [{ type: 'input_text', text: 'Normal fork question' }]
          }
        })
      ].join('\n')
    );

    const discovered = await discoverNativeSessions('codex', '/workspace/current');
    expect(discovered.map((entry) => entry.externalSessionId).sort()).toEqual(['fork', 'parent']);
    await expect(readNativeSession('codex', '/workspace/current', 'parent')).resolves.toMatchObject(
      {
        items: [
          { role: 'USER', text: 'Parent question' },
          { role: 'ASSISTANT', text: 'Parent answer' }
        ]
      }
    );
  });
  it('excludes Claude sidechain Agent transcripts from session discovery', async () => {
    const home = join(tmpdir(), `mar-native-history-claude-subagent-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const project = join(home, '.claude', 'projects', 'workspace');
    await mkdir(join(project, 'subagents'), { recursive: true });
    await writeFile(
      join(project, 'subagents', 'agent-child.jsonl'),
      JSON.stringify({
        type: 'user',
        sessionId: 'parent',
        cwd: '/workspace/current',
        isSidechain: true,
        agentId: 'child',
        message: { role: 'user', content: 'Child Agent question' }
      })
    );

    const discovered = await discoverNativeSessions('claude-code', '/workspace/current');

    expect(discovered).toEqual([]);
  });
  it('deletes one native JSONL only after runner, cwd, and native ID all match the discovered record', async () => {
    const home = join(tmpdir(), `mar-native-history-remove-${crypto.randomUUID()}`);
    directories.push(home);
    vi.stubEnv('HOME', home);
    const directory = join(home, '.claude', 'projects', 'workspace');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'claude-1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-1',
          cwd: '/workspace/current',
          message: { role: 'user', content: 'Delete this session' }
        })
      ].join('\n')
    );
    await writeFile(
      join(directory, 'claude-2.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-2',
          cwd: '/workspace/current',
          message: { role: 'user', content: 'Keep this session' }
        })
      ].join('\n')
    );

    await expect(discoverNativeSessions('claude-code', '/workspace/current')).resolves.toHaveLength(
      2
    );
    await expect(
      removeNativeSession('claude-code', '/workspace/other', 'claude-1')
    ).rejects.toThrow('NATIVE_TRANSCRIPT_UNAVAILABLE');
    await removeNativeSession('claude-code', '/workspace/current', 'claude-1');
    await expect(
      readNativeSession('claude-code', '/workspace/current', 'claude-1')
    ).resolves.toBeUndefined();
    await expect(discoverNativeSessions('claude-code', '/workspace/current')).resolves.toEqual([
      expect.objectContaining({
        externalSessionId: 'claude-2',
        title: 'Keep this session'
      })
    ]);
  });
});
