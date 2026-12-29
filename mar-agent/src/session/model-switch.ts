import { markupText } from '../prompts/markup.js';
import type { SessionRecord } from './record-contract.js';
import type { SessionModelMessage } from './model-request.js';

function upstream(value: unknown) {
  return typeof value === 'string' &&
    value.trim() &&
    value.length <= 256 &&
    !/[\r\n]|:\/\//u.test(value)
    ? value
    : undefined;
}

/** Fold the active journal during normal restore. A header selects a model; only
 * durable assistant work takes ownership, even if the execution later fails. */
export class ModelWorkHistory {
  private active: string | undefined;
  private selected: string | undefined;
  private previous: string | undefined;
  private readonly pending = new Set<string>();

  observe(record: SessionRecord) {
    const { type, executionId } = record;
    // Older GC checkpoint bodies and unrelated journal payloads stay lazy.
    if (
      type !== 'compact.completed' &&
      type !== 'execution.header' &&
      type !== 'model.context' &&
      type !== 'message.completed' &&
      type !== 'plan.completed'
    )
      return;
    const payload = record.payload as Record<string, unknown> | undefined;
    if (type === 'compact.completed') {
      this.active = executionId;
      this.selected = upstream(payload?.executionUpstreamModelId);
      this.previous = upstream(payload?.workUpstreamModelId);
      this.pending.clear();
      if (executionId && payload?.pendingModelSwitch === true) this.pending.add(executionId);
    } else if (type === 'execution.header') {
      this.active = executionId;
      this.selected = payload?.mode === 'compact' ? undefined : upstream(payload?.upstreamModelId);
    } else if (type === 'model.context' && executionId && payload?.modelSwitch === executionId) {
      this.pending.add(executionId);
    } else if (
      ((type === 'message.completed' || type === 'plan.completed') &&
        typeof payload?.text === 'string' &&
        payload.text.trim()) ||
      (type === 'model.context' && payload?.role === 'tool_call')
    ) {
      this.previous = executionId && executionId === this.active ? this.selected : undefined;
      if (executionId) this.pending.delete(executionId);
    }
  }

  // A candidate is visible to its own execution, but not a later planner or replay.
  hidesBoundary(id: string | undefined, activeExecutionId: string | undefined) {
    return id !== activeExecutionId && this.pendingSwitch(id);
  }

  private pendingSwitch(id: string | undefined) {
    return !!id && this.pending.has(id);
  }

  checkpoint(executionId: string) {
    return {
      ...(this.previous && { workUpstreamModelId: this.previous }),
      ...(this.active === executionId &&
        this.selected && { executionUpstreamModelId: this.selected }),
      ...(this.pendingSwitch(executionId) && { pendingModelSwitch: true })
    };
  }

  boundary(modelId: string, executionId: string): SessionModelMessage | undefined {
    const current = upstream(modelId);
    if (!this.previous || !current || this.previous === current) return undefined;
    return {
      role: 'user',
      contextKind: 'contextual',
      modelSwitch: executionId,
      content: markupText(
        'mar_model_switch',
        `\nPrevious model: ${this.previous}\nCurrent model: ${current}\nThe preceding work was performed by a different model. Independently assess prior conclusions when relevant.\n`
      )
    };
  }
}
