import { createReadStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { jsonLines } from '../../src/storage/streams/json-lines.js';
import { basename, dirname, join, resolve } from 'node:path';
import { createSessionToolAnalysis } from './session-tool-analysis.mjs';

export { jsonLines };

// Read-only diagnostics: correlate durable lifecycle events with model usage, without exporting bodies.
const EVENT_FILE_PATTERN = /^events-(\d+)\.jsonl$/u;
const EXECUTION_TERMINALS = new Set([
  'execution.completed',
  'execution.failed',
  'execution.cancelled'
]);
const TIMELINE_TYPES = new Set([
  'model.progress',
  'execution.started',
  ...EXECUTION_TERMINALS,
  'compact.completed',
  'context.compacted',
  'context.gc.completed',
  'responses.continuation',
  'subagent.started',
  'subagent.completed',
  'subagent.failed',
  'subagent.cancelled'
]);

/**
 * @param {string} sessionDirectory
 * @param {object} [options]
 * @param {number} [options.sinceSequence]
 * @param {string} [options.executionId]
 * @param {string} [options.windowStart]
 * @param {string} [options.windowEnd]
 * @param {number} [options.timelineLimit]
 * @param {AsyncIterable<{file:string,line:number,record?:object,error?:unknown}>} [options.records] Frozen input supplied by a read-only collector.
 * @param {boolean} [options.validateCheckpoints]
 * @param {(records: Array<{ sequence: number }>, checkpoint: { sequence: number }) => boolean | Promise<boolean>} [options.checkpointValidator]
 */
export async function analyzeSessionDirectory(
  sessionDirectory,
  {
    sinceSequence = 0,
    executionId,
    windowStart,
    windowEnd,
    timelineLimit = 100,
    records,
    validateCheckpoints = false,
    checkpointValidator
  } = {}
) {
  const timestampWindow = resolveTimestampWindow(windowStart, windowEnd);
  const checkpointValidationSource = checkpointValidator
    ? 'provided-validator'
    : validateCheckpoints
      ? 'built-sdk'
      : 'not_requested';
  if (validateCheckpoints && !checkpointValidator) {
    const module = await import('../../dist/session/context-gc-checkpoint.js').catch(() => {
      throw new Error(
        'SDK checkpoint validator is unavailable; build @myagentroam/agent before --validate-checkpoints.'
      );
    });
    const { validateContextGcCheckpoint, latestValidContextGcCheckpoint } = module;
    if (
      typeof validateContextGcCheckpoint !== 'function' ||
      typeof latestValidContextGcCheckpoint !== 'function'
    )
      throw new Error(
        'SDK checkpoint validator export is unavailable; rebuild @myagentroam/agent.'
      );
    checkpointValidator = (records, record) => {
      // Match the store's commit-time validation, including the cumulative state of the same base.
      const boundary = record.payload?.boundarySequence;
      if (!Number.isSafeInteger(boundary) || boundary < 1 || boundary >= record.sequence)
        return false;
      const previous = latestValidContextGcCheckpoint(records, boundary)?.payload;
      return Boolean(
        validateContextGcCheckpoint(
          records,
          record,
          undefined,
          previous?.replacements,
          previous?.summaryReceipts
        )
      );
    };
  }
  const checkpointRecords = checkpointValidator ? [] : undefined;
  const toolAnalysis = createSessionToolAnalysis({ exampleLimit: timelineLimit });
  const executions = new Map();
  const recordIds = new Set();
  const duplicateRecordIds = new Set();
  const timeline = [];
  const gc = [];
  const compacts = [];
  const preparedCompacts = [];
  const preparedSequences = new Map();
  const pendingInstallEvents = new Map();
  const adoptedSummaries = new Set();
  const usageCollector = createUsageCollector();
  const diagnostics = {
    malformedLines: [],
    duplicateRecordIds: [],
    nonIncreasingSequences: []
  };
  const usage = emptyUsage();
  const subagents = {
    started: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    messages: 0,
    waits: 0,
    waitCompletions: 0,
    waitTimeouts: 0
  };
  let recordCount = 0;
  let firstSequence;
  let lastSequence;
  let firstTimestamp;
  let lastTimestamp;
  let previousSequence;

  for await (const item of records ?? readSessionRecords(sessionDirectory)) {
    if (item.error) {
      diagnostics.malformedLines.push({
        file: item.file,
        line: item.line,
        message: 'Invalid JSON record'
      });
      continue;
    }
    const record = item.record;
    if (!isRecord(record) || !Number.isInteger(record.sequence)) continue;
    const payload = isRecord(record.payload) ? record.payload : {};
    const timestamp =
      timestampWindow && typeof record.timestamp === 'string'
        ? Date.parse(record.timestamp)
        : undefined;
    const selected =
      record.sequence >= sinceSequence &&
      (!executionId || record.executionId === executionId) &&
      (!timestampWindow ||
        (Number.isFinite(timestamp) &&
          timestamp >= timestampWindow.start &&
          timestamp < timestampWindow.end));
    // Retain prefix pairing context, but do not let future events correct selected usage
    // or change its request ownership at or after the half-open window's upper bound.
    const atOrAfterWindowEnd = timestampWindow && timestamp >= timestampWindow.end;
    let adoptedSummarySequences;
    const executionKey = record.executionId ?? payload.executionId;
    if (!atOrAfterWindowEnd) {
      checkpointRecords?.push(record);
      toolAnalysis.observe(record, selected);
      usageCollector.observe(record, payload, selected);
      if (record.type === 'compact.prepared' && typeof payload.id === 'string') {
        preparedSequences.set(payload.id, record.sequence);
        if (selected)
          preparedCompacts.push({
            sequence: record.sequence,
            timestamp: record.timestamp,
            compactionId: payload.id
          });
      } else if (record.type === 'context.gc.completed') {
        // Receipts are cumulative; a carried receipt does not represent another adoption.
        adoptedSummarySequences = [];
        if (Array.isArray(payload.summaryReceipts))
          for (const sequence of payload.summaryReceipts) {
            if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence >= record.sequence)
              continue;
            if (!adoptedSummaries.has(sequence)) adoptedSummarySequences.push(sequence);
            adoptedSummaries.add(sequence);
          }
      } else if (record.type === 'context.compacted') {
        const install = pendingInstallEvents.get(executionKey);
        if (install && typeof payload.compactionId === 'string') {
          install.compactionId = payload.compactionId;
          install.preparedSequence = preparedSequences.get(payload.compactionId);
        }
        pendingInstallEvents.delete(executionKey);
      } else if (
        record.type === 'compact.completed' ||
        record.type === 'execution.started' ||
        EXECUTION_TERMINALS.has(record.type)
      ) {
        pendingInstallEvents.delete(executionKey);
      }
    }
    if (!selected) continue;

    recordCount += 1;
    firstSequence ??= record.sequence;
    firstTimestamp ??= record.timestamp;
    lastSequence = record.sequence;
    lastTimestamp = record.timestamp;
    if (previousSequence !== undefined && record.sequence <= previousSequence) {
      diagnostics.nonIncreasingSequences.push({
        previous: previousSequence,
        current: record.sequence
      });
    }
    previousSequence = record.sequence;

    if (typeof record.recordId === 'string') {
      if (recordIds.has(record.recordId)) duplicateRecordIds.add(record.recordId);
      recordIds.add(record.recordId);
    }

    const execution = record.executionId
      ? getExecution(executions, record.executionId, record)
      : undefined;
    if (execution) {
      execution.lastSequence = record.sequence;
      execution.lastTimestamp = record.timestamp;
    }

    if (record.type === 'model.attempt' && execution) {
      execution.attemptCount += payload.state === 'STARTED' ? 1 : 0;
      if (payload.state === 'STARTED' && execution.firstContinuation === undefined) {
        execution.firstContinuation = Boolean(payload.continuation);
        execution.firstCredentialReason = stringValue(payload.credentialReason);
        execution.protocol = stringValue(payload.protocol);
        execution.transport = stringValue(payload.transport);
      }
      if (payload.state === 'SUCCEEDED') {
        execution.successfulAttemptCount += 1;
        execution.lastContinuation = Boolean(payload.continuation);
        execution.lastConnectionReused = Boolean(payload.connectionReused);
      } else if (payload.state === 'FAILED') {
        execution.failedAttemptCount += 1;
      }
    } else if (record.type === 'responses.continuation' && execution) {
      execution.continuationCheckpointCount += 1;
      const checkpoint = isRecord(payload.checkpoint) ? payload.checkpoint : {};
      execution.lastCheckpointSequence = record.sequence;
      execution.lastCheckpointPrefixLength = numberValue(checkpoint.inputPrefixLength);
    } else if (EXECUTION_TERMINALS.has(record.type) && execution) {
      execution.terminal = record.type;
    } else if (record.type === 'context.gc.completed') {
      const metrics = isRecord(payload.metrics) ? payload.metrics : {};
      const trigger = isRecord(payload.trigger) ? payload.trigger : {};
      gc.push({
        type: record.type,
        sequence: record.sequence,
        timestamp: record.timestamp,
        base: isRecord(payload.base) ? payload.base.type : undefined,
        generation: numberValue(payload.generation),
        stage: stringValue(metrics.stage),
        contextInputTokens: numberValue(trigger.contextInputTokens),
        beforeTokens: numberValue(metrics.beforeTokens),
        afterTokens: numberValue(metrics.afterTokens),
        reclaimedTokens: numberValue(metrics.reclaimedTokens),
        minimumRequiredReclaimedTokens: numberValue(metrics.minimumRequiredReclaimedTokens),
        replacementCount: Array.isArray(payload.replacements) ? payload.replacements.length : 0,
        adoptedSummarySequences,
        validation: checkpointValidator
          ? (await checkpointValidator(checkpointRecords, record))
            ? 'valid'
            : 'invalid'
          : 'not_requested',
        evidence: toolAnalysis.gcEvidence(payload)
      });
    } else if (record.type === 'compact.completed') {
      const compactionId = stringValue(payload.compactionId);
      const preparedId = stringValue(payload.preparedCompactId);
      const install = {
        type: record.type,
        sequence: record.sequence,
        timestamp: record.timestamp,
        executionId: record.executionId,
        compactionId,
        preparedSequence: preparedId === undefined ? undefined : preparedSequences.get(preparedId),
        automatic: Boolean(payload.automatic),
        boundarySequence: numberValue(payload.boundarySequence),
        summaryLength: typeof payload.summary === 'string' ? [...payload.summary].length : undefined
      };
      compacts.push(install);
      // Only legacy installs rely on the follow-up diagnostic for association.
      if (compactionId === undefined) pendingInstallEvents.set(executionKey, install);
    }

    if (record.type === 'subagent.started') subagents.started += 1;
    if (record.type === 'subagent.completed') subagents.completed += 1;
    if (record.type === 'subagent.failed') subagents.failed += 1;
    if (record.type === 'subagent.cancelled') subagents.cancelled += 1;
    if (record.type === 'tool.started' && payload.toolName === 'agent_message')
      subagents.messages += 1;
    if (record.type === 'tool.started' && payload.toolName === 'agent_wait') subagents.waits += 1;
    if (record.type === 'tool.completed' && payload.toolName === 'agent_wait') {
      subagents.waitCompletions += 1;
      const result = parseToolResult(payload.data);
      if (result?.waitOutcome === 'timeout') subagents.waitTimeouts += 1;
    }

    const timelineEntry = timelineEntryFor(record, payload);
    if (timelineEntry) {
      timeline.push(timelineEntry);
      if (timeline.length > timelineLimit) timeline.shift();
    }
  }

  const usageSamples = usageCollector.finish();
  for (const sample of usageSamples) {
    addUsage(usage, sample);
    const execution = executions.get(sample.executionId);
    if (execution) {
      addUsage(execution.usage, sample);
      if (!sample.externalCompact) execution.firstUsage ??= finalizeUsage(usageFromPayload(sample));
    }
  }
  diagnostics.duplicateRecordIds = [...duplicateRecordIds].sort();
  const structuralEvents = [...gc, ...compacts].sort((a, b) => a.sequence - b.sequence);
  const ordinarySamples = usageSamples.filter((sample) => sample.purpose === 'execution');
  const initialOrdinaryUsage = annotateFollowingUsage(structuralEvents, ordinarySamples);
  const compactSummaryRequests = usageSamples
    .filter((sample) => sample.purpose === 'compact')
    .map((sample) => ({
      ...usageSummary(sample),
      timestamp: sample.timestamp,
      compactionId: sample.compactionId,
      outputTokens: sample.outputTokens,
      external: Boolean(sample.externalCompact)
    }));
  const executionList = [...executions.values()]
    .sort((left, right) => left.firstSequence - right.firstSequence)
    .map(finalizeExecution);
  const continuationTransitions = [];
  for (let index = 1; index < executionList.length; index += 1) {
    const previous = executionList[index - 1];
    const current = executionList[index];
    const mutationBoundary = previous.lastCheckpointSequence ?? previous.firstSequence;
    const mutations = structuralEvents
      .filter(
        (event) => event.sequence > mutationBoundary && event.sequence < current.firstSequence
      )
      .map((event) => ({ sequence: event.sequence, type: event.type }));
    continuationTransitions.push({
      previousExecutionId: previous.executionId,
      executionId: current.executionId,
      previousTerminal: previous.terminal,
      previousCheckpointCount: previous.continuationCheckpointCount,
      firstContinuation: current.firstContinuation,
      firstCacheHitRate: current.firstUsage?.cacheHitRate,
      mutations
    });
  }

  return {
    sessionDirectory,
    range: {
      recordCount,
      firstSequence,
      lastSequence,
      firstTimestamp,
      lastTimestamp
    },
    usage: finalizeUsage(usage),
    executions: executionList,
    continuationTransitions,
    gc,
    compacts,
    preparedCompacts,
    compactSummaryRequests,
    initialOrdinaryUsage,
    checkpointValidationSource,
    subagents,
    ...toolAnalysis.finish(),
    timeline,
    diagnostics
  };
}

export function formatSessionAnalysis(report, { lastExecutions = 10, timelineLimit = 100 } = {}) {
  const lines = [];
  lines.push(`Session directory: ${report.sessionDirectory}`);
  lines.push(
    `Records: ${formatInteger(report.range.recordCount)} | sequence ${report.range.firstSequence ?? '-'}..${report.range.lastSequence ?? '-'}`
  );
  lines.push(
    `Usage: ${formatInteger(report.usage.requestCount)} requests | input ${formatInteger(report.usage.inputTokens)} | output ${formatInteger(report.usage.outputTokens)} | total ${formatInteger(report.usage.totalTokens)}`
  );
  lines.push(
    `Cache: ${formatInteger(report.usage.cacheReadTokens)} read | ${formatPercent(report.usage.cacheHitRate)} hit | ${formatInteger(report.usage.uncachedInputTokens)} uncached input`
  );
  if (report.usage.externalCompactUsage?.requestCount) {
    const external = report.usage.externalCompactUsage;
    lines.push(
      `External Compact: ${formatInteger(external.requestCount)} requests | input ${formatInteger(external.contextInputTokens)} | output ${formatInteger(external.outputTokens)} | cache read ${formatInteger(external.cacheReadTokens)} | cache write ${formatInteger(external.cacheWriteTokens)}`,
      `Execution cache: ${formatPercent(report.usage.cacheHitRate)} | overall cache: ${formatPercent(report.usage.overallCacheHitRate)}`
    );
  }
  lines.push(
    `Lifecycle: ${formatInteger(report.executions.length)} executions | ${formatInteger(report.compacts.length)} Compact installs | ${formatInteger(report.preparedCompacts.length)} prepared summaries | ${formatInteger(report.compactSummaryRequests.length)} summary requests | ${formatInteger(report.gc.length)} GC checkpoints`
  );
  lines.push(
    `Subagent events: ${report.subagents.started} started | ${report.subagents.completed} completed | ${report.subagents.failed} failed | ${report.subagents.cancelled} cancelled | ${report.subagents.waitTimeouts}/${report.subagents.waitCompletions} wait timeouts`
  );
  lines.push(
    `Code Mode: ${report.codeMode.cellCount} cells | ${report.codeMode.nestedCallCount} nested calls | ${report.codeMode.multiToolCellCount} multi-tool | ${report.codeMode.concurrentCellCount} concurrent | ${report.codeMode.waitCallCount} waits`
  );
  const { heredoc: h, state, backgroundProcesses: bg, terminalStatus: status } = report.codeMode;
  lines.push(
    `Heredoc: ${h.cellCount}/${h.sourceCellCount} source cells | ${h.blockCount} blocks | ${h.parseFailureCount} parse failures | ${h.syntaxErrorCount} JS preflight errors | in heredoc cells: ${h.multilineExec.withHeredoc}/${h.multilineExec.total} multiline commands, ${h.patch.withHeredoc}/${h.patch.total} patches`,
    `Selected cell outcomes: ${status.completed ?? 0} completed | ${report.failures.failedCellCount} failed | ${status.cancelled ?? 0} cancelled | ${status.unknown ?? 0} unknown`,
    `State: ${state.peakKeys} peak keys | ${state.finalKeys} final | updates: ${state.updateCount} | deletes: ${state.deleteCount} (functions: ${state.functionDeleteCount}) | evictions: ${state.evictionCount} (functions: ${state.functionEvictionCount})`,
    `Background run_command: ${bg.started} returned running | ${bg.waited} followed up | ${bg.terminal} terminal results | ${bg.withoutWait} with no wait observed`,
    `Observations: ${report.codeMode.observations.tool_result ?? 0} tool results | ${report.codeMode.observations.value ?? 0} values | ${report.codeMode.unobservedCompletedCallCount} unobserved completed calls`
  );
  lines.push(
    `Failures: ${report.failures.distinctToolFailureCount} distinct tool failures (${report.failures.correlatedCellFailureCount} correlated cell failures) | ${report.failures.nonzeroProcessCount} nonzero processes | ${report.failures.modelAttemptFailureCount} failed model attempts (${report.failures.cancelledModelAttemptCount} cancelled, ${report.failures.recoveredModelAttemptCount} subsequently succeeded)`
  );

  if (report.gc.length > 0) {
    const reclaimed = report.gc.reduce((sum, item) => sum + (item.reclaimedTokens ?? 0), 0);
    lines.push(`GC reclaimed estimate: ${formatInteger(reclaimed)} tokens`);
  }

  const entries = [
    ...report.compactSummaryRequests.map((item) => ({ ...item, label: 'Summary request' })),
    ...report.preparedCompacts.map((item) => ({ ...item, label: 'Summary ready' })),
    ...report.gc.map((item) => ({ ...item, label: 'GC' })),
    ...report.compacts.map((item) => ({ ...item, label: 'Compact installed' }))
  ].sort((a, b) => a.sequence - b.sequence);
  if (entries.length) {
    lines.push('', 'GC / Compact timeline:');
    if (entries.length > timelineLimit)
      lines.push(
        `Showing the last ${timelineLimit} of ${entries.length} events (JSON includes all).`
      );
    lines.push(
      `Ordinary requests before first GC / install: ${formatWindowUsage(report.initialOrdinaryUsage)}`
    );
    for (const entry of entries.slice(-timelineLimit)) {
      const fields = [entry.timestamp ?? '-', `seq=${entry.sequence}`, entry.label];
      if (entry.compactionId) fields.push(`id=${entry.compactionId}`);
      if (entry.label === 'Summary request') {
        fields.push(
          entry.external ? 'external' : 'native or unclassified',
          `context=${formatInteger(entry.contextInputTokens)}`,
          `output=${formatInteger(entry.outputTokens)}`,
          `cache=${formatPercent(entry.cacheHitRate)}`
        );
      }
      if (entry.followingUsage) {
        fields.push(
          `context=${formatInteger(entry.beforeUsage?.contextInputTokens)} -> ${formatInteger(entry.firstFollowingUsage?.contextInputTokens)}`,
          `first-cache=${formatPercent(entry.firstFollowingUsage?.cacheHitRate)}`,
          `second-cache=${formatPercent(entry.secondFollowingUsage?.cacheHitRate)}`,
          `ordinary until next GC / install: ${formatWindowUsage(entry.followingUsage)}`
        );
      }
      if (entry.label === 'GC') {
        fields.push(
          `reclaimed=${formatInteger(entry.reclaimedTokens)}`,
          `minimumReclaimed=${formatInteger(entry.minimumRequiredReclaimedTokens)}`,
          `adopted=${entry.adoptedSummarySequences.join(',') || '-'}`,
          `validation=${entry.validation}`,
          `partial-read-items=${entry.evidence.partialPatchReadItemCount}`,
          `partial-input-targets=${entry.evidence.partialPatchInputTargetCount}`
        );
      } else if (entry.preparedSequence !== undefined) {
        fields.push(`reused=seq:${entry.preparedSequence}`);
      }
      lines.push(fields.join(' | '));
    }
  }

  const recentTransitions = report.continuationTransitions.slice(-3);
  if (recentTransitions.length > 0) {
    lines.push('');
    lines.push('Recent cross-Execution transitions:');
    for (const transition of recentTransitions) {
      lines.push(
        [
          `${transition.previousExecutionId} -> ${transition.executionId}`,
          `checkpoint=${transition.previousCheckpointCount}`,
          `mutations=${transition.mutations.map((item) => item.type).join(',') || 'none'}`,
          `first-cont=${displayBoolean(transition.firstContinuation)}`,
          `first-cache=${formatPercent(transition.firstCacheHitRate)}`
        ].join(' | ')
      );
    }
  }

  const recent =
    lastExecutions === 0 ? report.executions : report.executions.slice(-lastExecutions);
  if (recent.length > 0) {
    lines.push('');
    lines.push('Recent executions:');
    for (const execution of recent) {
      lines.push(
        [
          execution.executionId,
          `${execution.requestCount} req`,
          `${formatInteger(execution.usage.totalTokens)} tokens`,
          `${formatPercent(execution.usage.cacheHitRate)} cache`,
          `first-cont=${displayBoolean(execution.firstContinuation)}`,
          execution.terminal ?? 'running'
        ].join(' | ')
      );
    }
  }

  const issues =
    report.diagnostics.malformedLines.length +
    report.diagnostics.duplicateRecordIds.length +
    report.diagnostics.nonIncreasingSequences.length;
  lines.push('');
  lines.push(
    `Diagnostics: ${issues} issue(s) | malformed=${report.diagnostics.malformedLines.length} duplicate-record-id=${report.diagnostics.duplicateRecordIds.length} non-increasing-sequence=${report.diagnostics.nonIncreasingSequences.length}`
  );
  return `${lines.join('\n')}\n`;
}

async function* readSessionRecords(sessionDirectory) {
  const { directory, fileNames, expectRecords } = await sessionEventFiles(sessionDirectory);
  let hasRecords = false;
  for (const file of fileNames) {
    const lines = jsonLines(createReadStream(join(directory, file)));
    let lineNumber = 0;
    for await (const line of lines) {
      lineNumber += 1;
      if (line.length === 0) continue;
      hasRecords = true;
      try {
        yield { file, line: lineNumber, record: JSON.parse(line) };
      } catch (error) {
        yield {
          file,
          line: lineNumber,
          error: error instanceof Error ? error : new Error(String(error))
        };
      }
    }
  }
  if (expectRecords && !hasRecords)
    throw new Error('Indexed Session event segments contain no records.');
}

/** Read only the published storage selection; never recover or scan old generations. */
async function sessionEventFiles(sessionDirectory) {
  let directory = resolve(sessionDirectory);
  let entries = await readdir(directory);
  let rawIndex;
  try {
    rawIndex = await readFile(join(dirname(directory), 'index.json'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let emptySession = false;
  let expectRecords = false;
  if (rawIndex !== undefined) {
    let index;
    try {
      index = JSON.parse(rawIndex);
    } catch {
      throw new Error('Session index is corrupt.');
    }
    if (!isRecord(index) || ![1, 2].includes(index.version) || !Array.isArray(index.sessions))
      throw new Error('Session index has an unsupported format.');
    const session = index.sessions.find((entry) => entry?.id === basename(directory));
    if (!session || !Number.isSafeInteger(session.nextSequence) || session.nextSequence < 1)
      throw new Error('Session index does not contain a valid entry for this Session.');
    emptySession = session.nextSequence === 1;
    expectRecords = session.nextSequence > 1;
    if (index.version === 2) {
      const storage = session.storage;
      if (!isRecord(storage) || ![1, 2].includes(storage.encoding))
        throw new Error('Session index selects an unsupported encoding.');
      if (storage.encoding === 2) {
        if (typeof storage.generation !== 'string' || !/^[0-9a-f-]{36}$/iu.test(storage.generation))
          throw new Error('Session index selects an invalid storage generation.');
        directory = join(directory, 'v2', storage.generation);
        entries = await readdir(directory);
      }
    }
  } else if (entries.includes('v2')) {
    throw new Error('Session index is required to select V2 storage.');
  }
  const fileNames = entries
    .filter((fileName) => EVENT_FILE_PATTERN.test(fileName))
    .sort(
      (left, right) =>
        Number(EVENT_FILE_PATTERN.exec(left)?.[1]) - Number(EVENT_FILE_PATTERN.exec(right)?.[1])
    );
  if (fileNames.length === 0 && !emptySession)
    throw new Error('No event segments found; expected a Session or event segment directory.');
  return { directory, fileNames, expectRecords };
}

function getExecution(executions, executionId, record) {
  let execution = executions.get(executionId);
  if (!execution) {
    execution = {
      executionId,
      firstSequence: record.sequence,
      lastSequence: record.sequence,
      firstTimestamp: record.timestamp,
      lastTimestamp: record.timestamp,
      terminal: undefined,
      requestCount: 0,
      attemptCount: 0,
      successfulAttemptCount: 0,
      failedAttemptCount: 0,
      firstContinuation: undefined,
      firstCredentialReason: undefined,
      lastContinuation: undefined,
      lastConnectionReused: undefined,
      protocol: undefined,
      transport: undefined,
      continuationCheckpointCount: 0,
      lastCheckpointSequence: undefined,
      lastCheckpointPrefixLength: undefined,
      usage: emptyUsage(),
      firstUsage: undefined
    };
    executions.set(executionId, execution);
  }
  return execution;
}

function finalizeExecution(execution) {
  const usage = finalizeUsage(execution.usage);
  return {
    ...execution,
    requestCount: usage.requestCount,
    usage,
    firstUsage: execution.firstUsage
  };
}

function emptyUsage() {
  return {
    requestCount: 0,
    inputTokens: 0,
    contextInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
}

function usageFromPayload(payload) {
  const usage = emptyUsage();
  addUsage(usage, payload);
  return usage;
}

// These body-free helpers are also serialized by the UAT remote collector.
export function createExternalCompactUsageClassifier() {
  const scopes = new Map();
  return (record) => {
    const payload = record.payload ?? {};
    const key = record.executionId ?? payload.executionId;
    if (record.type === 'context.compacting') {
      // Stage transitions of the same flight do not change the model that generated it.
      if (scopes.get(key)?.id !== payload.compactionId)
        scopes.set(key, { id: payload.compactionId });
    } else if (record.type === 'compact.progress' && typeof payload.compactionId === 'string') {
      let scope = scopes.get(key);
      if (scope?.id !== payload.compactionId) {
        scope = { id: payload.compactionId };
        scopes.set(key, scope);
      }
      if (payload.extensionOutcome === 'HANDLED') {
        scope.external = {
          modelId: payload.extension?.modelId ?? 'external-compact:unknown',
          modelName:
            payload.extension?.providerModelId ?? payload.extension?.modelId ?? 'External Compact'
        };
      } else if (payload.extensionOutcome !== undefined) {
        delete scope.external;
      }
    } else if (
      record.type === 'compact.completed' ||
      record.type === 'context.compacted' ||
      record.type === 'execution.started' ||
      record.type === 'execution.completed' ||
      record.type === 'execution.failed' ||
      record.type === 'execution.cancelled'
    ) {
      scopes.delete(key);
    } else if (record.type === 'usage.updated') {
      const scope = scopes.get(key);
      if (payload.purpose === 'compact' && scope?.external && !scope.consumed) {
        if (Number.isFinite(payload.outputTokens)) scope.consumed = true;
        return scope.external;
      }
    }
    return undefined;
  };
}

export function addExternalCompactUsage(target, usage) {
  if (!usage?.requestCount) return;
  target.externalCompactUsage ??= {};
  for (const field of [
    'requestCount',
    'inputTokens',
    'contextInputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens'
  ])
    target.externalCompactUsage[field] =
      (target.externalCompactUsage[field] ?? 0) + (usage[field] ?? 0);
}

export function finalizeUsageAccounting(usage) {
  const ratio = (value) =>
    value.contextInputTokens > 0 ? value.cacheReadTokens / value.contextInputTokens : undefined;
  const external = usage.externalCompactUsage;
  if (!external?.requestCount) return { ...usage, cacheHitRate: ratio(usage) };
  const execution = {};
  const fields = [
    'requestCount',
    'inputTokens',
    'contextInputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens'
  ];
  const compact = {};
  for (const field of fields) {
    compact[field] = external[field] ?? 0;
    execution[field] = (usage[field] ?? 0) - compact[field];
  }
  return {
    ...usage,
    overallCacheHitRate: ratio(usage),
    cacheHitRate: ratio(execution),
    executionUsage: { ...execution, cacheHitRate: ratio(execution) },
    externalCompactUsage: { ...compact, cacheHitRate: ratio(compact) }
  };
}

function createUsageCollector() {
  const classify = createExternalCompactUsageClassifier();
  const compactIds = new Map();
  const pending = new Map();
  const samples = [];
  const fields = [
    'inputTokens',
    'contextInputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'outputTokens'
  ];
  const flush = (key, purpose) => {
    const scopes = pending.get(key);
    if (!scopes) return;
    if (purpose === undefined) {
      for (const scope of scopes.keys()) flush(key, scope);
      return;
    }
    const sample = scopes.get(purpose);
    if (sample?.sequence !== undefined) samples.push(sample);
    scopes.delete(purpose);
    if (scopes.size === 0) pending.delete(key);
  };
  return {
    observe(record, payload, selected) {
      const externalCompact = classify(record);
      const key = record.executionId ?? payload.executionId;
      if (
        (record.type === 'context.compacting' || record.type === 'compact.progress') &&
        typeof payload.compactionId === 'string' &&
        compactIds.get(key) !== payload.compactionId
      ) {
        flush(key, 'compact');
        compactIds.set(key, payload.compactionId);
      } else if (
        record.type === 'compact.completed' ||
        record.type === 'context.compacted' ||
        record.type === 'context.compact_failed'
      ) {
        flush(key, 'compact');
        compactIds.delete(key);
      }
      if (record.type === 'usage.updated') {
        const purpose = payload.purpose === 'compact' ? 'compact' : 'execution';
        const previous = pending.get(key)?.get(purpose);
        const complete = numberValue(payload.outputTokens) !== undefined;
        // Input-only message_start and its final usage are snapshots, not two requests.
        // Final usage can correct the initial input totals. Request boundaries, not equal
        // token counts, distinguish requests; purpose keeps concurrent Compact snapshots
        // independent from ordinary execution snapshots.
        const continuation = Boolean(previous && complete);
        if (!continuation) flush(key, purpose);
        const sample = continuation
          ? previous
          : {
              executionId: key,
              purpose,
              compactionId: purpose === 'compact' ? compactIds.get(key) : undefined
            };
        if (externalCompact) sample.externalCompact = externalCompact;
        if (selected && sample.sequence === undefined) {
          sample.sequence = record.sequence;
          sample.timestamp = record.timestamp;
        }
        for (const field of fields) {
          const value = numberValue(payload[field]);
          if (value !== undefined) sample[field] = value;
        }
        let scopes = pending.get(key);
        if (!scopes) {
          scopes = new Map();
          pending.set(key, scopes);
        }
        scopes.set(purpose, sample);
        if (complete) flush(key, purpose);
      } else if (record.type === 'context.gc.completed' || record.type === 'compact.completed') {
        // GC closes an ordinary projection, not a concurrent summary's model stream.
        const purpose = record.type === 'context.gc.completed' ? 'execution' : undefined;
        for (const key of pending.keys()) flush(key, purpose);
      } else if (record.type === 'execution.started' || EXECUTION_TERMINALS.has(record.type)) {
        flush(key);
        compactIds.delete(key);
      } else if (record.type === 'model.attempt') {
        flush(key, payload.purpose === 'COMPACTION' ? 'compact' : 'execution');
      } else if (
        (record.type === 'tool.started' && stringValue(payload.parentCallId) === undefined) ||
        record.type === 'responses.continuation'
      ) {
        flush(key, 'execution');
      }
    },
    finish() {
      for (const key of pending.keys()) flush(key);
      return samples.sort((left, right) => left.sequence - right.sequence);
    }
  };
}

function addUsage(target, payload) {
  target.requestCount += 1;
  target.inputTokens += numberValue(payload.inputTokens) ?? 0;
  target.contextInputTokens += numberValue(payload.contextInputTokens) ?? 0;
  target.outputTokens += numberValue(payload.outputTokens) ?? 0;
  target.cacheReadTokens += numberValue(payload.cacheReadTokens) ?? 0;
  target.cacheWriteTokens += numberValue(payload.cacheWriteTokens) ?? 0;
  if (payload.externalCompact) {
    target.externalCompactUsage ??= emptyUsage();
    addUsage(target.externalCompactUsage, { ...payload, externalCompact: undefined });
  }
}

function finalizeUsage(usage) {
  return finalizeUsageAccounting({
    ...usage,
    totalTokens: usage.inputTokens + usage.outputTokens,
    uncachedInputTokens: Math.max(0, usage.contextInputTokens - usage.cacheReadTokens)
  });
}

function summarizeUsage(samples) {
  const usage = emptyUsage();
  for (const sample of samples) addUsage(usage, sample);
  return {
    ...finalizeUsage(usage),
    peakContextInputTokens: samples.reduce(
      (peak, item) => Math.max(peak, item.contextInputTokens ?? 0),
      0
    )
  };
}

function formatWindowUsage(usage) {
  return `${formatInteger(usage.requestCount)} req | input=${formatInteger(usage.contextInputTokens)} | peak=${formatInteger(usage.peakContextInputTokens)} | cache=${formatPercent(usage.cacheHitRate)}`;
}

function annotateFollowingUsage(events, usageSamples) {
  let cursor = 0;
  const advance = (upperBound) => {
    const start = cursor;
    while (cursor < usageSamples.length && usageSamples[cursor].sequence < upperBound) cursor++;
    return usageSamples.slice(start, cursor);
  };
  const initialUsage = summarizeUsage(advance(events[0]?.sequence ?? Infinity));
  for (const [index, event] of events.entries()) {
    const next = events[index + 1];
    const previous = usageSamples[cursor - 1];
    while (usageSamples[cursor]?.sequence === event.sequence) cursor++;
    const following = advance(next?.sequence ?? Infinity);
    event.followingUsage = summarizeUsage(following);
    event.followingUsageCount = following.length;
    event.nextStructuralEvent = next ? { sequence: next.sequence, type: next.type } : undefined;
    if (previous) event.beforeUsage = usageSummary(previous);
    for (const [index, field] of [
      [0, 'firstFollowingUsage'],
      [1, 'secondFollowingUsage']
    ]) {
      if (!following[index]) continue;
      event[field] = usageSummary(following[index]);
    }
    if (event.beforeUsage?.contextInputTokens > 0 && event.firstFollowingUsage) {
      // Adjacent requests also include intervening work; this is not isolated GC savings.
      event.adjacentInputReductionRate =
        1 - event.firstFollowingUsage.contextInputTokens / event.beforeUsage.contextInputTokens;
    }
  }
  return initialUsage;
}

function usageSummary(sample) {
  const contextInputTokens = sample.contextInputTokens ?? 0;
  const cacheReadTokens = sample.cacheReadTokens ?? 0;
  return {
    sequence: sample.sequence,
    executionId: sample.executionId,
    contextInputTokens,
    cacheReadTokens,
    cacheHitRate: contextInputTokens > 0 ? cacheReadTokens / contextInputTokens : undefined
  };
}

function timelineEntryFor(record, payload) {
  if (!TIMELINE_TYPES.has(record.type)) return undefined;
  const entry = {
    sequence: record.sequence,
    timestamp: record.timestamp,
    executionId: record.executionId,
    type: record.type
  };
  if (record.type === 'model.progress') {
    if (['EXECUTION', 'COMPACTION'].includes(payload.purpose)) entry.purpose = payload.purpose;
    if (
      [
        'text.delta',
        'text.completed',
        'reasoning.completed',
        'client_tool.call',
        'hosted_tool',
        'citation'
      ].includes(payload.lastVisibleType)
    )
      entry.lastVisibleType = payload.lastVisibleType;
    if (typeof payload.toolName === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(payload.toolName))
      entry.toolName = payload.toolName;
    for (const key of [
      'consecutiveBlankToolInputDeltas',
      'lastNonBlankToolInputIdleMs',
      'attempt',
      'visibleIdleMs',
      'generationIdleMs',
      'parsedEvents',
      'reasoningDeltas',
      'summaryDeltas',
      'toolInputDeltas',
      'blankToolInputDeltas',
      'generationEvents',
      'blankTextDeltas'
    ]) {
      if (Number.isSafeInteger(payload[key])) entry[key] = payload[key];
    }
  } else if (record.type === 'context.gc.completed') {
    const metrics = isRecord(payload.metrics) ? payload.metrics : {};
    entry.reclaimedTokens = numberValue(metrics.reclaimedTokens);
    entry.stage = stringValue(metrics.stage);
  } else if (record.type === 'responses.continuation') {
    const checkpoint = isRecord(payload.checkpoint) ? payload.checkpoint : {};
    entry.inputPrefixLength = numberValue(checkpoint.inputPrefixLength);
  } else if (record.type.startsWith('subagent.')) {
    entry.agentId = stringValue(payload.agentId);
    entry.status = stringValue(payload.status);
  }
  return entry;
}

function parseToolResult(value) {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveTimestampWindow(windowStart, windowEnd) {
  if (windowStart === undefined && windowEnd === undefined) return undefined;
  if (typeof windowStart !== 'string' || typeof windowEnd !== 'string')
    throw new TypeError('A timestamp window requires valid windowStart and windowEnd strings.');
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)
    throw new TypeError(
      'A timestamp window requires valid bounds with windowStart before windowEnd.'
    );
  return { start, end };
}

function numberValue(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value) {
  return typeof value === 'string' ? value : undefined;
}

function formatInteger(value) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value ?? 0);
}

function formatPercent(value) {
  return value === undefined ? '-' : `${(value * 100).toFixed(2)}%`;
}

function displayBoolean(value) {
  return value === undefined ? '-' : String(value);
}
