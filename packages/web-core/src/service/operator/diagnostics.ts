/** Page observations while at least one binding is active. Never collect request bodies, headers or URL queries. */
export function collectDiagnostics(signal: AbortSignal) {
  const logs: unknown[] = [],
    network: unknown[] = [];
  function record(list: unknown[], entry: unknown) {
    if (list.length >= 80) list.shift();
    list.push(entry);
  }
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    const old = console[level];
    const wrapper = (...args: unknown[]) => {
      old.apply(console, args);
      record(logs, {
        level,
        time: Date.now(),
        message: args
          .slice(0, 6)
          .map((x) => (typeof x === 'string' ? x.slice(0, 512) : typeof x))
          .join(' ')
      });
    };
    console[level] = wrapper;
    signal.addEventListener(
      'abort',
      () => {
        if (console[level] === wrapper) console[level] = old;
      },
      { once: true }
    );
  }
  window.addEventListener(
    'error',
    (e) => record(logs, { level: 'error', message: e.message?.slice(0, 512) }),
    { signal }
  );
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
      const url = new URL(entry.name, location.href);
      if (url.protocol === 'https:' || url.protocol === 'http:')
        record(network, {
          url: (url.origin + url.pathname).slice(0, 512),
          status: entry.responseStatus || null,
          duration: Math.round(entry.duration)
        });
    }
  });
  observer.observe({ entryTypes: ['resource'] });
  signal.addEventListener(
    'abort',
    () => {
      observer.disconnect();
      logs.length = network.length = 0;
    },
    { once: true }
  );
  return {
    read: (action: 'network' | 'console') => ({
      items: action === 'console' ? logs : network,
      partial: true,
      coverage: 'Recent page console and resource timing entries only.'
    })
  };
}
