import { fetch, Socks5ProxyAgent } from 'undici';

/** A diagnostic from the Server, never a caller-selected destination or a traffic relay. */
export async function probeNetworkProxy(url: string) {
  const started = performance.now();
  const dispatcher = new Socks5ProxyAgent(url);
  try {
    const response = await fetch('https://example.com/', {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      dispatcher
    });
    if (!response.ok) throw new Error('NETWORK_PROXY_TEST_FAILED');
    return { durationMs: Math.round(performance.now() - started) };
  } catch {
    // Transport failures may contain proxy credentials. Never expose the cause.
    throw new Error('NETWORK_PROXY_TEST_FAILED');
  } finally {
    await dispatcher.destroy();
  }
}
