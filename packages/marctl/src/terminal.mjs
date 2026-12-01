import { MarctlError } from './errors.mjs';
import { DirectRejectedError } from './direct-errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { attachTerminalSocket } from './terminal-endpoint.mjs';
import { getDimensions, runAttachedTerminal } from './terminal-interaction.mjs';

const DEFAULT_CONNECTION_TIMEOUT_MS = 15000;

export async function runTerminalSession({
  client,
  nodeId,
  command,
  copy,
  attached,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  signal,
  translate = createTranslator(),
  connectionTimeoutMs = DEFAULT_CONNECTION_TIMEOUT_MS,
  attach = openTerminalAttachment
}) {
  const dimensions = getDimensions(stdout);
  let terminalId;
  let transport;
  let result;
  let primaryError;

  try {
    if (signal?.aborted) return signal.reason === 'SIGTERM' ? 143 : 130;
    terminalId = await client.createTerminal({
      nodeId,
      ...dimensions,
      ...(command === undefined ? {} : { command }),
      ...(copy === undefined ? {} : { copy })
    });
    if (signal?.aborted) return signal.reason === 'SIGTERM' ? 143 : 130;
    transport = await attach({
      client,
      nodeId,
      terminalId,
      translate,
      connectionTimeoutMs,
      signal
    });
    if (signal?.aborted) return signal.reason === 'SIGTERM' ? 143 : 130;
    result =
      attached === undefined
        ? await runAttachedTerminal({
            transport,
            terminalId,
            commandMode: command !== undefined,
            stdin,
            stdout,
            stderr,
            signal,
            translate
          })
        : await attached({ transport, terminalId, translate });
  } catch (error) {
    if (signal?.aborted) result = signal.reason === 'SIGTERM' ? 143 : 130;
    else primaryError = toMarctlError(error, translate);
  } finally {
    transport?.close?.();
    if (terminalId !== undefined) {
      try {
        await client.deleteTerminal({ nodeId, terminalId });
      } catch (error) {
        // A worker can exit before DELETE reaches the Node. Only a confirmed terminal
        // end satisfies cleanup; do not hide authorization or other close failures.
        if (
          primaryError === undefined &&
          result === undefined &&
          !(error instanceof MarctlError && error.code === 'TERMINAL_CLOSED')
        )
          primaryError = toTerminalCloseError(error, translate);
      }
    }
  }

  if (primaryError !== undefined) throw primaryError;
  return result;
}

/** Opens a task substream without rebuilding an already admitted Node connection. */
export async function openTerminalAttachment({
  client,
  nodeId,
  terminalId,
  translate,
  signal,
  ticket,
  computer = false,
  connectionTimeoutMs = DEFAULT_CONNECTION_TIMEOUT_MS
}) {
  if (signal?.aborted) throw signal.reason;
  const socket = client.openTerminalEndpoint({ nodeId, terminalId, ticket, computer });
  return attachTerminalSocket({
    socket,
    terminalId,
    translate,
    connectionTimeoutMs,
    signal
  });
}

function toMarctlError(error, translate) {
  if (error instanceof DirectRejectedError)
    return new MarctlError(`${translate('errors.terminalSessionFailed')} [${error.code}]`, {
      code: error.code
    });
  return error instanceof MarctlError
    ? error
    : new MarctlError(translate('errors.terminalSessionFailed'));
}

function toTerminalCloseError(error, translate) {
  const summary = translate('errors.terminalCloseFailed');
  if (!(error instanceof MarctlError)) return new MarctlError(summary);
  const diagnostics = [
    error.code,
    error.requestId && `requestId=${error.requestId}`,
    error.upstreamRequestId && `upstreamRequestId=${error.upstreamRequestId}`
  ]
    .filter(Boolean)
    .join(', ');
  return new MarctlError(`${summary} ${error.message}${diagnostics ? ` [${diagnostics}]` : ''}`, {
    ...error,
    cause: error
  });
}
