const CONTEXT_TIMEOUT_MS = 15_000;
const cancellation = new AbortController();
process.once('SIGINT', () => cancellation.abort());
process.once('SIGTERM', () => cancellation.abort());

export async function openConnectorContext(scriptName) {
  if (typeof scriptName !== 'string' || !/^[a-z][a-z0-9-]*$/u.test(scriptName))
    throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
  const endpointValue = process.env.NODE_CONNECTOR_ENDPOINT;
  const variable = `NODE_CONNECTOR_${scriptName.toUpperCase().replaceAll('-', '_')}_HANDLE`;
  const handle = process.env[variable];
  if (!endpointValue || !handle) throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
  const endpoint = parseEndpoint(endpointValue);
  const config = await request(endpoint, handle, '/config', cancellation.signal, 'json');
  if (
    !isRecord(config) ||
    Object.values(config).some((value) => typeof value !== 'string' && typeof value !== 'boolean')
  )
    throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
  return Object.freeze({
    config: Object.freeze(config),
    signal: cancellation.signal,
    credentials: Object.freeze({
      get: async (name) => {
        if (typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(name))
          throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
        const value = await request(
          endpoint,
          handle,
          `/credentials/${encodeURIComponent(name)}`,
          cancellation.signal,
          'text',
          16_384
        );
        if (value.length === 0) throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
        return Object.freeze({
          type: name === 'proxy' ? 'SOCKS5_URL' : 'API_KEY',
          value
        });
      }
    })
  });
}

function parseEndpoint(value) {
  try {
    const endpoint = new URL(value);
    if (
      endpoint.protocol !== 'http:' ||
      endpoint.hostname !== '127.0.0.1' ||
      endpoint.port.length === 0 ||
      endpoint.username.length > 0 ||
      endpoint.password.length > 0 ||
      endpoint.pathname !== '/' ||
      endpoint.search.length > 0 ||
      endpoint.hash.length > 0
    )
      throw new Error();
    return endpoint.origin;
  } catch {
    throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
  }
}

async function request(endpoint, handle, path, signal, responseType, limit = 256 * 1024) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CONTEXT_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) controller.abort();
  try {
    const response = await fetch(`${endpoint}${path}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${handle}`,
        accept: responseType === 'json' ? 'application/json' : 'text/plain'
      },
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal
    });
    if (response.status === 401 || response.status === 403 || response.status === 404)
      throw connectorError(
        path.startsWith('/credentials/')
          ? 'CONNECTOR_CREDENTIAL_UNAVAILABLE'
          : 'CONNECTOR_CONTEXT_UNAVAILABLE'
      );
    if (!response.ok) throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > limit) {
      await response.body?.cancel().catch(() => undefined);
      throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
    }
    const bytes = await readLimited(response, limit, controller.signal);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (responseType === 'text') return text;
    try {
      return JSON.parse(text);
    } catch {
      throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
    }
  } catch (error) {
    if (error?.code === 'CONNECTOR_CREDENTIAL_UNAVAILABLE') throw error;
    throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
}

async function readLimited(response, limit, signal) {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw connectorError('CONNECTOR_CONTEXT_UNAVAILABLE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function connectorError(code) {
  return Object.assign(new Error(`${code}: Connector credential context is unavailable.`), {
    code
  });
}
