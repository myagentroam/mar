export type MiniAppStoreChange =
  | { type: 'change'; key: string; revision: number; operation: 'set' | 'delete' }
  | { type: 'receipt'; receipt: { requestId: string; status: string } }
  | { type: 'resync' };
type Listener = (change: MiniAppStoreChange) => void;
/** A workbench scope multiplexes all widgets on its existing page transport. */
export function createMiniAppLiveClient(refresh?: () => void) {
  const listeners = new Map<string, Set<Listener>>();
  return {
    subscribe(id: string, receive: Listener) {
      const set = listeners.get(id) ?? new Set<Listener>();
      listeners.set(id, set);
      set.add(receive);
      return () => {
        set.delete(receive);
        if (!set.size) listeners.delete(id);
      };
    },
    changed(id: string, change: MiniAppStoreChange) {
      if (change.type === 'resync' || (change.type === 'change' && change.key === '$indicator'))
        refresh?.();
      listeners.get(id)?.forEach((receive) => receive(change));
    },
    resync() {
      refresh?.();
      for (const set of listeners.values()) set.forEach((receive) => receive({ type: 'resync' }));
    }
  };
}
export function connectStandaloneMiniAppEvents(
  path: string,
  credential: string,
  receive: Listener,
  ended: () => void
) {
  let disposed = false,
    delay = 500,
    socket: WebSocket,
    timer: number | undefined;
  function connect() {
    const url = new URL(path, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    socket.onopen = () => socket.send(credential);
    socket.onmessage = (event) => {
      if (!disposed) {
        delay = 500;
        receive(JSON.parse(event.data));
      }
    };
    socket.onclose = (event) => {
      if (disposed) return;
      if (event.code === 4003) {
        ended();
        return;
      }
      timer = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15000);
    };
  }
  connect();
  return () => {
    disposed = true;
    clearTimeout(timer);
    socket.close();
  };
}
