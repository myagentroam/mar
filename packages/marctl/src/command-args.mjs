import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { parseTcpForward } from './tcp-forward.mjs';
import { parseSessionArgs } from './session-args.mjs';
export async function withCommandSignals(run) {
  const controller = new AbortController();
  const onSigint = () => controller.abort('SIGINT');
  const onSigterm = () => controller.abort('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  try {
    return await run(controller.signal);
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

export async function resolveNodeId(client, reference, translate = createTranslator()) {
  const nodes = await client.listNodes();
  const byId = nodes.find((node) => node.id === reference);
  if (byId) return byId.id;
  const matches = nodes.filter((node) => node.displayName === reference);
  if (matches.length > 1) throw new MarctlError(translate('errors.nodeNameAmbiguous'));
  if (matches.length === 0) throw new MarctlError(translate('errors.nodeNotFound'));
  return matches[0].id;
}

export function parseArgs(argv, translate = createTranslator()) {
  if (argv[0] === 'agents') return parseSessionArgs(argv.slice(1), translate);
  let command;
  let nodeId;
  const remoteArgs = [];
  let separator = false;
  let help = false;
  let version = false;
  let preserve = false;
  let noReuse = false;
  let forward;
  let forwardOnly = false;
  let background = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (
      !separator &&
      nodeId === undefined &&
      (argument === '--help' || argument === '-h' || (command === undefined && argument === 'help'))
    ) {
      help = true;
      continue;
    }
    if (!separator && nodeId === undefined && (argument === '--version' || argument === '-V')) {
      version = true;
      continue;
    }
    if (!separator && argument === '--') {
      separator = true;
      continue;
    }
    if (command === undefined) {
      if (
        argument !== 'nodes' &&
        argument !== 'ssh' &&
        argument !== 'computer' &&
        argument !== 'scp' &&
        argument !== 'agents' &&
        argument !== 'version'
      )
        throw unsupportedSshOption(argument, translate);
      command = argument;
      continue;
    }
    if (command === 'nodes' || command === 'version')
      throw new MarctlError(translate('errors.invalidArguments'));
    if (!separator && nodeId === undefined && argument === '--no-reuse') {
      noReuse = true;
      continue;
    }
    if (command === 'ssh' && !separator && nodeId === undefined) {
      // Like SSH, options without a value can be grouped before an option that takes one.
      const options = argument.length > 1 && /^-([fN]*)(?:([LR])(.*))?$/u.exec(argument);
      if (options) {
        const [, flags, direction, inline] = options;
        background ||= flags.includes('f');
        forwardOnly ||= flags.includes('N');
        if (direction !== undefined) {
          if (forward !== undefined) throw new MarctlError(translate('errors.tcpForwardArguments'));
          forward = parseTcpForward(`-${direction}`, inline || argv[++index]);
          if (forward === undefined) throw new MarctlError(translate('errors.tcpForwardArguments'));
        }
        continue;
      }
    }
    if (command === 'scp') {
      if (!separator && argument.startsWith('-') && argument !== '-') {
        if (!/^-[pq]+$/u.test(argument))
          throw new MarctlError(translate('errors.scpOptionsUnsupported'));
        if (argument.includes('p')) preserve = true;
        continue;
      }
      if (nodeId === undefined) nodeId = argument;
      else remoteArgs.push(argument);
      continue;
    }
    if (nodeId === undefined) {
      if (!separator && argument.startsWith('-'))
        throw command === 'ssh'
          ? unsupportedSshOption(argument, translate)
          : new MarctlError(translate('errors.invalidArguments'));
      nodeId = argument;
      continue;
    }
    remoteArgs.push(argument);
  }

  if (help) return { help: true, ...(command === undefined ? {} : { command }) };
  if (version || command === 'version') return { version: true };
  if (forwardOnly || forward !== undefined || background) {
    if (!forwardOnly || !forward || !nodeId || remoteArgs.length !== 0 || noReuse)
      throw new MarctlError(translate('errors.tcpForwardArguments'));
    return { command, nodeId, forward, ...(background ? { background } : {}) };
  }
  if (command === 'nodes' && nodeId === undefined && remoteArgs.length === 0) return { command };
  const relayOptions = noReuse ? { noReuse: true } : {};
  if (command === 'computer' && nodeId && remoteArgs.length === 1 && remoteArgs[0])
    return { command, nodeId, directory: remoteArgs[0], ...relayOptions };
  if (command === 'scp' && nodeId !== undefined && remoteArgs.length === 1)
    return {
      command,
      source: nodeId,
      destination: remoteArgs[0],
      preserve,
      ...relayOptions
    };
  if (command === 'ssh' && nodeId !== undefined && nodeId !== '')
    return {
      command,
      nodeId,
      ...relayOptions,
      ...(remoteArgs.length === 0
        ? {}
        : { remoteCommand: remoteArgs.length === 1 ? remoteArgs[0] : remoteArgs.join(' ') })
    };
  throw new MarctlError(translate('errors.invalidArguments'));
}

function unsupportedSshOption(argument, translate) {
  if (typeof argument === 'string' && argument.startsWith('-'))
    return new MarctlError(translate('errors.sshOptionsUnsupported'));
  return new MarctlError(translate('errors.invalidArguments'));
}
