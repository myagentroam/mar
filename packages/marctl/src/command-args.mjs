import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { parseTcpForward } from './tcp-forward.mjs';
import { parseDirectoryArgs, workHelp } from './work-args.mjs';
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
  return matchNode(await client.listNodes(), reference, translate).id;
}

export function matchNode(nodes, reference, translate) {
  const byId = nodes.find((node) => node.id === reference);
  if (byId) return byId;
  const matches = nodes.filter((node) => node.displayName === reference);
  if (matches.length > 1) throw new MarctlError(translate('errors.nodeNameAmbiguous'));
  if (matches.length === 0) throw new MarctlError(translate('errors.nodeNotFound'));
  return matches[0];
}

export function parseArgs(argv, translate = createTranslator(), { currentWorkspace = true } = {}) {
  try {
    return parseCommand(argv, translate, currentWorkspace);
  } catch (error) {
    if (
      error instanceof MarctlError &&
      (argv[0] === 'agents' || error.code === 'MARCTL_SESSION_INPUT_INVALID')
    )
      error.json ??= requestedJson(argv);
    throw error;
  }
}

// Recover the output flag only when parsing failed before producing options.
function requestedJson(argv) {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (token === '--json') return true;
    if (token === '-m' || token === '--message' || ['--query', '--cursor'].includes(token)) i++;
  }
  return false;
}

function parseCommand(argv, translate, currentWorkspace) {
  const guide = workHelp(argv, currentWorkspace);
  if (
    guide &&
    (!currentWorkspace ||
      argv.length > 2 ||
      !['agents', 'nodes', 'ssh', 'scp', 'computer', 'help', '--help', '-h'].includes(argv[0]))
  )
    return { help: guide };
  if (
    argv[0] !== 'nodes' ||
    !currentWorkspace ||
    argv.includes('--query') ||
    argv.includes('--json')
  ) {
    const directory = parseDirectoryArgs(argv);
    if (directory) return directory;
  }
  if (argv[0] === 'agents') {
    const args = parseSessionArgs(argv.slice(1), translate);
    if (!currentWorkspace && args.help) return { help: workHelp(['agents', '--help']) };
    if (!currentWorkspace && !args.target && !(args.action === 'list' && args.all))
      throw new MarctlError(
        args.action === 'current'
          ? 'Current requires a Workspace context.'
          : 'Supply --node ID and --workspace ID. Find IDs with marctl workspaces --query NAME.',
        { code: 'MARCTL_SESSION_INPUT_INVALID' }
      );
    return args;
  }
  let command;
  let nodeId;
  const remoteArgs = [];
  let separator = false;
  let help = false;
  let version = false;
  let preserve = false;
  let recursive = false;
  let noStdin = false;
  let noPty = false;
  let connectionTimeoutMs;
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
    if (!separator && argument === '--' && !(command === 'ssh' && remoteArgs.length)) {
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
      if (argument.startsWith('-o')) {
        const value = argument.slice(2) || argv[++index];
        if (/^BatchMode=yes$/iu.test(value)) continue;
        const timeout = /^ConnectTimeout=(\d+)$/iu.exec(value);
        if (!timeout || Number(timeout[1]) < 1 || Number(timeout[1]) > 2147483)
          throw unsupportedSshOption(argument, translate);
        connectionTimeoutMs = Number(timeout[1]) * 1000;
        continue;
      }
      // Like SSH, options without a value can be grouped before an option that takes one.
      const options = argument.length > 1 && /^-([fNTn]*)(?:([LR])(.*))?$/u.exec(argument);
      if (options) {
        const [, flags, direction, inline] = options;
        noStdin ||= flags.includes('n');
        noPty ||= flags.includes('T');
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
        if (!/^-[pqr]+$/u.test(argument))
          throw new MarctlError(translate('errors.scpOptionsUnsupported'));
        if (argument.includes('r')) recursive = true;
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
    if (
      !forwardOnly ||
      !forward ||
      !nodeId ||
      remoteArgs.length !== 0 ||
      noReuse ||
      connectionTimeoutMs !== undefined
    )
      throw new MarctlError(translate('errors.tcpForwardArguments'));
    return { command, nodeId, forward, ...(background ? { background } : {}) };
  }
  if (command === 'nodes' && nodeId === undefined && remoteArgs.length === 0) return { command };
  const relayOptions = noReuse ? { noReuse: true } : {};
  if (command === 'computer' && nodeId && remoteArgs.length === 1 && remoteArgs[0])
    return { command, nodeId, directory: remoteArgs[0], ...relayOptions };
  if (command === 'scp' && nodeId !== undefined && remoteArgs.length >= 1)
    return {
      command,
      source: nodeId,
      destination: remoteArgs.at(-1),
      ...(remoteArgs.length > 1 ? { additionalSources: remoteArgs.slice(0, -1) } : {}),
      ...(recursive ? { recursive } : {}),
      preserve,
      ...relayOptions
    };
  if ((noPty || noStdin) && !remoteArgs.length)
    throw new MarctlError(translate('errors.sshCommandRequired'));
  if (command === 'ssh' && nodeId !== undefined && nodeId !== '')
    return {
      command,
      nodeId,
      ...relayOptions,
      ...(noStdin ? { noStdin } : {}),
      ...(connectionTimeoutMs ? { connectionTimeoutMs } : {}),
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
