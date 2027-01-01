#!/usr/bin/env node
import manifest from '../package.json' with { type: 'json' };
import { remote } from './sandbox-remote.mjs';
import { parseArgs } from './command-args.mjs';
import {
  recoveryArgs,
  runRelaySession,
  isSessionWrite,
  sessionExitCode,
  sessionResultExitCode
} from './sessions.mjs';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
// Every call uses the Agent Run's endpoint; no shell command is interpreted by the relay.
let submittedId;
let submittedAction;
let recovery;
let jsonOutput;
async function main() {
  const { request } = await import('node:http');
  const socketPath = process.env.MARCTL_SOCKET || '/mar-ctl/relay.sock';
  const argv = process.argv.slice(2);
  const call = (data) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify(data);
      const req = request(
        {
          socketPath,
          method: 'POST',
          agent: false,
          headers: { 'Content-Length': Buffer.byteLength(body) }
        },
        (res) => {
          let result = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (result += chunk));
          res.on('error', reject);
          res.on('aborted', () => reject(new Error('aborted')));
          res.on('end', () =>
            res.statusCode === 200 ? resolve(result) : reject({ response: result })
          );
        }
      );
      req.on('error', (error) => {
        if (['ENOENT', 'ECONNREFUSED'].includes(error.code))
          return reject(
            new MarctlError(
              'No active collaboration relay. Nothing was sent. Check Agent Collaboration and start a new run.',
              { code: 'MARCTL_CONTEXT_REQUIRED' }
            )
          );
        reject(error);
      });
      req.end(body);
    });
  const args = parseArgs(argv, createTranslator(), { currentWorkspace: false });
  jsonOutput = args.json === true;
  if (typeof args.help === 'string') {
    process.stdout.write(args.help + '\n');
    return;
  }
  if (args.help) {
    process.stdout.write(
      createTranslator()('commandHelp.' + args.command, { program: 'marctl ' + args.command }) +
        '\n'
    );
    return;
  }
  if (args.version) {
    process.stdout.write('marctl ' + manifest.version + '\n');
    return;
  }
  if (args.command === 'computer' || args.command === 'ssh' || args.command === 'scp') {
    process.exitCode = await remote(args, call, socketPath);
    return;
  }
  submittedAction = args.action;
  const result = await runRelaySession({
    args,
    stdin: process.stdin,
    translate: createTranslator(),
    call: async (command) => {
      submittedId = command.clientMessageId ?? command.command?.command?.input?.clientMessageId;
      recovery = recoveryArgs(args, submittedId);
      return JSON.parse(await call(command));
    }
  });
  process.exitCode = sessionResultExitCode(args.action, result);
  process.stdout.write(JSON.stringify(result, null, args.json ? undefined : 2) + '\n');
}
function commandFailure(error) {
  if (error instanceof MarctlError)
    return {
      error: error.code ?? 'MARCTL_SESSION_INPUT_INVALID',
      message: error.message,
      details: error.details
    };
  if (error.response) {
    try {
      const failure = JSON.parse(error.response);
      if (
        typeof failure?.error === 'string' &&
        failure.error &&
        typeof failure.message === 'string'
      )
        return failure;
    } catch {
      // A malformed rejection is not evidence that a submitted write was refused.
    }
  }
  return {
    error: 'MARCTL_UNAVAILABLE',
    message: 'Result not confirmed. Check the original target; do not resend.'
  };
}
main().catch((error) => {
  process.exitCode = 1;
  const failure = commandFailure(error);
  if (process.argv[2] === 'computer' && failure.error === 'OUTCOME_UNKNOWN') process.exitCode = 6;
  if (!['ssh', 'scp', 'computer'].includes(process.argv[2])) {
    if (submittedId) failure.clientMessageId = submittedId;
    if (
      (failure.error === 'MARCTL_UNAVAILABLE' && isSessionWrite(submittedAction)) ||
      (failure.error === 'MESSAGE_INPUT_NOT_CONFIRMED' && submittedId)
    )
      failure.error = 'MARCTL_OUTCOME_UNKNOWN';
    process.exitCode = sessionExitCode({ code: failure.error });
    if (process.exitCode === 6 && recovery) failure.recovery = recovery;
  }
  if (jsonOutput ?? error.json) {
    const { error: code, ...details } = failure;
    process.stdout.write(JSON.stringify({ error: { code, ...details } }) + '\n');
  } else process.stderr.write(JSON.stringify(failure) + '\n');
});
