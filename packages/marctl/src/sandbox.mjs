#!/usr/bin/env node
import { remote } from './sandbox-remote.mjs';
import { parseArgs } from './command-args.mjs';
import { prepareWorkCommand } from './work-args.mjs';
import { isSessionWrite, sessionExitCode } from './sessions.mjs';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
// Every call uses the Agent Run's endpoint; no shell command is interpreted by the relay.
let submittedId;
let submittedAction;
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
  if (args.command === 'ssh' || args.command === 'scp') {
    process.exitCode = await remote(args, call, socketPath);
    return;
  }
  const command = await prepareWorkCommand(args, process.stdin);
  submittedAction = command.action;
  if (['start', 'send'].includes(command.action)) submittedId = command.clientMessageId;
  process.stdout.write(await call(command));
}
main().catch((error) => {
  process.exitCode = 1;
  const failure = error.response
    ? JSON.parse(error.response)
    : error instanceof MarctlError
      ? { error: error.code ?? 'MARCTL_SESSION_INPUT_INVALID', message: error.message }
      : {
          error: 'MARCTL_UNAVAILABLE',
          message: 'Result not confirmed. Check the target before retrying.'
        };
  if (process.argv[2] === 'agents') {
    if (submittedId) failure.clientMessageId = submittedId;
    if (
      (failure.error === 'MARCTL_UNAVAILABLE' && isSessionWrite(submittedAction)) ||
      (failure.error === 'MESSAGE_INPUT_NOT_CONFIRMED' && submittedId)
    )
      failure.error = 'MARCTL_OUTCOME_UNKNOWN';
    process.exitCode = sessionExitCode({ code: failure.error });
  }
  if (process.argv[2] === 'agents' && (jsonOutput ?? error.json)) {
    const { error: code, ...details } = failure;
    process.stdout.write(JSON.stringify({ error: { code, ...details } }) + '\n');
  } else process.stderr.write(JSON.stringify(failure) + '\n');
});
