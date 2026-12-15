import {
  recordedCodeInput,
  CODE_STATE_LIMITS,
  HISTORY_INPUT_LIMITS,
  readCodeSource
} from './session-code-sdk.mjs';

// Parse the submitted source once. Never retain the body, tags or parser messages.
export function sourceFacts(input) {
  const source = recordedCodeInput(input)?.code;
  if (
    typeof source !== 'string' ||
    Buffer.byteLength(source) > HISTORY_INPUT_LIMITS.codeMaxInputBytes
  )
    return;
  const { heredocs, error } = readCodeSource(source);
  return { blocks: heredocs, error: error?.kind };
}

export function heredocReport(cells, nested) {
  const sources = cells.filter((c) => c.source);
  const withBlocks = new Set(sources.filter((c) => c.source.blocks).map((c) => c.callId));
  // Same-cell association, not data flow: a helper may construct a command dynamically.
  function coverage(calls) {
    const withHeredoc = calls.filter((c) => withBlocks.has(c.parentCallId)).length;
    return {
      total: calls.length,
      withHeredoc,
      rate: calls.length ? withHeredoc / calls.length : null
    };
  }
  return {
    sourceCellCount: sources.length,
    cellCount: withBlocks.size,
    blockCount: sources.reduce((sum, c) => sum + c.source.blocks, 0),
    parseFailureCount: sources.filter((c) =>
      ['invalid_declaration', 'missing_tag'].includes(c.source.error)
    ).length,
    syntaxErrorCount: sources.filter((c) => c.source.error === 'syntax').length,
    multilineExec: coverage(nested.filter((c) => c.multiline)),
    patch: coverage(nested.filter((c) => c.toolName === 'apply_patch'))
  };
}

// Keep only the live key -> function flag. Replay pre-window changes for attribution,
// but never count checkpoint copies as writes, or count a victim as an explicit delete.
export function createStateAnalysis() {
  const keys = new Map();
  const stats = {
    peakKeys: 0,
    finalKeys: 0,
    updateCount: 0,
    deleteCount: 0,
    functionDeleteCount: 0,
    evictionCount: 0,
    functionEvictionCount: 0
  };
  const put = (m) => {
    if (
      typeof m?.key !== 'string' ||
      Buffer.byteLength(m.key) > CODE_STATE_LIMITS.codeStateMaxKeyBytes
    )
      return;
    if (keys.size < CODE_STATE_LIMITS.codeStateMaxEntries || keys.has(m.key))
      keys.set(m.key, m.kind === 'function');
  };
  function observe(type, p, selected) {
    if (selected) stats.peakKeys = Math.max(stats.peakKeys, keys.size);
    const update = type === 'code.state.updated';
    if (update && Array.isArray(p.mutations)) {
      if (selected) stats.updateCount++;
      for (const m of p.mutations) {
        if (m?.operation === 'delete') {
          if (selected) {
            stats.deleteCount++;
            if (keys.get(m.key)) stats.functionDeleteCount++;
          }
          keys.delete(m.key);
        } else if (m?.operation === 'set') {
          if (typeof m.evictedKey === 'string') {
            if (selected) {
              stats.evictionCount++;
              if (keys.get(m.evictedKey)) stats.functionEvictionCount++;
            }
            keys.delete(m.evictedKey);
          }
          put(m);
        }
      }
    }
    const snapshot = update
      ? p.snapshot
      : type === 'compact.completed' && p.stateBaseline?.version === 1
        ? (p.stateBaseline.code ?? [])
        : undefined;
    if (Array.isArray(snapshot)) {
      keys.clear();
      for (const m of snapshot) put(m);
    }
    if (selected) {
      stats.finalKeys = keys.size;
      stats.peakKeys = Math.max(stats.peakKeys, keys.size);
    }
  }
  return { observe, stats };
}

// An exec that returned running may be collected by another cell or by a direct wait.
export function backgroundReport(calls, terminal) {
  const running = new Set(),
    waited = new Set(),
    finished = new Set();
  for (const c of calls) {
    if (!c.processId) continue;
    const end = terminal(c);
    if (c.toolName === 'run_command' && end?.selected && c.processStatus === 'running')
      running.add(c.processId);
    if (c.toolName === 'run_command_wait' && (c.startSelected || end?.selected)) {
      waited.add(c.processId);
      if (end?.selected && ['completed', 'cancelled'].includes(c.processStatus))
        finished.add(c.processId);
    }
  }
  const followed = [...running].filter((id) => waited.has(id));
  return {
    started: running.size,
    waited: followed.length,
    terminal: followed.filter((id) => finished.has(id)).length,
    withoutWait: running.size - followed.length
  };
}

// A successful wait may carry a failed cell. An interrupted outer call, on the other
// hand, is not proof of a cancelled cell. Prefer the durable settlement over replies.
export function recordCellOutcome(cell, sequence, data, call) {
  if (['completed', 'failed', 'cancelled'].includes(data?.status) && (!call || !cell.outcome))
    cell.outcome = { sequence, status: data.status };
  if (!call || cell.outcome?.status !== 'failed') return;
  // A direct tool.failed can omit data; never infer the cell status from it alone.
  if (
    data?.status !== 'failed' &&
    !(call.toolName === 'run_code' && call.terminal?.status === 'failed')
  )
    return;
  const code = data?.error?.code ?? call.terminal?.code;
  if (
    !cell.failure ||
    (!cell.failure.code && cell.failure.reportCallId === call.callId && typeof code === 'string')
  )
    cell.failure = {
      reportedBy: call.toolName,
      reportCallId: call.callId,
      reportSequence: sequence,
      ...(typeof code === 'string' ? { code } : {})
    };
}
