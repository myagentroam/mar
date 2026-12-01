import type { ExtensionSessionContextProvider } from '@myagentroam/agent/extensions';
import type { OrchestrationInputSource } from './input-source.js';
import { WhiteboardService } from './whiteboard/whiteboard-service.js';
import type { WhiteboardSnapshot } from './whiteboard/whiteboard-store.js';

interface DeliveredBoard {
  readonly runId: string;
  readonly rootRunId: string;
  readonly boardId: string;
  readonly revision: number;
  readonly follow: object | undefined;
  readonly contextGeneration: string | undefined;
  readonly entries: WhiteboardSnapshot['entries'];
}

/** Connects applied inputs to Whiteboard delivery and reconnection. Session/Run state stays in Node Runtime. */
export class NodeOrchestration {
  private readonly incoming = new Map<string, Map<string, OrchestrationInputSource>>();

  constructor(readonly whiteboard: WhiteboardService) {}

  prepareInput(
    runId: string,
    clientMessageId: string | undefined,
    source: OrchestrationInputSource | undefined
  ): () => void {
    // An existing follow can become unavailable before the message is adopted. Check its
    // availability at capture and acceptance, not during input preparation.
    if (
      !source?.hasMessage ||
      !clientMessageId ||
      source.runId === runId ||
      !this.whiteboard.hasFollow(runId)
    )
      return () => {};
    let pending = this.incoming.get(runId);
    if (!pending) this.incoming.set(runId, (pending = new Map()));
    pending.set(clientMessageId, source);
    return () => {
      pending.delete(clientMessageId);
      if (pending.size === 0 && this.incoming.get(runId) === pending) this.incoming.delete(runId);
    };
  }

  release(runId: string, workspaceId: string): void {
    this.incoming.delete(runId);
    this.whiteboard.release(runId, workspaceId);
  }

  /** The SDK owns delivery/acknowledgement and the wait barrier; Node supplies the current view. */
  context(
    currentRun: () => string | undefined,
    children: ExtensionSessionContextProvider
  ): Pick<ExtensionSessionContextProvider, 'requestContext' | 'wake'> {
    const childWake = children.wake;
    const delivered = new Map<'own' | 'followed', DeliveredBoard>();
    const pendingWhiteboard = () => {
      const runId = currentRun();
      return (
        runId !== undefined &&
        this.whiteboard.pending(
          runId,
          [...delivered.values()].filter((item) => item.runId === runId)
        )
      );
    };
    return {
      requestContext: ({ clientMessageIds, contextGeneration, signal }) => {
        signal.throwIfAborted();
        const runId = currentRun();
        if (!runId) return {};
        const incoming = this.incoming.get(runId);
        const adopted = incoming
          ? clientMessageIds.flatMap((id) => {
              const source = incoming.get(id);
              return source ? [{ id, source }] : [];
            })
          : [];
        const { views, accept: acceptView } = this.whiteboard.capture(
          runId,
          adopted.map(({ source }) => source.runId)
        );
        const accept = (hasClientMessage: (id: string) => boolean) => {
          if (currentRun() !== runId) return false;
          let inputsCurrent = true;
          for (const { id, source } of adopted) {
            if (!hasClientMessage(id) || incoming?.get(id) !== source) inputsCurrent = false;
          }
          if (!inputsCurrent || !acceptView()) return false;
          if (incoming) {
            for (const { id } of adopted) incoming.delete(id);
            if (incoming.size === 0 && this.incoming.get(runId) === incoming)
              this.incoming.delete(runId);
          }
          return true;
        };
        // A missing followed view means no snapshot to deliver. Detachment preserves the follow;
        // leave ends it. Neither clears the board or adds a marker to the model's existing context.
        const captured = views.flatMap(
          ({
            role,
            rootRunId,
            follow,
            snapshot: { boardId, boardRevision, entries },
            latestChange
          }) => {
            const prior = delivered.get(role);
            // The own board belongs to the Session; only a followed board's baseline belongs
            // to a Run binding. Run IDs still scope the delivery receipts used by wake.pending.
            const previous =
              prior?.boardId === boardId &&
              prior.contextGeneration === contextGeneration &&
              (role === 'own' ||
                (prior.runId === runId && prior.rootRunId === rootRunId && prior.follow === follow))
                ? prior
                : undefined;
            if (previous?.revision === boardRevision) return [];
            const lastChange =
              previous && latestChange
                ? { actorAgentId: latestChange.actorSessionId, summary: latestChange.summary }
                : undefined;
            const header =
              role === 'own'
                ? `Own board (your Agent ID: ${JSON.stringify(boardId)})`
                : 'Followed board';
            let content: string;
            if (previous) {
              const entryRevisions = new Map(
                previous.entries.map(({ id, revision }) => [id, revision])
              );
              const upsertedEntries = entries.filter(({ id, revision }) => {
                const priorRevision = entryRevisions.get(id);
                entryRevisions.delete(id);
                return priorRevision !== revision;
              });
              const delta = {
                kind: 'delta',
                boardAgentId: boardId,
                baseRevision: previous.revision,
                boardRevision,
                upsertedEntries,
                removedEntryIds: [...entryRevisions.keys()],
                lastChange
              };
              content = `${header} delta (apply only these changes to this board at baseRevision; keep all other entries):\n${JSON.stringify(delta)}`;
            } else {
              const snapshot = { kind: 'snapshot', boardAgentId: boardId, boardRevision, entries };
              content = `${header} full snapshot (use as the new baseline for this block):\n${JSON.stringify(snapshot)}`;
            }
            return [
              {
                role,
                delivery: {
                  runId,
                  rootRunId,
                  follow,
                  boardId,
                  revision: boardRevision,
                  contextGeneration,
                  entries
                },
                item: {
                  id: role === 'own' ? 'mar.node.whiteboard.own' : 'mar.node.whiteboard',
                  content
                }
              }
            ];
          }
        );
        return {
          accept,
          items: captured.map(({ item }) => item),
          acknowledge: (ids) => {
            for (const { role, item, delivery } of captured) {
              if (ids.has(item.id)) delivered.set(role, delivery);
            }
          }
        };
      },
      wake: {
        pending: () => (childWake?.pending() ?? false) || pendingWhiteboard(),
        reason: () => (childWake?.pending() ? 'subagent_message' : 'context_update'),
        subscribe: (listener) => {
          const runId = currentRun();
          const unsubscribeChildren = childWake?.subscribe(listener);
          const unsubscribeBoard = runId ? this.whiteboard.subscribe(runId, listener) : undefined;
          return () => {
            unsubscribeChildren?.();
            unsubscribeBoard?.();
          };
        }
      }
    };
  }
}
