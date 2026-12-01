const ADMISSION_COSTS_MS = [0, 5, 25];

/** Replay only fully observed rounds. No command, result, or tool identity is needed. */
export function replayToolOverlapRound(round, admissionMs) {
  if (
    !round?.normalStreamExit ||
    round.overflow ||
    !orderedTimes([
      round.streamExitAtMs,
      round.afterModelAtMs,
      round.batchResultAtMs,
      round.nextRequestAtMs
    ]) ||
    !Array.isArray(round.calls) ||
    !round.calls.length
  )
    return undefined;

  let baselineBarrier = round.afterModelAtMs;
  let baselineReaders = baselineBarrier;
  let candidateBarrier = 0;
  let candidateReaders = 0;
  let eligibleCalls = 0;
  let firstCandidateReadyAtMs = Infinity;
  for (const call of round.calls) {
    if (
      typeof call?.serial !== 'boolean' ||
      !orderedTimes([call.readyAtMs, round.streamExitAtMs]) ||
      !orderedTimes([
        round.afterModelAtMs,
        call.workAtMs,
        call.resultAtMs,
        round.batchResultAtMs
      ]) ||
      (call.handlerAtMs !== undefined &&
        !orderedTimes([call.workAtMs, call.handlerAtMs, call.resultAtMs]))
    )
      return undefined;

    const baselineGate = call.serial ? baselineReaders : baselineBarrier;
    const candidateGate = call.serial ? candidateReaders : candidateBarrier;
    if (call.workAtMs < baselineGate) return undefined;
    const early = call.kind === 'exec' && call.eligible === true && call.handlerAtMs !== undefined;
    if (early) {
      eligibleCalls++;
      firstCandidateReadyAtMs = Math.min(firstCandidateReadyAtMs, call.readyAtMs);
    }
    // Keep measured queue/dispatch, permission, Hook, execution and projection time fixed.
    // Only the release time and the new admission write can differ in this estimate.
    const releaseAt = early ? call.readyAtMs : round.afterModelAtMs;
    const candidateResultAt =
      Math.max(releaseAt, candidateGate) +
      (call.workAtMs - baselineGate) +
      (call.resultAtMs - call.workAtMs) +
      (early ? admissionMs : 0);
    if (call.serial) {
      baselineBarrier = baselineReaders = call.resultAtMs;
      candidateBarrier = candidateReaders = candidateResultAt;
    } else {
      baselineReaders = Math.max(baselineReaders, call.resultAtMs);
      candidateReaders = Math.max(candidateReaders, candidateResultAt);
    }
  }

  const gainMs = baselineReaders - Math.max(round.afterModelAtMs, candidateReaders);
  return {
    eligibleCalls,
    firstCandidateTailMs: eligibleCalls
      ? round.streamExitAtMs - firstCandidateReadyAtMs
      : undefined,
    afterModelDelayMs: round.afterModelAtMs - round.streamExitAtMs,
    observedStreamExitToNextRequestMs: round.nextRequestAtMs - round.streamExitAtMs,
    nextRequestAdvanceMs: gainMs
  };
}

export function createToolOverlapAnalysis() {
  let traces = 0;
  let droppedRounds = 0;
  let excludedRounds = 0;
  const groups = new Map();
  return {
    observe(trace) {
      const { rounds, protocol, droppedRounds: dropped } = trace ?? {};
      if (!Array.isArray(rounds)) return;
      traces++;
      if (Number.isSafeInteger(dropped) && dropped > 0) droppedRounds += dropped;
      for (const round of rounds) {
        const ideal = replayToolOverlapRound(round, 0);
        if (!ideal) {
          excludedRounds++;
          continue;
        }
        const provider =
          protocol === 'OPENAI_RESPONSES' || protocol === 'ANTHROPIC_MESSAGES' ? protocol : 'other';
        const shape =
          round.calls.length === 1
            ? round.calls[0].kind === 'exec'
              ? 'single_exec'
              : 'other'
            : round.calls.every((call) => call.kind === 'exec')
              ? 'multiple_exec'
              : 'mixed';
        const key = `${provider}:${shape}`;
        const group = groups.get(key) ?? {
          provider,
          shape,
          rounds: 0,
          eligibleRounds: 0,
          withIdealGain: 0,
          tailMs: [],
          settleMs: [],
          observedMs: [],
          gains: ADMISSION_COSTS_MS.map(() => [])
        };
        groups.set(key, group);
        group.rounds++;
        if (ideal.eligibleCalls) {
          group.eligibleRounds++;
          group.tailMs.push(ideal.firstCandidateTailMs);
        }
        if (ideal.nextRequestAdvanceMs > 0) group.withIdealGain++;
        group.settleMs.push(ideal.afterModelDelayMs);
        group.observedMs.push(ideal.observedStreamExitToNextRequestMs);
        for (const [index, cost] of ADMISSION_COSTS_MS.entries()) {
          const gain = cost === 0 ? ideal : replayToolOverlapRound(round, cost);
          group.gains[index].push(gain.nextRequestAdvanceMs);
        }
      }
    },
    finish() {
      if (!traces) return undefined;
      return {
        traces,
        excludedRounds,
        droppedRounds,
        cohorts: [...groups.values()].map(({ tailMs, settleMs, observedMs, gains, ...group }) => ({
          ...group,
          firstEligibleCallToStreamExitMs: percentiles(tailMs),
          streamExitToAfterModelMs: percentiles(settleMs),
          observedStreamExitToNextRequestMs: percentiles(observedMs),
          scenarios: ADMISSION_COSTS_MS.map((admissionMs, index) => ({
            admissionMs,
            roundsFaster: gains[index].filter((gain) => gain > 0).length,
            roundsSlower: gains[index].filter((gain) => gain < 0).length,
            nextRequestAdvanceMs: percentiles(gains[index])
          }))
        }))
      };
    }
  };
}

function orderedTimes(times) {
  return times.every((value, index) => Number.isFinite(value) && value >= (times[index - 1] ?? 0));
}

function percentiles(values) {
  if (!values.length) return undefined;
  values.sort((a, b) => a - b);
  return {
    p50: values[Math.ceil(values.length * 0.5) - 1],
    p95: values[Math.ceil(values.length * 0.95) - 1]
  };
}
