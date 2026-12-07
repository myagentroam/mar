import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { openPrivateTerminalBroker, TerminalBrokerClient } from './terminal-broker-client.mjs';
import { connectCliNodeRelay } from './node-relay.mjs';

const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
/** Wire contract for Cua action frames; v1 Nodes cannot interpret them. */
const COMPUTER_USE_API_VERSION = 2;
// Fits a full public error envelope, including JSON escapes for the 32 bounded parameters.
const MAX_ERROR_RESPONSE_BYTES = 256 * 1024;

export class MarctlClient {
  #serverUrl;
  #key;
  #fetch;
  #translate;
  #requestTimeoutMs;
  #reuseTerminalConnections;

  constructor({
    serverUrl,
    key,
    fetchImpl = globalThis.fetch,
    translate = createTranslator(),
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    reuseTerminalConnections = false
  }) {
    this.#serverUrl = serverUrl;
    this.#key = key;
    this.#fetch = fetchImpl;
    this.#translate = translate;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#reuseTerminalConnections = reuseTerminalConnections;
    if (typeof this.#fetch !== 'function')
      throw new MarctlError(this.#translate('errors.fetchUnavailable'));
  }

  async listNodes() {
    const payload = await this.#requestJson('/api/marctl/nodes');
    if (!isRecord(payload) || !Array.isArray(payload.nodes))
      throw new MarctlError(this.#translate('errors.serverInvalidNodes'));

    return payload.nodes.map((node) => {
      if (
        !isRecord(node) ||
        !isNonEmptyString(node.id) ||
        typeof node.connected !== 'boolean' ||
        (node.displayName !== undefined && typeof node.displayName !== 'string') ||
        (node.platform !== undefined && typeof node.platform !== 'string')
      )
        throw new MarctlError(this.#translate('errors.serverInvalidNodes'));
      return {
        id: node.id,
        ...(node.displayName === undefined ? {} : { displayName: node.displayName }),
        connected: node.connected,
        ...(node.platform === undefined ? {} : { platform: node.platform })
      };
    });
  }

  async sessionCommand(body, { timeoutMs, signal } = {}) {
    const result = await this.#requestJson('/api/marctl/sessions', {
      method: 'POST',
      body,
      preserveError: true,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(signal === undefined ? {} : { signal })
    });
    if (!isRecord(result))
      throw new MarctlError(this.#translate('errors.serverInvalidJson'), {
        code: 'MARCTL_RESPONSE_INVALID'
      });
    return result;
  }

  async createTerminal({ nodeId, rows, cols, command, copy }) {
    validateNodeId(nodeId, this.#translate);
    validateDimensions(rows, cols, this.#translate);
    if (command !== undefined && typeof command !== 'string')
      throw new MarctlError(this.#translate('errors.terminalCommandInvalid'));
    const payload = await this.#requestJson(
      copy === undefined ? '/api/marctl/terminals' : '/api/marctl/terminals/copy',
      {
        method: 'POST',
        // Both endpoints return public diagnostics, before any transport is selected.
        preserveError: true,
        body:
          copy === undefined
            ? { nodeId, rows, cols, ...(command === undefined ? {} : { command }) }
            : { nodeId, copy }
      }
    );
    if (!isRecord(payload) || !isNonEmptyString(payload.terminalId))
      throw new MarctlError(this.#translate('errors.serverInvalidTerminalId'));
    return payload.terminalId;
  }

  async openComputer(nodeId, signal) {
    validateNodeId(nodeId, this.#translate);
    const result = await this.#requestJson('/api/marctl/computer', {
      method: 'POST',
      body: { nodeId, apiVersion: COMPUTER_USE_API_VERSION },
      preserveError: true,
      signal
    });
    if (!isNonEmptyString(result?.terminalId) || !isNonEmptyString(result.ticket))
      throw new MarctlError(this.#translate('errors.terminalFrameInvalid'));
    // The Server echoes the negotiated version. A Server that predates v2 omits
    // it; accepting that undefined would let this CLI speak v2 framing to a v1
    // Node and misread the stream, so a missing version is a v1 Server.
    if (result.apiVersion !== COMPUTER_USE_API_VERSION)
      throw new MarctlError(this.#translate('errors.computerServerVersionUnsupported'), {
        code: 'COMPUTER_USE_SERVER_VERSION_UNSUPPORTED'
      });
    return result;
  }

  async getTerminalManifest(nodeId) {
    validateNodeId(nodeId, this.#translate);
    const payload = await this.#requestJson(
      `/api/marctl/nodes/${encodeURIComponent(nodeId)}/manifest`
    );
    if (
      !isRecord(payload) ||
      !isRecord(payload.manifest) ||
      !isNonEmptyString(payload.manifest.nodeGeneration)
    )
      throw new MarctlError(this.#translate('errors.serverInvalidManifest'));
    return payload.manifest;
  }

  async createAttachTicket({ nodeId, terminalId, afterSequence }) {
    validateNodeId(nodeId, this.#translate);
    validateTerminalId(terminalId, this.#translate);
    if (afterSequence !== undefined && (!Number.isSafeInteger(afterSequence) || afterSequence < 0))
      throw new MarctlError(this.#translate('errors.terminalSequenceInvalid'));

    const body = { nodeId };
    if (afterSequence !== undefined) body.afterSequence = afterSequence;
    const payload = await this.#requestJson(
      `/api/marctl/terminals/${encodeURIComponent(terminalId)}/attach-ticket`,
      { method: 'POST', body }
    );
    if (!isRecord(payload) || !isNonEmptyString(payload.ticket))
      throw new MarctlError(this.#translate('errors.serverInvalidTicket'));
    return payload.ticket;
  }

  async deleteTerminal({ nodeId, terminalId }) {
    validateNodeId(nodeId, this.#translate);
    validateTerminalId(terminalId, this.#translate);
    await this.#request('/api/marctl/terminals/' + encodeURIComponent(terminalId), {
      method: 'DELETE',
      body: { nodeId },
      preserveError: true
    });
  }

  openTerminalEndpoint({ nodeId, terminalId, ticket, computer }) {
    const config = { serverUrl: this.#serverUrl, key: this.#key, nodeId };
    const request = { terminalId, ticket, computer };
    const openPrivate = () => openPrivateTerminalBroker(config, request);
    return this.#reuseTerminalConnections
      ? new TerminalBrokerClient(config, request, openPrivate)
      : openPrivate();
  }

  openForwardRelay(nodeId, signal) {
    return connectCliNodeRelay({ serverUrl: this.#serverUrl, key: this.#key, nodeId }, signal);
  }

  openWorkbenchWebSocket(WebSocketClass) {
    const url = new URL('/api/marctl/live', `${this.#serverUrl}/`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      return new WebSocketClass(url.toString(), {
        headers: { Authorization: `Bearer ${this.#key}` }
      });
    } catch {
      throw new MarctlError(this.#translate('errors.workbenchConnectionStart'));
    }
  }

  async #requestJson(pathname, options = {}) {
    return this.#request(pathname, { ...options, json: true });
  }

  async #request(
    pathname,
    {
      method = 'GET',
      body,
      json = false,
      preserveError = false,
      timeoutMs = this.#requestTimeoutMs,
      signal
    } = {}
  ) {
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.#key}`
    };
    const controller = new AbortController();
    const request = {
      method,
      headers,
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      request.body = JSON.stringify(body);
    }

    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.#fetch(new URL(pathname, `${this.#serverUrl}/`), request);
      if (!response?.ok) {
        if (preserveError) {
          const payload = await readErrorResponse(response?.body).catch(() => undefined);
          const failure = payload?.error;
          if (
            isRecord(failure) &&
            typeof failure.code === 'string' &&
            /^[A-Za-z][A-Za-z0-9_]{0,127}$/u.test(failure.code) &&
            typeof failure.message === 'string'
          ) {
            throw new MarctlError(failure.message.slice(0, 2000), {
              code: failure.code,
              statusCode: response.status,
              requestId:
                typeof failure.requestId === 'string' ? failure.requestId.slice(0, 160) : undefined,
              upstreamRequestId:
                typeof failure.upstreamRequestId === 'string'
                  ? failure.upstreamRequestId.slice(0, 160)
                  : undefined,
              details:
                typeof failure.details === 'string' ? failure.details.slice(0, 4000) : undefined
            });
          }
        }
        throw new MarctlError(this.#translate('errors.serverRejected'), {
          code: 'MARCTL_SERVER_REJECTED',
          statusCode: response?.status
        });
      }
      if (!json) return response;
      try {
        return await response.json();
      } catch {
        throw new MarctlError(
          this.#translate(
            controller.signal.aborted ? 'errors.serverTimeout' : 'errors.serverInvalidJson'
          ),
          { code: controller.signal.aborted ? 'MARCTL_REQUEST_TIMEOUT' : 'MARCTL_RESPONSE_INVALID' }
        );
      }
    } catch (error) {
      if (signal?.aborted)
        throw new MarctlError(this.#translate('errors.sessionWaitCancelled'), {
          code: 'MARCTL_WAIT_CANCELLED'
        });
      if (error instanceof MarctlError) throw error;
      throw new MarctlError(
        this.#translate(
          controller.signal.aborted ? 'errors.serverTimeout' : 'errors.serverUnreachable'
        ),
        { code: controller.signal.aborted ? 'MARCTL_REQUEST_TIMEOUT' : 'MARCTL_SERVER_UNREACHABLE' }
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

async function readErrorResponse(body) {
  if (!body) return undefined;
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ERROR_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, size)));
}

function validateNodeId(nodeId, translate) {
  if (!isNonEmptyString(nodeId) || nodeId.length > 128)
    throw new MarctlError(translate('errors.nodeIdInvalid'));
}

function validateTerminalId(terminalId, translate) {
  if (!isNonEmptyString(terminalId) || terminalId.length > 128)
    throw new MarctlError(translate('errors.terminalIdInvalid'));
}

function validateDimensions(rows, cols, translate) {
  if (
    !Number.isSafeInteger(rows) ||
    !Number.isSafeInteger(cols) ||
    rows < 1 ||
    cols < 1 ||
    rows > 1000 ||
    cols > 1000
  )
    throw new MarctlError(translate('errors.terminalSizeInvalid'));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}
