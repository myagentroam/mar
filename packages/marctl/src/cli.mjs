import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { MarctlClient } from './client.mjs';
import { loadConfig } from './config.mjs';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { runTerminalSession } from './terminal.mjs';
import { startBackgroundTcpForward } from './tcp-forward-background.mjs';
import { runTcpForward, tcpForwardAddress } from './tcp-forward.mjs';
import { runScp } from './scp.mjs';
import { runComputer } from './computer.mjs';
import { parseArgs, resolveNodeId, matchNode, withCommandSignals } from './command-args.mjs';
export { parseArgs, resolveNodeId };
import { workHelp } from './work-args.mjs';
import { runSessionCommand, sessionExitCode, sessionResultExitCode } from './sessions.mjs';

export async function main(
  argv = process.argv.slice(2),
  {
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    stdin = process.stdin,
    program = 'marctl',
    client,
    WebSocketClass
  } = {}
) {
  const translate = createTranslator(env);
  let args;
  try {
    args = parseArgs(argv, translate);
    if (typeof args.help === 'string') {
      writeLine(stdout, args.help);
      return 0;
    }
    if (args.help) {
      writeLine(
        stdout,
        args.command === undefined
          ? translate('help')
          : translate(`commandHelp.${args.command}`, {
              program: program === 'marctl' ? `marctl ${args.command}` : program
            })
      );
      if (!args.command || args.command === 'agents')
        writeLine(stdout, workHelp(args.command ? ['agents', '--help'] : ['--help']));
      return 0;
    }
    if (args.version) {
      const { version } = JSON.parse(
        await readFile(new URL('../package.json', import.meta.url), 'utf8')
      );
      writeLine(stdout, `marctl ${version}`);
      return 0;
    }

    const config = await loadConfig({ env, translate });
    const marctlClient =
      client ??
      new MarctlClient({
        ...config,
        requestTimeoutMs: args.connectionTimeoutMs,
        translate,
        reuseTerminalConnections: WebSocketClass === undefined && !args.noReuse
      });
    if (args.action === 'workspaces') {
      const { json, ...command } = args;
      writeLine(
        stdout,
        JSON.stringify(await marctlClient.sessionCommand(command), null, json ? undefined : 2)
      );
      return 0;
    }
    if (args.command === 'nodes') {
      const nodes = await marctlClient.listNodes();
      writeLine(stdout, translate('nodesHeader'));
      for (const node of nodes) {
        writeLine(
          stdout,
          [
            node.id,
            node.displayName ?? '',
            node.connected ? translate('connected') : translate('disconnected'),
            node.platform ?? ''
          ].join('\t')
        );
      }
      return 0;
    }
    if (args.command === 'agents' || (!args.command && args.action)) {
      const execute = (signal) =>
        runSessionCommand({
          args,
          client: marctlClient,
          env,
          stdin,
          WebSocketClass,
          translate,
          signal
        });
      const result = ['wait', 'search'].includes(args.action)
        ? await withCommandSignals(execute)
        : await execute();
      writeLine(stdout, JSON.stringify(result, null, args.json ? undefined : 2));
      return sessionResultExitCode(args.action, result);
    }
    if (args.command === 'scp') {
      // Resolve the entire batch from one consistent view, including offline names.
      let nodes;
      return await withCommandSignals((signal) =>
        runScp({
          source: args.source,
          localNodeId: env.MAR_CTL_NODE_ID,
          additionalSources: args.additionalSources,
          recursive: args.recursive,
          destination: args.destination,
          preserve: args.preserve,
          client: marctlClient,
          resolveNode: async (reference) =>
            matchNode(await (nodes ??= marctlClient.listNodes()), reference, translate),
          translate,
          signal
        })
      );
    }

    const nodeId = await resolveNodeId(marctlClient, args.nodeId, translate);
    if (args.command === 'computer')
      return await withCommandSignals((signal) =>
        runComputer({
          client: marctlClient,
          nodeId,
          directory: args.directory,
          stdin,
          stdout,
          signal,
          translate
        })
      );
    if (args.forward) {
      const address = tcpForwardAddress(args.forward);
      return await withCommandSignals(async (signal) => {
        if (args.background) {
          try {
            const pid = await startBackgroundTcpForward({
              nodeId,
              forward: args.forward,
              env,
              translate,
              signal
            });
            writeLine(stdout, translate('tcpForwardBackgroundReady', { address, pid }));
            return 0;
          } catch (error) {
            if (signal.aborted) return signal.reason === 'SIGTERM' ? 143 : 130;
            throw error;
          }
        }
        return runTcpForward({
          client: marctlClient,
          nodeId,
          forward: args.forward,
          onReady: () => writeLine(stdout, translate('tcpForwardReady', { address })),
          translate,
          signal
        });
      });
    }
    return await withCommandSignals((signal) =>
      runTerminalSession({
        client: marctlClient,
        nodeId,
        command: args.remoteCommand,
        connectionTimeoutMs: args.connectionTimeoutMs,
        stdin: args.noStdin ? Readable.from([]) : stdin,
        stdout,
        stderr,
        translate,
        signal
      })
    );
  } catch (error) {
    if (argv[0] === 'agents' || args?.action || error.code === 'MARCTL_SESSION_INPUT_INVALID') {
      const failure = {
        code: error.code ?? 'MARCTL_COMMAND_FAILED',
        message: error instanceof MarctlError ? error.message : translate('errors.commandFailed'),
        ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
        ...(error.upstreamRequestId === undefined
          ? {}
          : { upstreamRequestId: error.upstreamRequestId }),
        ...(error.details === undefined ? {} : { details: error.details }),
        ...(error.sessionId === undefined ? {} : { sessionId: error.sessionId }),
        ...(error.runId === undefined ? {} : { runId: error.runId }),
        ...(error.stage === undefined ? {} : { stage: error.stage }),
        ...(error.upstreamCode === undefined ? {} : { upstreamCode: error.upstreamCode }),
        ...(error.progress === undefined ? {} : { progress: error.progress }),
        ...(error.recovery ? { recovery: error.recovery } : {}),
        ...(error.clientMessageId === undefined ? {} : { clientMessageId: error.clientMessageId })
      };
      if (args?.json ?? error.json) writeLine(stdout, JSON.stringify({ error: failure }));
      else {
        writeLine(stderr, program + ': ' + failure.message + ' [' + failure.code + ']');
        if (failure.clientMessageId !== undefined)
          writeLine(
            stderr,
            JSON.stringify({ clientMessageId: failure.clientMessageId, recovery: failure.recovery })
          );
        if (failure.details !== undefined) writeLine(stderr, failure.details);
        if (failure.progress !== undefined)
          writeLine(stderr, JSON.stringify({ progress: failure.progress }, null, 2));
      }
      return sessionExitCode(error);
    }
    if (args?.command === 'computer' && error instanceof MarctlError && error.code !== undefined) {
      writeLine(stderr, `${program}: ${error.message} [${error.code}]`);
      return error.code === 'OUTCOME_UNKNOWN' ? 6 : 1;
    }
    if (args?.forward && error instanceof MarctlError && error.code !== undefined) {
      writeLine(stderr, `${program}: ${error.message} [${error.code}]`);
      return 1;
    }
    // Render HTTP rejection diagnostics even when no terminal was created. Transport
    // failures already supply their own terminal diagnostics.
    if (args?.command === 'ssh' && error instanceof MarctlError && error.statusCode !== undefined) {
      const diagnostics = [
        error.code,
        error.requestId && `requestId=${error.requestId}`,
        error.upstreamRequestId && `upstreamRequestId=${error.upstreamRequestId}`
      ]
        .filter(Boolean)
        .join(', ');
      writeLine(stderr, `${program}: ${error.message}${diagnostics ? ` [${diagnostics}]` : ''}`);
      return 255;
    }
    writeLine(
      stderr,
      `${program}: ${error instanceof MarctlError ? error.message : translate('errors.commandFailed')}`
    );
    return argv[0] === 'ssh' && !args?.forward ? 255 : 1;
  }
}

export function executableArgs(executable, args) {
  const name = String(executable ?? '')
    .split(/[\\/]/u)
    .at(-1)
    .replace(/\.(?:cmd|exe|ps1)$/iu, '');
  const command = { marnodes: 'nodes', marssh: 'ssh', marscp: 'scp' }[name];
  return command === undefined ? args : [command, ...args];
}

function writeLine(stream, value) {
  stream.write(`${value}\n`);
}
