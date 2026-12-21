import type { RunPerformance } from '@myagentroam/protocol';
import { currentLocale, translate } from '../service/locale-preference-service.js';
import { cacheHitRate } from './usage-statistics-presentation.js';

// Stable metric keys let the compact heading introduce each value once, in either order.
export function sessionTiming(value: RunPerformance | undefined, compact = false) {
  const fields: { key: 'latency' | 'tps'; text: string }[] = [];
  if (value?.latencyMs !== undefined) {
    const ms = value.latencyMs;
    fields.push({
      key: 'latency',
      text: translate('generated.conversationTimeline.modelResponseLatency', {
        value: ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`
      })
    });
  }
  if (value?.tokensPerSecond !== undefined)
    fields.push({
      key: 'tps',
      text: translate(
        compact
          ? 'generated.conversationTimeline.compactOutputTps'
          : 'generated.conversationTimeline.providerOutputTps',
        { value: value.tokensPerSecond.toFixed(1) }
      )
    });
  return fields;
}

export function sessionPerformanceDetails(
  value: RunPerformance | undefined,
  compact = false
): string {
  const timing = sessionTiming(value, compact)
    .map((field) => field.text)
    .join(' · ');
  if (compact || value?.usage === undefined) return timing;
  const usage = value.usage;
  const count = (tokens: string | undefined) =>
    tokens === undefined ? '—' : new Intl.NumberFormat(currentLocale()).format(BigInt(tokens));
  const rate =
    usage.inputTokens === undefined || usage.cacheReadTokens === undefined
      ? '—'
      : cacheHitRate(usage.cacheReadTokens, usage.inputTokens, currentLocale(), 1);
  return [
    timing,
    [
      translate('generated.conversationTimeline.performanceInput', {
        value: count(usage.inputTokens)
      }),
      translate('generated.conversationTimeline.performanceOutput', {
        value: count(usage.outputTokens)
      }),
      translate('generated.conversationTimeline.performanceCacheHitRate', { value: rate })
    ].join(' · ')
  ]
    .filter(Boolean)
    .join('\n');
}
