import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeSessionDirectory, formatSessionAnalysis } from '../tools/session-analysis.mjs';

type Event = [string, Record<string, unknown>];
async function analyze(events: Event[], options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mar-code-analysis-'));
  try {
    await writeFile(
      join(dir, 'events-000001.jsonl'),
      events
        .map(([type, payload], i) =>
          JSON.stringify({
            type,
            payload,
            sequence: i + 1,
            recordId: String(i + 1),
            timestamp: new Date(i * 1000).toISOString()
          })
        )
        .join('\n')
    );
    const report = await analyzeSessionDirectory(dir, options);
    expect(JSON.stringify(report)).not.toContain('PRIVATE');
    return report;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const started = (
  toolName: string,
  callId: string,
  input: unknown = {},
  parentCallId?: string
): Event => ['tool.started', { toolName, callId, input, parentCallId }];
const done = (toolName: string, callId: string, data: unknown): Event => [
  'tool.completed',
  { toolName, callId, data }
];
const cell = (id: string, status: string): Event => [
  'code.cell.completed',
  { callId: id, cellId: 'c_' + id, status }
];
const update = (...mutations: unknown[]): Event => ['code.state.updated', { mutations }];

describe('Code Mode session diagnostics', () => {
  it('uses original raw blocks, not quoted shell syntax, shifts or the shortened tool event', async () => {
    const code =
      "const cmd=<<'A'\necho PRIVATE\nA\n;await tools.apply_patch(<<'B'\n*** Begin Patch\n*** End Patch\nB\n)";
    const report = await analyze([
      ['model.context', { role: 'tool_call', name: 'run_code', callId: 'a', arguments: code }],
      started('run_code', 'a', 'truncated'),
      started('run_command', 'sh', { command: 'echo PRIVATE\necho ok' }, 'a'),
      started('apply_patch', 'p', {}, 'a'),
      started('run_code', 'b', { code: "const s=`cat <<'TAG'\nPRIVATE\nTAG`; 1 << 2" }),
      started('run_command', 'sh2', { command: 'cat <<EOF\nPRIVATE\nEOF' }, 'b'),
      started('run_code', 'c', "const s=<<'PRIVATE'\nunfinished"),
      started('run_code', 'd', "const s=<<'T'\nabc\nT\n`"),
      started('run_code', 'e', 'const bad=<<TAG\nabc\nTAG'),
      started('run_code', 'f', 'await tools.apply_patch(p)'),
      started('run_code', 'h', { code: 'observe.text(2)', permission: { action: 'allow' } }),
      started('run_code', 'ambiguous', { code: 'observe.text(1)', command: 'observe.text(2)' }),
      started('run_code', 'g', { command: 'observe.text(1)' }),
      started('apply_patch', 'p2', {}, 'f')
    ]);
    expect(report.codeMode.heredoc).toMatchObject({
      sourceCellCount: 7,
      cellCount: 1,
      blockCount: 2,
      parseFailureCount: 2,
      syntaxErrorCount: 1,
      multilineExec: { total: 2, withHeredoc: 1, rate: 0.5 },
      patch: { total: 2, withHeredoc: 1, rate: 0.5 }
    });
    expect(formatSessionAnalysis(report)).toContain('Heredoc');
  });
  it('prefers model source even after a shortened start and skips oversized input', async () => {
    const report = await analyze([
      started('run_code', 'a', "const x=<<'T'\nPRIVATE"),
      [
        'model.context',
        {
          role: 'tool_call',
          name: 'run_code',
          callId: 'a',
          arguments: "const x=<<'T'\nPRIVATE\nT"
        }
      ],
      started('run_code', 'b', "const x=<<'T'\n" + 'a'.repeat(1_048_576))
    ]);
    expect(report.codeMode.heredoc).toMatchObject({
      sourceCellCount: 1,
      blockCount: 1,
      parseFailureCount: 0
    });
  });
  it('distinguishes a failed retained cell from successful waits, cached replies and cancellation', async () => {
    const failure = {
      cellId: 'c_a',
      status: 'failed',
      error: { code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT', message: 'PRIVATE' }
    };
    const events: Event[] = [
      started('run_code', 'a'),
      done('run_code', 'a', { cellId: 'c_a', status: 'running' }),
      cell('a', 'failed'),
      started('run_code_wait', 'w', { cellId: 'c_a' }),
      done('run_code_wait', 'w', { cellId: 'c_a', status: 'failed' }),
      [
        'model.context',
        { role: 'tool', name: 'run_code_wait', callId: 'w', content: JSON.stringify(failure) }
      ],
      done('run_code_wait', 'w2', { ...failure, cached: true }),
      started('run_code', 'b'),
      ['tool.failed', { toolName: 'run_code', callId: 'b', code: 'MAR_AGENT_CANCELLED' }],
      cell('b', 'completed'),
      started('run_code', 'c'),
      cell('c', 'cancelled')
    ];
    const report = await analyze(events);
    expect(report.codeMode.terminalStatus).toEqual({ failed: 1, completed: 1, cancelled: 1 });
    expect(report.failures).toMatchObject({
      failedToolCallCount: 1,
      failedCellCount: 1,
      cellFailures: [
        {
          callId: 'a',
          sequence: 3,
          code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT',
          reportedBy: 'run_code_wait',
          reportCallId: 'w',
          reportSequence: 6
        }
      ]
    });
    const prefix = await analyze(events, {
      windowStart: new Date(0).toISOString(),
      windowEnd: new Date(2000).toISOString()
    });
    expect(prefix.failures.failedCellCount).toBe(0);
    expect(prefix.codeMode.terminalStatus).toEqual({ unknown: 1 });
    const filtered = await analyze(events, { sinceSequence: 4, timelineLimit: 0 });
    expect(filtered.failures).toMatchObject({ failedCellCount: 1, cellFailures: [] });
  });
  it('links an outer failure and a structured wait even without model error content', async () => {
    const report = await analyze([
      started('run_code', 'a'),
      cell('a', 'failed'),
      ['tool.failed', { toolName: 'run_code', callId: 'a', code: 'MAR_AGENT_CODE_FAILED' }],
      started('run_code', 'b'),
      done('run_code', 'b', { cellId: 'c_b', status: 'running' }),
      cell('b', 'failed'),
      done('run_code_wait', 'w', { cellId: 'c_b', status: 'failed' })
    ]);
    expect(report.failures.cellFailures).toEqual([
      {
        callId: 'a',
        sequence: 2,
        code: 'MAR_AGENT_CODE_FAILED',
        reportedBy: 'run_code',
        reportCallId: 'a',
        reportSequence: 3
      },
      {
        callId: 'b',
        sequence: 6,
        reportedBy: 'run_code_wait',
        reportCallId: 'w',
        reportSequence: 7
      }
    ]);
  });
  it('counts a full mixed state and tracks the last function', async () => {
    const entries = Array.from({ length: 128 }, (_, i) => [
      { operation: 'set', key: 'PRIVATE' + i, value: i },
      { operation: 'set', key: 'PRIVATEf' + i, kind: 'function', value: '()=>1' }
    ]).flat();
    const report = await analyze([
      update(...entries),
      update({ operation: 'delete', key: 'PRIVATEf127' })
    ]);
    expect(report.codeMode.state).toMatchObject({
      peakKeys: 256,
      finalKeys: 255,
      functionDeleteCount: 1
    });
  });

  it('counts committed changes once using prefix, checkpoint, snapshot and in-batch victim kinds', async () => {
    const entries = Array.from({ length: 128 }, (_, i) => ({
      operation: 'set',
      key: 'PRIVATE' + i,
      value: i,
      ...(i ? {} : { value: '()=>1', kind: 'function' })
    }));
    const extra = { operation: 'set', key: 'extra', value: 1 };
    const report = await analyze(
      [
        ['compact.completed', { stateBaseline: { version: 1, code: entries } }],
        [
          'code.state.updated',
          {
            mutations: [{ ...extra, evictedKey: 'PRIVATE0' }],
            snapshot: [...entries.slice(1), extra]
          }
        ],
        update(
          { ...entries[0], key: 'extra' },
          { ...extra, key: 'new', evictedKey: 'extra' },
          { operation: 'delete', key: 'new' }
        ),
        update({ operation: 'delete', key: 'PRIVATE2' })
      ],
      {
        sinceSequence: 2,
        windowStart: new Date(1000).toISOString(),
        windowEnd: new Date(3000).toISOString()
      }
    );
    expect(report.codeMode.state).toMatchObject({
      peakKeys: 128,
      finalKeys: 127,
      updateCount: 2,
      deleteCount: 1,
      evictionCount: 2,
      functionEvictionCount: 2
    });
  });
  it('reports committed function deletions in JSON and text, not changes at the end boundary', async () => {
    const report = await analyze(
      [
        update({ operation: 'set', kind: 'function', key: 'PRIVATE', value: '()=>1' }),
        update({ operation: 'delete', key: 'PRIVATE' }),
        update({ operation: 'set', key: 'PRIVATE', value: 1 })
      ],
      { windowStart: new Date(1000).toISOString(), windowEnd: new Date(2000).toISOString() }
    );
    expect(report.codeMode.state).toMatchObject({
      updateCount: 1,
      peakKeys: 1,
      finalKeys: 0,
      deleteCount: 1,
      functionDeleteCount: 1
    });
    expect(formatSessionAnalysis(report)).toContain('updates: 1 | deletes: 1 (functions: 1)');
  });
  it('pairs background process handles across cells without counting repeats or future waits', async () => {
    const events: Event[] = [
      started('run_code', 'a'),
      ...['p', 'q', 'r'].map((id) => done('run_command', id, { processId: id, status: 'running' })),
      done('run_command', 'sync', { processId: 'sync', status: 'completed' }),
      started('run_command_wait', 'w', { processId: 'p' }),
      done('run_command_wait', 'w', { processId: 'p', status: 'running' }),
      done('run_command_wait', 'w2', { processId: 'p', status: 'completed' }),
      started('run_command_wait', 'w3', { processId: 'q' }),
      done('run_command_wait', 'w3', { processId: 'q', status: 'completed' })
    ];
    const report = await analyze(events, {
      windowStart: new Date(0).toISOString(),
      windowEnd: new Date(9000).toISOString()
    });
    expect(formatSessionAnalysis(report)).toContain(
      'Background run_command: 3 returned running | 2 followed up'
    );
    expect(report.codeMode.backgroundProcesses).toMatchObject({
      started: 3,
      waited: 2,
      terminal: 1,
      withoutWait: 1
    });
  });
});
