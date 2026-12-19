import { SESSION_TITLE_BATCH_LIMIT } from '@myagentroam/protocol';
import type {
  AutomationCardSummary,
  AutomationScope,
  AutomationSessionScope,
  automationClient
} from './automation-client.js';

const MAX_ACTIVE = 4;
type Batch = AutomationScope & { ids: string[] };

/** One queue per panel, shared by appended pages. Replacing the list retires its bindings. */
export function createAutomationSessionTitles(client: ReturnType<typeof automationClient>) {
  const bindings = new Map<string, AutomationCardSummary[]>();
  const queue: Batch[] = [];
  let controller = new AbortController();
  let active = 0;
  const key = ({ nodeId, workspaceId }: AutomationScope, id: string) =>
    JSON.stringify([nodeId, workspaceId, id]);

  function reset() {
    controller.abort();
    controller = new AbortController();
    queue.length = 0;
    bindings.clear();
  }

  async function read(batch: Batch, signal: AbortSignal) {
    const { ids } = batch;
    if (ids.length === 1) {
      const id = ids[0]!;
      const title = await client.sessionTitle({ ...batch, sessionId: id }, signal);
      if (title && !signal.aborted)
        for (const card of bindings.get(key(batch, id)) ?? []) card.sessionTitle = title;
      return;
    }
    const result = await client.sessionTitles(batch, ids, signal);
    if (signal.aborted) return;
    if (!('titles' in result)) {
      // Only an ordinary list response from an older Node permits individual retries.
      if (result.unsupported === true) for (const id of ids) queue.push({ ...batch, ids: [id] });
      return;
    }
    const titles = new Map(result.titles.map(({ id, title }) => [id, title]));
    for (const id of ids) {
      const title = titles.get(id);
      if (title) for (const card of bindings.get(key(batch, id)) ?? []) card.sessionTitle = title;
    }
  }

  function pump() {
    while (active < MAX_ACTIVE && queue.length) {
      active++;
      void read(queue.shift()!, controller.signal)
        .catch(() => {
          // Missing titles never block opening the task or retry the entire batch.
        })
        .finally(() => {
          active--;
          pump();
        });
    }
  }

  function load(
    items: AutomationCardSummary[],
    context?: { scope: AutomationSessionScope; title: string }
  ) {
    const groups = new Map<string, Batch>();
    for (const item of items) {
      const { nodeId, workspaceId, sessionId } = item;
      if (item.targetKind !== 'existing' || !sessionId || item.offline || item.sessionTitle)
        continue;
      const binding = key(item, sessionId);
      if (context && binding === key(context.scope, context.scope.sessionId)) {
        item.sessionTitle = context.title;
        continue;
      }
      const cards = bindings.get(binding);
      if (cards) {
        if (cards[0]?.sessionTitle) item.sessionTitle = cards[0].sessionTitle;
        cards.push(item);
        continue;
      }
      bindings.set(binding, [item]);
      const scope = JSON.stringify([nodeId, workspaceId]);
      let batch = groups.get(scope);
      if (!batch || batch.ids.length === SESSION_TITLE_BATCH_LIMIT) {
        batch = { nodeId, workspaceId, ids: [] };
        groups.set(scope, batch);
        queue.push(batch);
      }
      batch.ids.push(sessionId);
    }
    pump();
  }
  return { load, reset };
}
