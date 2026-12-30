// The entry script runs before application code. The parent receives a fresh
// port, never a command channel routed by the shared opaque origin string.
(() => {
  const script = document.currentScript;
  if (!script?.dataset.bridge || parent === window) return;
  const { port1, port2 } = new MessageChannel();
  const lifetime = new AbortController();
  async function feedback(kind, options) {
    if ((await call('context.get')).surface === 'widget') return call('ui', kind, options);
    try {
      const { presentMiniAppFeedback } = await import('mar:ui');
      return await presentMiniAppFeedback(kind, options, '', lifetime.signal);
    } catch (error) {
      throw Object.assign(error, {
        code: ['UI_BUSY', 'UI_INVALID_OPTIONS'].includes(error.message)
          ? error.message
          : 'UI_UNAVAILABLE'
      });
    }
  }
  const pending = new Map(),
    receipts = new Set(),
    watchers = new Set();
  let sequence = 0,
    closing = false;
  // Keyboard events do not bubble out of a document. Leave inner dialogs and
  // composing editors in control before asking the owning surface to close.
  window.addEventListener(
    'keydown',
    (event) => {
      if (
        closing ||
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector(':modal, :popover-open')
      )
        return;
      setTimeout(() => {
        if (!closing && !event.defaultPrevented) port1.postMessage({ type: 'dismiss' });
      }, 0);
    },
    { signal: lifetime.signal }
  );
  function call(method, key, value) {
    return new Promise((resolve, reject) => {
      if (closing) throw Object.assign(Error('Runtime closed'), { code: 'RUNTIME_CLOSED' });
      const id = ++sequence;
      try {
        port1.postMessage({ id, method, key, value });
      } catch {
        throw Object.assign(Error('Invalid local value'), { code: 'INVALID_LOCAL_VALUE' });
      }
      pending.set(id, { resolve, reject, method });
    });
  }
  let appliedColors = [];
  port1.onmessage = ({ data }) => {
    if (data.type === 'navigate') {
      if (location.hash !== data.path) location.hash = data.path;
      return;
    }
    if (data.type === 'appearance') {
      const root = document.documentElement;
      root.lang = data.locale;
      root.style.colorScheme = data.theme;
      root.dataset.theme = data.theme;
      if (data.themeCss) {
        const sheet = document.createElement('style');
        sheet.textContent = data.themeCss;
        document.head.prepend(sheet);
      }
      // Each event replaces the previous set; never clear an application's own styles.
      for (const name of appliedColors) root.style.removeProperty(name);
      appliedColors = Object.keys(data.properties);
      root.dataset.marTheme = data.theme;
      for (const [name, value] of Object.entries(data.properties))
        root.style.setProperty(name, value);
      port1.postMessage({ type: 'appearance-applied' });
      window.dispatchEvent(new CustomEvent('mar:themechange', { detail: { theme: data.theme } }));
      return;
    }
    if (data.type === 'store') {
      if (data.event.type === 'receipt' || data.event.type === 'resync')
        for (const fn of receipts)
          queueMicrotask(() => {
            if (receipts.has(fn)) fn(data.event.receipt ?? data.event);
          });
      if (data.event.type === 'receipt') return;
      for (const sub of watchers)
        if (data.event.type === 'resync' || data.event.key.startsWith(sub.prefix))
          queueMicrotask(() => {
            if (watchers.has(sub)) sub.fn(data.event);
          });
      return;
    }
    if (data.type === 'close') {
      closing = true;
      lifetime.abort();
      port1.postMessage({ type: 'closed' });
      return;
    }
    const task = pending.get(data.id);
    if (!task) return;
    pending.delete(data.id);
    if (data.code)
      task.reject(
        Object.assign(Error(data.message ?? data.code), {
          code: data.code,
          requestId: data.requestId,
          ...(task.method === 'agent.send'
            ? {
                definitelyRejected: [
                  'CONFIG_UNDECLARED',
                  'APP_CHAT_REQUIRED',
                  'ACCEPTANCE_REJECTED',
                  'REQUEST_ID_CONFLICT',
                  'APP_PAYLOAD_LIMIT',
                  'APP_REQUEST_INVALID',
                  'APP_DISABLED'
                ].includes(data.code)
              }
            : {}),
          ...(task.method === 'agent.get'
            ? {
                permanent: [
                  'CONFIG_UNDECLARED',
                  'APP_RECEIPT_EXPIRED',
                  'ACCEPTANCE_REJECTED',
                  'ACCEPTANCE_UNRECOVERABLE',
                  'APP_RUNTIME_EXPIRED'
                ].includes(data.code)
              }
            : {}),
          ...(data.parameters?.currentRevision === undefined
            ? {}
            : { currentRevision: Number(data.parameters.currentRevision) })
        })
      );
    else task.resolve(data.result);
  };
  window.mar = {
    app: {
      ui: Object.fromEntries(
        ['confirm', 'prompt', 'dialog', 'actionSheet', 'toast'].map((kind) => [
          kind,
          (options) => feedback(kind, options)
        ])
      ),
      agent: {
        subscribe(fn) {
          if (typeof fn !== 'function') throw TypeError('Invalid subscription');
          const receive = (event) => fn(event);
          receipts.add(receive);
          return () => receipts.delete(receive);
        },
        send: (input) => call('agent.send', '', input),
        async get(id) {
          // Only retry reads. A missing row can race initial registration.
          for (const delay of [200, 600]) {
            try {
              return await call('agent.get', id);
            } catch (error) {
              if (
                !['APP_REQUEST_NOT_FOUND', 'REQUEST_FAILED', 'NETWORK_UNAVAILABLE'].includes(
                  error.code
                )
              )
                throw error;
              await new Promise((resolve) => setTimeout(resolve, delay));
            }
          }
          return call('agent.get', id);
        }
      },
      open: (options) => call('open', '', options),
      context: { get: () => call('context.get') },
      config: { get: (key) => call('config.get', key) },
      store: {
        watch(prefix, fn) {
          if (typeof prefix !== 'string' || typeof fn !== 'function')
            throw TypeError('Invalid subscription');
          const sub = { prefix, fn };
          watchers.add(sub);
          queueMicrotask(() => {
            if (watchers.has(sub)) fn({ type: 'resync' });
          });
          return () => watchers.delete(sub);
        },
        usage: (input) => call('store.usage', '', { input }),
        collection: (name) => ({
          define: (input) => call('store.define', name, { input }),
          query: (input) => call('store.query', name, { input })
        }),
        batch: (input) => call('store.batch', '', { input }),
        changes: (input) => call('store.changes', '', { input }),
        getMany: (input) => call('store.getMany', '', { input }),
        get: (key) => call('store.get', key),
        list: (prefix = '', options = {}) => call('store.list', prefix, options),
        set: (key, value, options) =>
          call('store.set', key, { value, ifRevision: options?.ifRevision }),
        delete: (key, options) => call('store.delete', key, { ifRevision: options?.ifRevision })
      },
      local: {
        get: (key) => call('local.get', key),
        set: (key, value) => call('local.set', key, value),
        delete: (key) => call('local.delete', key)
      }
    }
  };
  parent.postMessage(
    { type: 'mini-app-ready', bridgeId: script.dataset.bridge },
    new URL(script.src).origin,
    [port2]
  );
  script.remove();
})();
