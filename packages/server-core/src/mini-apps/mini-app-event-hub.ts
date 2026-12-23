import type {} from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { isAllowedOrigin } from '../auth.js';
import { sendError } from '../http-errors.js';
import type {
  MiniAppRuntimeTarget,
  createMiniAppRuntimeLeases
} from './mini-app-runtime-leases.js';

type Change =
  | { type: 'change'; operation: 'set' | 'delete'; key: string; revision: number }
  | { type: 'receipt'; receipt: { requestId: string; status: string } }
  | { type: 'resync' };
type Receiver = { target: MiniAppRuntimeTarget; send: (change: Change) => void; end: () => void };
/** Workbench clients reuse their page connection. Standalone and token-only
 * shells have no workbench identity and bind a single socket to their own run. */
export function createMiniAppEventHub(push: (user: number, event: object) => void) {
  const listeners = new Map<string, Receiver>();
  function end(runtimeId: string) {
    const listener = listeners.get(runtimeId);
    listeners.delete(runtimeId);
    listener?.end();
  }
  function changed(scope: Pick<MiniAppRuntimeTarget, 'appId' | 'userId'>, change: Change) {
    push(scope.userId, { type: 'miniApp.changed', appId: scope.appId, change });
    for (const listener of listeners.values())
      if (
        listener.target.appId === scope.appId &&
        listener.target.userId === scope.userId &&
        (change.type !== 'receipt' || listener.target.chat)
      )
        listener.send(change);
  }
  function register(
    app: FastifyInstance,
    runs: ReturnType<typeof createMiniAppRuntimeLeases>,
    publicOrigin: string | undefined
  ) {
    app.get<{ Params: { runtimeId: string } }>(
      '/api/experimental/app-runtime/:runtimeId/live',
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (!isAllowedOrigin(request, publicOrigin))
            return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        }
      },
      (socket, request) => {
        const { runtimeId } = request.params;
        const timer = setTimeout(() => socket.close(4003), 10000);
        let receiver: Receiver | undefined;
        socket.once('close', () => {
          clearTimeout(timer);
          if (receiver && listeners.get(runtimeId) === receiver) listeners.delete(runtimeId);
        });
        socket.once('message', async (data) => {
          try {
            if (!Buffer.isBuffer(data) || data.length > 128) {
              socket.close(4003);
              return;
            }
            const target = await runs.resolve(runtimeId, data.toString());
            if (!target || !target.sdk) {
              socket.close(4003);
              return;
            }
            if (socket.readyState !== socket.OPEN) return;
            clearTimeout(timer);
            end(runtimeId);
            receiver = {
              target,
              send(change) {
                if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(change));
              },
              end() {
                socket.close(4003);
              }
            };
            listeners.set(runtimeId, receiver);
            receiver.send({ type: 'resync' });
          } catch {
            socket.close(1011);
          }
        });
      }
    );
  }
  return { changed, end, register };
}
