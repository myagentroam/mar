// Runs behind Bubblewrap, with no Host descriptors other than private stdio.
// Command groups share the namespace. Only this side ever sees or signals their PIDs.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const children = new Map();
function signalGroup(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
const send = (id, event, value, signal) =>
  process.stdout.write(JSON.stringify([id, event, value, signal]) + '\n');
const input = createInterface({ input: process.stdin });
input.on('close', () => process.exit(0));
input.on('line', (line) => {
  const [id, action, data] = JSON.parse(line);
  if (action === 'start') {
    const [file, ...args] = data.command;
    let child;
    try {
      child = spawn(file, args, {
        cwd: data.cwd,
        env: { ...process.env, ...data.env },
        detached: true,
        stdio: 'pipe'
      });
    } catch {
      send(id, 'failed');
      send(id, 'close', 1);
      return;
    }
    const group = { child, terminating: false };
    children.set(id, group);
    child.stdin.on('error', () => {});
    child.once('error', () => send(id, 'failed'));
    child.once('spawn', () => send(id, 'spawn'));
    for (const name of ['stdout', 'stderr']) {
      const stream = child[name];
      // One outstanding chunk per stream; a slow reader must not stall other commands.
      stream.on('data', (bytes) => {
        stream.pause();
        send(id, name, bytes.toString('base64'));
      });
      stream.on('end', () => send(id, 'end', name));
    }
    child.once('exit', (code, signal) => {
      // The shell can exit on TERM while its descendants ignore it and keep the pipes open.
      if (group.terminating) signalGroup(child, 'SIGKILL');
      send(id, 'exit', code, signal);
    });
    child.once('close', (code, signal) => {
      children.delete(id);
      send(id, 'close', code, signal);
    });
    return;
  }
  const group = children.get(id);
  if (!group) return;
  const { child } = group;
  if (action === 'stdout' || action === 'stderr') child[action].resume();
  if (action === 'write')
    child.stdin.write(Buffer.from(data, 'base64'), (error) => send(id, 'written', !error));
  if (action === 'end') child.stdin.end();
  if (action === 'kill') {
    if (data === 'SIGTERM') group.terminating = true;
    signalGroup(child, data);
  }
});
send(0, 'ready');
