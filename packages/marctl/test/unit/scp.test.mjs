import { decodeTerminalMessage, encodeTerminalMessage } from '@myagentroam/protocol/byte-frame';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { readFileSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { main, resolveNodeId } from '../../src/cli.mjs';
import { MarctlClient } from '../../src/client.mjs';
import { copyTree } from '../../src/scp-copy.mjs';
import { runScp } from '../../src/scp.mjs';
import { parseScpEndpoint, scpSourceSelection } from '../../src/scp-endpoint.mjs';
import { createTranslator } from '../../src/i18n/index.mjs';

const translate = createTranslator();
const workerPath = fileURLToPath(new URL('../../src/scp-worker.cjs', import.meta.url));

function fakeNodeClient({
  cwd,
  corrupt = false,
  closeAfterExit = false,
  onCreate,
  onInput,
  onOutput,
  nodes = [
    { id: 'node-linux', displayName: 'linux', connected: true },
    { id: 'node-windows', displayName: 'windows', connected: true }
  ]
} = {}) {
  const terminals = new Map();
  const createdNodes = [];
  let counter = 0;
  let deleted = 0;
  let started = 0;
  class Socket extends EventEmitter {
    constructor(terminal) {
      super();
      this.terminal = terminal;
      this.readyState = 0;
      this.sequence = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit('open');
        this.emit(
          'message',
          encodeTerminalMessage({ type: 'attach', terminalId: terminal.id, afterSequence: 0 }),
          true
        );
        this.start();
      });
    }

    start() {
      started += 1;
      const child = spawn(process.execPath, [workerPath, JSON.stringify(this.terminal.copy)], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      this.terminal.child = child;
      child.stdin.on('error', () => {});
      child.stderr.resume();
      child.stdout.on('data', (bytes) => {
        for (let offset = 0; offset < bytes.length; offset += 32 * 1024) {
          const data = bytes.subarray(offset, offset + 32 * 1024);
          const deliver = () =>
            this.emit(
              'message',
              corrupt
                ? Buffer.of(0)
                : encodeTerminalMessage({
                    type: 'output',
                    terminalId: this.terminal.id,
                    sequence: ++this.sequence,
                    data
                  }),
              true
            );
          if (onOutput) onOutput(bytes.subarray(offset, offset + 32 * 1024), deliver, this);
          else deliver();
        }
      });
      child.on('close', (exitCode) => {
        this.emit(
          'message',
          encodeTerminalMessage({ type: 'exit', terminalId: this.terminal.id, exitCode }),
          true
        );
        if (closeAfterExit) {
          this.readyState = 3;
          this.emit('close');
        }
      });
    }

    send(text, callback) {
      const frame = decodeTerminalMessage(text);
      if (frame.type === 'input') {
        assert.ok(Buffer.from(frame.data).length <= 32 * 1024);
        // A WebSocket write confirms transport acceptance, not a later worker stdin write.
        const write = () => {
          this.terminal.child.stdin.write(Buffer.from(frame.data));
          callback?.();
        };
        if (onInput) onInput(frame, write, this);
        else write();
      } else callback?.();
    }

    close() {
      this.readyState = 3;
    }
  }
  return {
    get createdNodes() {
      return createdNodes;
    },
    get started() {
      return started;
    },
    get deleted() {
      return deleted;
    },
    async listNodes() {
      return nodes;
    },
    async createTerminal(input) {
      const id = `terminal-${++counter}`;
      createdNodes.push(input.nodeId);
      assert.equal(input.command, undefined);
      terminals.set(id, { id, copy: input.copy });
      onCreate?.();
      return id;
    },
    openTerminalEndpoint({ terminalId }) {
      return new Socket(terminals.get(terminalId));
    },
    async deleteTerminal({ terminalId }) {
      deleted += 1;
      terminals.get(terminalId)?.child?.kill();
    }
  };
}

function copy(client, source, destination, options = {}) {
  return runScp({
    ...options,
    source,
    destination,
    client,
    WebSocketClass: class {},
    resolveNode: async (host) => ({ id: await resolveNodeId(client, host, translate) }),
    translate
  });
}

function withCloseResponse(client, status, error) {
  const http = new MarctlClient({
    serverUrl: 'https://server.test',
    key: 'test-key',
    fetchImpl: async (_url, { method }) => {
      assert.equal(method, 'DELETE');
      return Response.json({ error }, { status });
    }
  });
  const close = client.deleteTerminal;
  client.deleteTerminal = async (input) => {
    await close(input);
    await http.deleteTerminal(input);
  };
  return client;
}

test('parses absolute Node paths and local paths without interpreting commands', () => {
  assert.deepEqual(parseScpEndpoint('ubuntu://C:\\Users\\me\\file'), {
    host: 'ubuntu',
    path: 'C:\\Users\\me\\file'
  });
  assert.deepEqual(parseScpEndpoint('linux:///tmp/a'), { host: 'linux', path: '/tmp/a' });
  assert.deepEqual(parseScpEndpoint('linux:/tmp/a'), { host: 'linux', path: '/tmp/a' });
  assert.deepEqual(parseScpEndpoint('win:C:\\Users\\me\\file'), {
    host: 'win',
    path: 'C:\\Users\\me\\file'
  });
  assert.throws(() => parseScpEndpoint('linux://relative'), /Invalid Node file path/);
  assert.throws(() => parseScpEndpoint('linux:///tmp/\0bad'), /Invalid copy endpoint/);
});

test('resolves source basenames using POSIX and Windows path syntax', () => {
  assert.equal(scpSourceSelection('/var/tmp/artifact.bin').basename, 'artifact.bin');
  assert.equal(scpSourceSelection('C:\\Users\\vito\\artifact.bin').basename, 'artifact.bin');
  assert.equal(
    scpSourceSelection('\\\\server\\share\\folder\\artifact.bin').basename,
    'artifact.bin'
  );
  assert.equal(scpSourceSelection('/tmp/linux\\filename.bin').basename, 'linux\\filename.bin');
  assert.throws(() => scpSourceSelection('\\\\server\\share\\folder\\'), /Invalid source filename/);
  assert.equal(scpSourceSelection('C:/Users/vito/artifact.bin').basename, 'artifact.bin');
  assert.throws(() => scpSourceSelection('/var/tmp/'), /Invalid source filename/);
  assert.throws(() => scpSourceSelection('C:\\Users\\vito\\'), /Invalid source filename/);
});

test('copies binary files local-to-Node, Node-to-local and Node-to-Node with default overwrite', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-'));
  const client = fakeNodeClient();
  try {
    const payload = Buffer.alloc(140_000);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 256;
    const source = path.join(dir, 'source.bin');
    const first = path.join(dir, 'first.bin');
    const second = path.join(dir, 'second.bin');
    const third = path.join(dir, 'third.bin');
    await writeFile(source, payload);
    assert.equal(await copy(client, source, `linux://${first}`), 0);
    assert.equal(await copy(client, `linux://${first}`, second), 0);
    assert.equal(await copy(client, `linux://${first}`, `windows://${third}`), 0);
    for (const file of [first, second, third]) assert.deepEqual(await readFile(file), payload);
    assert.deepEqual(client.createdNodes, [
      'node-linux',
      'node-linux',
      'node-linux',
      'node-windows'
    ]);
    await writeFile(source, 'replacement');
    await chmod(first, 0o644);
    assert.equal(await copy(client, source, `linux://${first}`), 0);
    assert.equal((await readFile(first)).toString(), 'replacement');
    if (process.platform !== 'win32') assert.equal((await lstat(first)).mode & 0o777, 0o644);
    assert.equal(await copy(client, `linux://${first}`, second), 0);
    assert.equal((await readFile(second)).toString(), 'replacement');
    assert.equal(await copy(client, `linux://${first}`, `windows://${third}`), 0);
    assert.equal((await readFile(third)).toString(), 'replacement');
    assert.equal(client.deleted, 8);
    assert.deepEqual(
      (await readdir(dir)).filter((file) => file.includes('.marctl-')),
      []
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('copies to existing local and Node directories using the source filename', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-directories-'));
  const client = fakeNodeClient();
  try {
    const localSource = path.join(dir, 'release.bin');
    const remoteSource = path.join(dir, 'remote-source', 'report.txt');
    const localDirectory = path.join(dir, 'local-target');
    const remoteDirectory = path.join(dir, 'remote-target');
    const secondRemoteDirectory = path.join(dir, 'second-remote-target');
    await mkdir(path.dirname(remoteSource), { recursive: true });
    await mkdir(localDirectory);
    await mkdir(remoteDirectory);
    await mkdir(secondRemoteDirectory);
    await writeFile(localSource, 'local payload');
    await writeFile(remoteSource, 'remote payload');
    await writeFile(path.join(remoteDirectory, 'release.bin'), 'old payload');
    await chmod(path.join(remoteDirectory, 'release.bin'), 0o600);

    assert.equal(await copy(client, localSource, `linux://${remoteDirectory}`), 0);
    assert.equal(
      (await readFile(path.join(remoteDirectory, 'release.bin'))).toString(),
      'local payload'
    );
    if (process.platform !== 'win32')
      assert.equal((await lstat(path.join(remoteDirectory, 'release.bin'))).mode & 0o777, 0o600);

    assert.equal(await copy(client, `linux://${remoteSource}`, `${localDirectory}${path.sep}`), 0);
    assert.equal(
      (await readFile(path.join(localDirectory, 'report.txt'))).toString(),
      'remote payload'
    );

    assert.equal(
      await copy(client, `linux://${remoteSource}`, `windows://${secondRemoteDirectory}/`),
      0
    );
    assert.equal(
      (await readFile(path.join(secondRemoteDirectory, 'report.txt'))).toString(),
      'remote payload'
    );
    assert.equal(client.deleted, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('requires trailing-separator destinations to already be directories', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-directory-target-'));
  try {
    const source = path.join(dir, 'source.bin');
    const missingDirectory = path.join(dir, 'missing');
    await writeFile(source, 'payload');
    await assert.rejects(copy(fakeNodeClient(), source, `linux://${missingDirectory}/`));
    await assert.rejects(
      copy(fakeNodeClient(), `linux://${source}`, `${missingDirectory}${path.sep}`)
    );
    for (const suffix of ['/.', '/child/..', '/..', '/../new-target.bin']) {
      await assert.rejects(copy(fakeNodeClient(), source, `linux://${missingDirectory}${suffix}`));
      await assert.rejects(
        copy(fakeNodeClient(), `linux://${source}`, `${missingDirectory}${suffix}`)
      );
    }
    await assert.rejects(lstat(missingDirectory), { code: 'ENOENT' });
    assert.deepEqual(
      (await readdir(dir)).filter((file) => file.includes('.marctl-')),
      []
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'preserves OS resolution of symlink parents for directory and file destinations',
  {
    skip: process.platform === 'win32'
  },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-parent-resolution-'));
    try {
      const source = path.join(dir, 'input', 'payload.bin');
      const actualParent = path.join(dir, 'actual');
      const alias = path.join(dir, 'alias');
      await mkdir(path.dirname(source));
      await mkdir(path.join(actualParent, 'child'), { recursive: true });
      await writeFile(source, 'payload');
      await symlink(path.join(actualParent, 'child'), alias, 'dir');
      const client = fakeNodeClient();
      assert.equal(await copy(client, source, `linux://${alias}/..`), 0);
      assert.equal(await readFile(path.join(actualParent, 'payload.bin'), 'utf8'), 'payload');
      assert.equal(await copy(client, `linux://${source}`, `${alias}/../renamed.bin`), 0);
      assert.equal(await readFile(path.join(actualParent, 'renamed.bin'), 'utf8'), 'payload');
      await assert.rejects(lstat(path.join(dir, 'payload.bin')), { code: 'ENOENT' });
      await assert.rejects(lstat(path.join(dir, 'renamed.bin')), { code: 'ENOENT' });
      assert.deepEqual((await readdir(actualParent)).sort(), [
        'child',
        'payload.bin',
        'renamed.bin'
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test('rejects final directories and symlinks inside a destination directory', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-directory-leaf-'));
  try {
    const source = path.join(dir, 'source.bin');
    const destination = path.join(dir, 'destination');
    const outside = path.join(dir, 'outside.bin');
    const leaf = path.join(destination, 'source.bin');
    await writeFile(source, 'payload');
    await mkdir(destination);
    await mkdir(leaf);
    await assert.rejects(copy(fakeNodeClient(), source, `linux://${destination}`));
    assert.equal((await lstat(leaf)).isDirectory(), true);
    await rm(leaf, { recursive: true });
    await writeFile(outside, 'unchanged');
    await symlink(outside, leaf);
    await assert.rejects(copy(fakeNodeClient(), `linux://${source}`, destination));
    assert.equal((await lstat(leaf)).isSymbolicLink(), true);
    assert.equal(await readFile(outside, 'utf8'), 'unchanged');
    assert.deepEqual(await readdir(destination), ['source.bin']);
    const directoryAlias = path.join(dir, 'directory-alias');
    await symlink(destination, directoryAlias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const suffix of ['', path.sep, `${path.sep}.`, `${path.sep}.${path.sep}.`])
      await assert.rejects(copy(fakeNodeClient(), source, `linux://${directoryAlias}${suffix}`));
    assert.deepEqual(await readdir(destination), ['source.bin']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects source filenames that cannot be a Windows destination leaf', async () => {
  const worker = readFileSync(new URL('../../src/scp-worker.cjs', import.meta.url), 'utf8');
  const script = `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    require('node:fs/promises').lstat = async () => ({
      isDirectory: () => true, isSymbolicLink: () => false
    });
    eval(${JSON.stringify(worker)});
  `;
  for (const filename of [
    '../escape',
    'nested\\escape',
    'report:stream',
    'NUL.txt',
    'COM1',
    'trailing.',
    'trailing '
  ]) {
    const child = spawn(
      process.execPath,
      [
        '-e',
        script,
        workerPath,
        JSON.stringify({
          mode: 'write',
          path: path.resolve('target'),
          size: 0,
          sourceMode: 0,
          atimeMs: 0,
          mtimeMs: 0,
          preserve: false,
          sourceBasename: filename
        })
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const errors = [];
    child.stdout.resume();
    child.stderr.on('data', (bytes) => errors.push(bytes));
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 1, filename);
    assert.match(Buffer.concat(errors).toString(), /SCP_SOURCE_FILENAME_INVALID/u, filename);
  }
});

test('resolves unique names and IDs for both copy endpoints and rejects ambiguous names first', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-names-'));
  try {
    const source = path.join(dir, 'source');
    const copied = path.join(dir, 'copied');
    await writeFile(source, 'name resolution');
    const client = fakeNodeClient({
      nodes: [
        { id: 'node-1', displayName: 'ubuntu-develop', connected: true },
        { id: 'node-2', displayName: 'windows-develop', connected: true },
        { id: 'node-3', displayName: 'ubuntu-develop', connected: false }
      ]
    });
    await assert.rejects(
      copy(client, `ubuntu-develop://${source}`, `windows-develop://${copied}`),
      /Multiple accessible nodes share that name/
    );
    await assert.rejects(
      copy(client, `node-1://${source}`, `ubuntu-develop://${copied}`),
      /Multiple accessible nodes share that name/
    );
    assert.deepEqual(client.createdNodes, []);
    assert.equal(await copy(client, `node-1://${source}`, `windows-develop://${copied}`), 0);
    const second = path.join(dir, 'second');
    assert.equal(await copy(client, `windows-develop://${copied}`, `node-1://${second}`), 0);
    assert.deepEqual(client.createdNodes, ['node-1', 'node-2', 'node-2', 'node-1']);
    assert.equal((await readFile(copied)).toString(), 'name resolution');
    assert.equal((await readFile(second)).toString(), 'name resolution');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('preserves source mode and timestamps with standard -p semantics', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-preserve-'));
  try {
    const source = path.join(dir, 'source');
    const destination = path.join(dir, 'destination');
    await writeFile(source, 'preserve');
    await chmod(source, 0o640);
    const when = new Date('2024-01-02T03:04:05Z');
    await utimes(source, when, when);
    await writeFile(destination, 'old');
    await chmod(destination, 0o600);
    const client = fakeNodeClient();
    assert.equal(
      await runScp({
        source,
        destination: `linux://${destination}`,
        preserve: true,
        client,
        WebSocketClass: class {},
        resolveNode: async (host) => ({ id: await resolveNodeId(client, host, translate) }),
        translate
      }),
      0
    );
    const result = await lstat(destination);
    assert.equal((await readFile(destination)).toString(), 'preserve');
    if (process.platform !== 'win32') assert.equal(result.mode & 0o777, 0o640);
    assert.ok(Math.abs(result.mtimeMs - when.getTime()) < 1000);
    assert.ok(Math.abs(result.atimeMs - when.getTime()) < 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('refuses a symlink source and rejects an invalid binary output', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-fail-'));
  try {
    const source = path.join(dir, 'source');
    const alias = path.join(dir, 'alias');
    await writeFile(source, 'test');
    await symlink(source, alias);
    await assert.rejects(copy(fakeNodeClient(), `linux://${alias}`, path.join(dir, 'nope')));
    const original = path.join(dir, 'original');
    await writeFile(original, 'unchanged');
    const client = withCloseResponse(fakeNodeClient({ corrupt: true }), 500, {
      code: 'TERMINAL_CLEANUP_FAILED',
      message: 'Terminal cleanup failed.'
    });
    await assert.rejects(
      copy(client, `linux://${source}`, original),
      /terminal connection failed/i
    );
    assert.equal((await readFile(original)).toString(), 'unchanged');
    await assert.rejects(lstat(path.join(dir, 'nope')), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'cleans the local destination temporary file when a download is cancelled',
  { timeout: 5000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-local-cancel-'));
    const source = path.join(dir, 'source');
    const target = path.join(dir, 'target');
    const controller = new AbortController();
    let copying;
    let delivered = 0;
    try {
      const client = fakeNodeClient({
        onOutput(bytes, deliver) {
          // Send file size and metadata, but not the complete payload or its checksum.
          if (delivered >= 28) return;
          delivered += bytes.length;
          deliver();
        }
      });
      await writeFile(source, Buffer.alloc(1024 * 1024, 42));
      await writeFile(target, 'original');
      copying = assert.rejects(
        runScp({
          source: `linux://${source}`,
          destination: target,
          client,
          WebSocketClass: class {},
          resolveNode: async (host) => ({ id: host }),
          translate,
          signal: controller.signal
        }),
        /interrupted/
      );
      const deadline = Date.now() + 2000;
      while ((await readdir(dir)).length === 2 && Date.now() < deadline) await delay(10);
      assert.equal(
        (await readdir(dir)).length,
        3,
        'destination worker has opened its temporary file'
      );
      controller.abort('SIGINT');
      await copying;
      assert.deepEqual((await readdir(dir)).sort(), ['source', 'target']);
      assert.equal(await readFile(target, 'utf8'), 'original');
    } finally {
      controller.abort('SIGINT');
      await copying?.catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test('copies an empty file and never follows or replaces an existing destination symlink', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-empty-'));
  try {
    const source = path.join(dir, 'empty');
    const destination = path.join(dir, 'destination');
    const alias = path.join(dir, 'alias');
    await writeFile(source, '');
    const client = fakeNodeClient();
    assert.equal(await copy(client, source, `linux://${destination}`), 0);
    assert.deepEqual(await readFile(destination), Buffer.alloc(0));
    await symlink(destination, alias);
    await assert.rejects(copy(client, source, `linux://${alias}`));
    assert.equal((await lstat(alias)).isSymbolicLink(), true);
    assert.deepEqual(
      (await readdir(dir)).filter((file) => file.includes('.marctl-')),
      []
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reads a Windows file without accessing device or inode metadata', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-windows-stat-'));
  try {
    const source = path.join(dir, 'empty');
    await writeFile(source, '');
    const worker = readFileSync(new URL('../../src/scp-worker.cjs', import.meta.url), 'utf8');
    const script = `
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const files = require('node:fs/promises');
      const actualLstat = files.lstat;
      const actualOpen = files.open;
      const forbidIdentity = (stat) => Object.defineProperties(stat, {
        dev: { get() { throw new Error('Unexpected device lookup'); } },
        ino: { get() { throw new Error('Unexpected inode lookup'); } }
      });
      files.lstat = async (...args) => forbidIdentity(await actualLstat(...args));
      files.open = async (...args) => {
        const handle = await actualOpen(...args);
        const stat = handle.stat.bind(handle);
        handle.stat = async (...options) => forbidIdentity(await stat(...options));
        return handle;
      };
      eval(${JSON.stringify(worker)});
    `;
    const child = spawn(
      process.execPath,
      ['-e', script, workerPath, JSON.stringify({ mode: 'read', path: source })],
      {
        stdio: ['pipe', 'pipe', 'pipe']
      }
    );
    const output = [];
    const errors = [];
    child.stdout.on('data', (bytes) => output.push(bytes));
    child.stderr.on('data', (bytes) => errors.push(bytes));
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 0, Buffer.concat(errors).toString());
    const bytes = Buffer.concat(output);
    assert.equal(bytes.length, 64);
    assert.equal(bytes.readBigUInt64BE(0), 0n);
    assert.equal(bytes.readUInt32BE(28), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects an existing destination that disappears after the first lookup', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-target-open-'));
  try {
    const destination = path.join(dir, 'destination');
    await writeFile(destination, 'original');
    const worker = readFileSync(workerPath, 'utf8');
    const script = `
      const files = require('node:fs/promises');
      const actualLstat = files.lstat;
      const actualOpen = files.open;
      let destinationLookups = 0;
      files.lstat = async (path, ...args) => {
        if (path === ${JSON.stringify(destination)} && ++destinationLookups > 1)
          throw Object.assign(new Error('Destination disappeared'), { code: 'ENOENT' });
        return actualLstat(path, ...args);
      };
      files.open = async (path, ...args) => {
        if (path === ${JSON.stringify(destination)})
          throw Object.assign(new Error('Destination temporarily unavailable'), { code: 'ENOENT' });
        return actualOpen(path, ...args);
      };
      eval(${JSON.stringify(worker)});
    `;
    const child = spawn(process.execPath, [
      '-e',
      script,
      workerPath,
      JSON.stringify({
        mode: 'write',
        path: destination,
        size: 0,
        sourceMode: 0o600,
        atimeMs: 0,
        mtimeMs: 0
      })
    ]);
    const output = [];
    const errors = [];
    child.stdout.on('data', (bytes) => output.push(bytes));
    child.stderr.on('data', (bytes) => errors.push(bytes));
    child.stdin.end();
    const [code] = await once(child, 'close');

    assert.equal(code, 1);
    assert.deepEqual(Buffer.concat(output), Buffer.alloc(0));
    assert.match(Buffer.concat(errors).toString(), /SCP_TARGET_CHANGED/u);
    assert.equal(await readFile(destination, 'utf8'), 'original');
    assert.deepEqual(await readdir(dir), ['destination']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cancels Node resolution promptly and ignores its late result', async () => {
  const signals = new AbortController();
  let releaseResolution;
  let markResolutionStarted;
  let workerStarts = 0;
  const resolutionStarted = new Promise((resolve) => {
    markResolutionStarted = resolve;
  });
  const client = {
    async getTerminalManifest() {
      workerStarts += 1;
      return {};
    },
    async createTerminal() {
      workerStarts += 1;
      return 'terminal-1';
    },
    async deleteTerminal() {}
  };
  const copying = runScp({
    source: 'linux:///remote/source',
    destination: '/tmp/marctl-scp-destination',
    client,
    WebSocketClass: class {},
    resolveNode: () => {
      markResolutionStarted();
      return new Promise((resolve) => {
        releaseResolution = resolve;
      });
    },
    translate,
    signal: signals.signal
  }).then(
    (value) => ({ kind: 'fulfilled', value }),
    (error) => ({ kind: 'rejected', error })
  );

  await resolutionStarted;
  signals.abort('SIGINT');
  let timer;
  const prompt = await Promise.race([
    copying,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), 100);
    })
  ]);
  clearTimeout(timer);
  releaseResolution('node-linux');

  const late = await copying;
  assert.equal(late.kind, 'rejected');
  assert.equal(workerStarts, 0);
  assert.equal(prompt?.kind, 'rejected', 'cancellation should settle before Node resolution');
});

for (const remoteSide of ['source', 'target'])
  test(`interrupts remote ${remoteSide} preparation before the worker starts`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-interrupt-'));
    const signals = new AbortController();
    const client = fakeNodeClient({ onCreate: () => signals.abort('SIGINT') });
    try {
      const source = path.join(dir, 'source');
      const destination = path.join(dir, 'destination');
      await writeFile(source, 'test');
      await writeFile(destination, 'previous');
      await assert.rejects(
        runScp({
          source: remoteSide === 'source' ? `linux://${source}` : source,
          destination: remoteSide === 'target' ? `linux://${destination}` : destination,
          client,
          WebSocketClass: class {},
          resolveNode: async (host) => ({ id: host }),
          translate,
          signal: signals.signal
        }),
        /interrupted/
      );
      assert.equal(client.deleted, 1);
      assert.equal(client.started, 0);
      assert.equal(await readFile(destination, 'utf8'), 'previous');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

test(
  'interrupts a copy even while its actual relay write is blocked',
  { timeout: 5_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-write-interrupt-'));
    const signals = new AbortController();
    let releaseWrite;
    let notifyBlocked;
    const blocked = new Promise((resolve) => {
      notifyBlocked = resolve;
    });
    const client = fakeNodeClient({
      onInput(frame, write) {
        if (Buffer.from(frame.data).length > 1024 && !releaseWrite) {
          releaseWrite = write;
          notifyBlocked();
        } else write();
      }
    });
    let copying;
    try {
      const source = path.join(dir, 'source');
      await writeFile(source, Buffer.alloc(64 * 1024, 42));
      copying = runScp({
        source,
        destination: `linux://${path.join(dir, 'destination')}`,
        client,
        WebSocketClass: class {},
        resolveNode: async (host) => ({ id: host }),
        translate,
        signal: signals.signal
      });
      let failure;
      const settled = copying.catch((error) => {
        failure = error;
      });
      await blocked;
      signals.abort('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(failure?.message ?? '', /interrupted/);
      await settled;
      assert.equal(client.deleted, 1);
    } finally {
      releaseWrite?.();
      await copying?.catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test('preserves a verified copy when the relay closes on exit and DELETE reports TERMINAL_CLOSED', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-normal-close-'));
  const client = withCloseResponse(fakeNodeClient({ closeAfterExit: true }), 400, {
    code: 'TERMINAL_CLOSED',
    message: 'Terminal closed.'
  });
  try {
    const source = path.join(dir, 'source');
    const target = path.join(dir, 'target');
    const payload = Buffer.alloc(128 * 1024, 42);
    await writeFile(source, payload);
    assert.equal(await copy(client, `linux://${source}`, `windows://${target}`), 0);
    assert.deepEqual(await readFile(target), payload);
    assert.equal(client.deleted, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [status, code] of [
  [403, 'RESOURCE_ACCESS_DENIED'],
  [500, 'TERMINAL_CLEANUP_FAILED']
]) {
  test(`reports ${code} from DELETE after a verified copy`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-close-error-'));
    const client = withCloseResponse(fakeNodeClient(), status, {
      code,
      message: 'Remote terminal cleanup rejected.',
      requestId: 'server-request',
      upstreamRequestId: 'node-request'
    });
    try {
      const source = path.join(dir, 'source');
      const target = path.join(dir, 'target');
      await writeFile(source, 'verified payload');
      await assert.rejects(copy(client, `linux://${source}`, target), {
        code,
        statusCode: status,
        requestId: 'server-request',
        upstreamRequestId: 'node-request',
        // The non-JSON CLI prints this message directly to stderr.
        message: `The remote terminal could not be closed. Remote terminal cleanup rejected. [${code}, requestId=server-request, upstreamRequestId=node-request]`
      });
      assert.equal(await readFile(target, 'utf8'), 'verified payload');
      assert.equal(client.deleted, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test(
  'rejects a disconnect without an exit and preserves the destination during a blocked write',
  { timeout: 5_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-lost-write-'));
    let releaseWrite;
    const client = fakeNodeClient({
      onInput(frame, write, socket) {
        if (Buffer.from(frame.data).length > 1024 && !releaseWrite) {
          releaseWrite = write;
          socket.readyState = 3;
          socket.emit('close');
        } else write();
      }
    });
    try {
      const source = path.join(dir, 'source');
      const target = path.join(dir, 'target');
      await writeFile(source, Buffer.alloc(64 * 1024, 42));
      await writeFile(target, 'original');
      await assert.rejects(copy(client, source, `linux://${target}`), /connection was lost/);
      assert.equal((await readFile(target)).toString(), 'original');
      assert.equal(client.deleted, 1);
    } finally {
      releaseWrite?.();
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test(
  'does not retry or roll back a published file when its final acknowledgement is lost',
  { timeout: 5000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-published-'));
    const client = fakeNodeClient({
      onOutput(bytes, deliver, socket) {
        if (bytes.length === 1 && bytes[0] === 2) {
          socket.readyState = 3;
          socket.emit('close');
        } else deliver();
      }
    });
    try {
      const source = path.join(dir, 'source');
      const target = path.join(dir, 'target');
      await writeFile(source, 'new payload');
      await writeFile(target, 'original');
      await assert.rejects(copy(client, source, `linux://${target}`), /connection was lost/);
      assert.equal((await readFile(target)).toString(), 'new payload');
      assert.equal(client.started, 1);
      assert.equal(client.deleted, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test(
  'rejects a failed remote exit while a relay write remains blocked',
  { timeout: 5_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-exit-during-write-'));
    let releaseWrite;
    let notifyExit;
    const exited = new Promise((resolve) => {
      notifyExit = resolve;
    });
    const client = fakeNodeClient({
      onInput(frame, write, socket) {
        if (Buffer.from(frame.data).length > 1024 && !releaseWrite) {
          releaseWrite = write;
          socket.emit(
            'message',
            encodeTerminalMessage({ type: 'exit', terminalId: frame.terminalId, exitCode: 1 }),
            true
          );
          notifyExit();
        } else write();
      }
    });
    let copying;
    try {
      const source = path.join(dir, 'source');
      await writeFile(source, Buffer.alloc(64 * 1024, 42));
      let failure;
      copying = copy(client, source, `linux://${path.join(dir, 'destination')}`);
      copying.catch((error) => {
        failure = error;
      });
      await exited;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(failure?.message ?? '', /Remote copy command failed/);
      await copying.catch(() => {});
      assert.equal(client.deleted, 1);
    } finally {
      releaseWrite?.();
      await copying?.catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }
);

for (const side of ['source', 'target']) {
  for (const event of ['exit', 'disconnect']) {
    test(
      `propagates ${side} ${event} while the peer relay write is blocked`,
      { timeout: 10_000 },
      async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-peer-failure-'));
        const sockets = new Map();
        let releaseWrite;
        let notifyBlocked;
        const blocked = new Promise((resolve) => {
          notifyBlocked = resolve;
        });
        const client = fakeNodeClient({
          onOutput(bytes, deliver, socket) {
            sockets.set(socket.terminal.copy.mode === 'read' ? 'source' : 'target', socket);
            deliver();
          },
          onInput(frame, write, socket) {
            const bytes = Buffer.from(frame.data);
            const isSource = socket.terminal.copy.mode === 'read';
            if (
              !releaseWrite &&
              ((side === 'source' && !isSource && bytes.length > 1024) ||
                (side === 'target' && isSource && bytes.length === 1))
            ) {
              releaseWrite = write;
              const failed = sockets.get(side);
              if (event === 'exit')
                failed.emit(
                  'message',
                  encodeTerminalMessage({
                    type: 'exit',
                    terminalId: failed.terminal.id,
                    exitCode: 1
                  }),
                  true
                );
              else {
                failed.readyState = 3;
                failed.emit('close');
              }
              notifyBlocked();
            } else write();
          }
        });
        let copying;
        let timer;
        try {
          const source = path.join(dir, 'source');
          const destination = path.join(dir, 'destination');
          await writeFile(source, Buffer.alloc(1024 * 1024, 42));
          await writeFile(destination, 'original');
          copying = copy(client, `linux://${source}`, `windows://${destination}`).then(
            () => ({ success: true }),
            (error) => ({ error })
          );
          await blocked;
          const result = await Promise.race([
            copying,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve({ timedOut: true }), 1000);
            })
          ]);
          assert.equal(result.timedOut, undefined, 'Peer failure must wake a blocked relay write.');
          assert.match(
            result.error?.message ?? '',
            event === 'exit' ? /Remote copy command failed/ : /connection was lost/
          );
          assert.equal((await readFile(destination)).toString(), 'original');
          assert.equal(client.deleted, 2);
        } finally {
          clearTimeout(timer);
          releaseWrite?.();
          await copying;
          await rm(dir, { recursive: true, force: true });
        }
      }
    );
  }
}

test(
  'keeps source operations responsive while a Node-to-Node copy waits for an ACK',
  { timeout: 10_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-ack-'));
    let releaseAck;
    let notifyBlocked;
    let acknowledgements = 0;
    const blocked = new Promise((resolve) => {
      notifyBlocked = resolve;
    });
    const client = fakeNodeClient({
      onOutput(bytes, deliver) {
        if (bytes.length === 1 && bytes[0] === 1 && ++acknowledgements === 2) {
          releaseAck = deliver;
          notifyBlocked();
        } else deliver();
      }
    });
    let copying;
    try {
      const source = path.join(dir, 'source');
      const destination = path.join(dir, 'destination');
      const payload = Buffer.alloc(4 * 1024 * 1024, 42);
      await writeFile(source, payload);
      let finished = false;
      copying = copy(client, `linux://${source}`, `windows://${destination}`).then((result) => {
        finished = true;
        return result;
      });
      copying.catch(() => {});
      await blocked;
      let heartbeats = 0;
      for (let index = 0; index < 5; index++) {
        await new Promise((resolve) => setImmediate(resolve));
        const nodes = await client.listNodes();
        assert.equal(nodes.length, 2);
        heartbeats++;
      }
      assert.equal(heartbeats, 5);
      assert.equal(finished, false);
      releaseAck();
      assert.equal(await copying, 0);
      assert.deepEqual(await readFile(destination), payload);
      assert.equal(client.deleted, 2);
    } finally {
      releaseAck?.();
      await copying?.catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }
);

for (const direction of ['upload', 'download', 'Node-to-Node']) {
  test(
    `uses a bounded sliding window during ${direction} with stalled acknowledgements`,
    {
      timeout: 10_000
    },
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-window-'));
      const held = [];
      let holding = true;
      let targetReady = false;
      let frames = 0;
      let pending = Buffer.alloc(0);
      let notifyBlocked;
      const blocked = new Promise((resolve) => {
        notifyBlocked = resolve;
      });
      let notifyWindowFilled;
      const windowFilled = new Promise((resolve) => {
        notifyWindowFilled = resolve;
      });
      const client = fakeNodeClient({
        onInput(frame, write, socket) {
          if (socket.terminal.copy.mode === 'write') {
            pending = Buffer.concat([pending, Buffer.from(frame.data)]);
            while (pending.length >= 4) {
              const length = pending.readUInt32BE();
              if (length === 0 || pending.length < length + 4) break;
              frames++;
              if (frames === 8) notifyWindowFilled();
              pending = pending.subarray(length + 4);
            }
          }
          if (Buffer.from(frame.data).length > 4) setTimeout(write, 40);
          else write();
        },
        onOutput(bytes, deliver, socket) {
          if (socket.terminal.copy.mode === 'write') {
            if (!targetReady) {
              targetReady = true;
              deliver();
            } else if (holding) {
              held.push(deliver);
              notifyBlocked();
            } else deliver();
          } else deliver();
        }
      });
      let copying;
      try {
        const source = path.join(dir, 'source');
        const destination = path.join(dir, 'destination');
        const payload = Buffer.alloc(1024 * 1024 + 7, 42);
        await writeFile(source, payload);
        if (direction === 'download') {
          // Delay source ACK writes to exercise the worker's own read-ahead window.
          const originalOpen = client.openTerminalEndpoint;
          client.openTerminalEndpoint = (...args) => {
            const socket = originalOpen(...args);
            const send = socket.send.bind(socket);
            socket.send = (raw, callback) => {
              const frame = decodeTerminalMessage(raw);
              if (frame.type === 'input' && holding) {
                held.push(() => send(raw, callback));
                notifyBlocked();
              } else send(raw, callback);
            };
            socket.on('message', (raw) => {
              const frame = decodeTerminalMessage(raw);
              if (frame.type === 'output') {
                pending = Buffer.concat([pending, Buffer.from(frame.data)]);
                if (!targetReady && pending.length >= 28) {
                  pending = pending.subarray(28);
                  targetReady = true;
                }
                while (targetReady && pending.length >= 4) {
                  const length = pending.readUInt32BE();
                  if (length === 0 || pending.length < length + 4) break;
                  frames++;
                  if (frames === 8) notifyWindowFilled();
                  pending = pending.subarray(length + 4);
                }
              }
            });
            return socket;
          };
        }
        let finished = false;
        copying = copy(
          client,
          direction === 'upload' ? source : `linux://${source}`,
          direction === 'download' ? destination : `windows://${destination}`
        ).finally(() => {
          finished = true;
        });
        copying.catch(() => {});
        await blocked;
        let windowTimeout;
        try {
          await Promise.race([
            windowFilled,
            new Promise((_, reject) => {
              windowTimeout = setTimeout(
                () => reject(new Error('Copy window did not fill.')),
                3000
              );
            })
          ]);
        } finally {
          clearTimeout(windowTimeout);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(frames, 8);
        assert.equal(finished, false);
        holding = false;
        for (const release of held.splice(0)) release();
        assert.equal(await copying, 0);
        assert.deepEqual(await readFile(destination), payload);
        assert.equal(client.deleted, direction === 'Node-to-Node' ? 2 : 1);
      } finally {
        holding = false;
        for (const release of held.splice(0)) release();
        await copying?.catch(() => {});
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
}

for (const side of ['target', 'source']) {
  test(
    `rejects an invalid ${side} window ACK without publishing or leaving pending readers`,
    {
      timeout: 5_000
    },
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-window-rejected-'));
      let targetReady = false;
      const client = fakeNodeClient({
        onInput(frame, write, socket) {
          if (side === 'source' && socket.terminal.copy.mode === 'read')
            frame.data = Buffer.alloc(Buffer.from(frame.data).length);
          write();
        },
        onOutput(bytes, deliver, socket) {
          if (side === 'source' || socket.terminal.copy.mode !== 'write') return deliver();
          if (!targetReady) {
            targetReady = true;
            return deliver();
          }
          socket.emit(
            'message',
            encodeTerminalMessage({
              type: 'output',
              terminalId: socket.terminal.id,
              sequence: ++socket.sequence,
              data: Buffer.alloc(bytes.length)
            }),
            true
          );
        }
      });
      try {
        const source = path.join(dir, 'source');
        const destination = path.join(dir, 'destination');
        await writeFile(source, Buffer.alloc(1024 * 1024, 42));
        await writeFile(destination, 'original');
        await assert.rejects(
          copy(client, `linux://${source}`, `windows://${destination}`),
          side === 'target' ? /Copy target rejected the chunk/ : /Remote copy command failed/
        );
        assert.equal(await readFile(destination, 'utf8'), 'original');
        assert.equal(client.deleted, 2);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
}

test(
  'keeps independent requests responsive during a Node-to-Node copy over real WebSockets',
  { timeout: 10_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'marctl-scp-websocket-'));
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const client = fakeNodeClient();
    const originalOpen = client.openTerminalEndpoint;
    let control;
    let copying;
    let maxBufferedBytes = 0;
    try {
      await once(server, 'listening');
      const url = `ws://127.0.0.1:${server.address().port}`;
      server.on('connection', (socket, request) => {
        const parameters = new URL(request.url, url).searchParams;
        if (parameters.has('control')) {
          socket.on('message', () => socket.send('reply'));
          return;
        }
        const upstream = originalOpen({ terminalId: parameters.get('terminalId') });
        upstream.on('message', (raw) => {
          if (socket.readyState === 1) socket.send(raw);
        });
        socket.on('message', (raw) =>
          upstream.send(raw, (error) => {
            if (error) socket.close();
          })
        );
        socket.once('close', () => upstream.close());
      });
      client.openTerminalEndpoint = ({ terminalId }) => {
        const socket = new WebSocket(`${url}/?terminalId=${encodeURIComponent(terminalId)}`);
        const originalSend = socket.send.bind(socket);
        socket.send = (...args) => {
          const result = originalSend(...args);
          maxBufferedBytes = Math.max(maxBufferedBytes, socket.bufferedAmount);
          return result;
        };
        return socket;
      };
      control = new WebSocket(`${url}/?control=1`);
      await once(control, 'open');
      const source = path.join(dir, 'source');
      const destination = path.join(dir, 'destination');
      const payload = Buffer.alloc(8 * 1024 * 1024, 42);
      await writeFile(source, payload);
      let finished = false;
      copying = copy(client, `linux://${source}`, `windows://${destination}`).finally(() => {
        finished = true;
      });
      copying.catch(() => {});
      let repliesDuringCopy = 0;
      for (let index = 0; index < 1000 && !finished; index++) {
        const response = once(control, 'message');
        control.send('request');
        const [reply] = await response;
        assert.equal(reply.toString(), 'reply');
        if (!finished) repliesDuringCopy++;
      }
      assert.ok(repliesDuringCopy > 0);
      assert.equal(await copying, 0);
      assert.deepEqual(await readFile(destination), payload);
      assert.ok(maxBufferedBytes < 512 * 1024);
      assert.equal(client.deleted, 2);
    } finally {
      control?.terminate();
      for (const socket of server.clients) socket.terminate();
      await copying?.catch(() => {});
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  }
);

test('distinguishes explicit single-letter Nodes, home paths and local colon names', () => {
  for (const [value, host, file] of [
    ['a:///tmp/a', 'a', '/tmp/a'],
    ['dev:', 'dev', '.'],
    ['dev:~/a', 'dev', '~/a'],
    ['dev:./a', 'dev', './a']
  ])
    assert.deepEqual(parseScpEndpoint(value), { host, path: file });
  assert.equal(parseScpEndpoint('./local:name').host, undefined);
  assert.equal(parseScpEndpoint('C:/tmp/a').host, undefined);
});

test('streams a directory including empty entries, multiple sources and remote leaf matches', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'marscp-tree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'source dir'),
    dest = path.join(root, 'out'),
    nested = path.join(src, 'empty');
  await mkdir(nested, { recursive: true });
  const file = path.join(src, 'one.log'),
    other = path.join(src, 'two.log');
  await writeFile(file, Buffer.alloc(500000, 9));
  await writeFile(other, 'two');
  await writeFile(path.join(src, '.hidden'), 'secret');
  const client = fakeNodeClient();
  await copy(client, src + '/', `linux:${dest}`, { recursive: true, preserve: true });
  assert.deepEqual(await readdir(path.join(dest, 'empty')), []);
  assert.deepEqual(await readFile(path.join(dest, 'one.log')), await readFile(file));
  assert.equal(await readFile(path.join(dest, '.hidden'), 'utf8'), 'secret');
  await copy(client, `linux:${dest}/*.log`, nested);
  assert.deepEqual((await readdir(nested)).sort(), ['one.log', 'two.log']);
  await copy(client, file, `linux:${dest}/empty`, { additionalSources: [other] });
  assert.deepEqual((await readdir(path.join(dest, 'empty'))).sort(), ['one.log', 'two.log']);
  await assert.rejects(copy(client, file, `linux:${other}`, { additionalSources: [other] }));
  assert.equal(await readFile(other, 'utf8'), 'two');
  await assert.rejects(copy(client, `linux:${dest}/*.missing`, nested));
  await assert.rejects(copy(client, `linux:${src}`, `linux:${nested}`, { recursive: true }));
  await symlink(dest, path.join(src, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(copy(client, src, `linux:${dest}`, { recursive: true }));
});

test('rejects nested target links and preserves previously published files on partial failure', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'marscp-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = path.join(root, 'tree'),
    out = path.join(root, 'out'),
    child = path.join(tree, 'child');
  await mkdir(child, { recursive: true });
  await mkdir(path.join(out, 'tree'), { recursive: true });
  await writeFile(path.join(child, 'test'), 'test');
  await symlink(
    root,
    path.join(out, 'tree', 'child'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  const client = fakeNodeClient();
  await assert.rejects(copy(client, tree, 'linux:' + out, { recursive: true }));
  await assert.rejects(readFile(path.join(root, 'test')), { code: 'ENOENT' });
  await assert.rejects(
    copy(client, path.join(child, 'test'), 'linux:' + out, {
      additionalSources: [path.join(root, 'missing')]
    }),
    /ENOENT/
  );
  assert.equal(await readFile(path.join(out, 'test'), 'utf8'), 'test');
});

test('does not recursively upload a directory into its own local Node subtree', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marscp-self-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'inside');
  await assert.rejects(
    copy(fakeNodeClient(), dir, `linux:${target}`, { recursive: true, localNodeId: 'node-linux' })
  );
  assert.deepEqual(await readdir(dir), []);
});

test('rejects a peer-supplied parent path before creating a tree entry', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'marscp-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  await mkdir(root);
  const child = spawn(process.execPath, [
    workerPath,
    JSON.stringify({ mode: 'receive', path: root, directory: true, preserve: false })
  ]);
  const errors = [];
  child.stderr.on('data', (chunk) => errors.push(chunk));
  const record = Buffer.from(
    JSON.stringify({ type: 'directory', name: '../outside', atime: 0, mtime: 0, mode: 448 })
  );
  const header = Buffer.alloc(2);
  header.writeUInt16BE(record.length);
  child.stdin.end(Buffer.concat([header, record]));
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(Buffer.concat(errors).toString(), /SCP_SOURCE_FILENAME_INVALID/);
  assert.deepEqual(await readdir(dir), ['root']);
});

test('interprets relative source names using the source Node platform', () => {
  assert.equal(scpSourceSelection('reports\\part.txt', false, 'windows').basename, 'part.txt');
  assert.equal(
    scpSourceSelection('reports\\part.txt', false, 'linux').basename,
    'reports\\part.txt'
  );
  assert.equal(scpSourceSelection('reports\\logs\\', true, 'win32').basename, 'logs');
});

test('rejects unrequested directory records before forwarding or creating files', async () => {
  const body = Buffer.from(
    JSON.stringify({ type: 'directory', name: 'one.log', mode: 448, atime: 0, mtime: 0 })
  );
  const header = Buffer.alloc(2);
  header.writeUInt16BE(body.length);
  const source = { read: async (n) => (n === 2 ? header : body) };
  const target = { send: () => assert.fail('forwarded an unrequested directory') };
  await assert.rejects(
    copyTree(source, target, '*.log', { pattern: true, recursive: false }),
    /Unexpected copy directory/
  );
});

test('keeps recursive paths through existing parents but rejects missing parents before dot-dot', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'marscp-parent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'src');
  await mkdir(source);
  await writeFile(path.join(source, 'ok'), 'data');
  const client = fakeNodeClient();
  await assert.rejects(copy(client, source, `linux:${root}/missing/../out`, { recursive: true }));
  await assert.rejects(lstat(path.join(root, 'out')), { code: 'ENOENT' });
  await assert.rejects(copy(client, `linux:${root}/missing/../src/ok`, path.join(root, 'misread')));
  await copy(client, source, `linux:${root}/src/../out`, { recursive: true });
  assert.equal(await readFile(path.join(root, 'out', 'ok'), 'utf8'), 'data');
});

test('accepts Windows case-insensitive remote matches without allowing unrelated names', async () => {
  const firstRecord = async (name) => {
    const body = Buffer.from(JSON.stringify({ type: 'file', name }));
    const header = Buffer.alloc(2);
    header.writeUInt16BE(body.length);
    const source = { read: async (n) => (n === 2 ? header : body) };
    const target = {
      send: () => {
        throw new Error('accepted record');
      }
    };
    return copyTree(source, target, '*.log', {
      pattern: true,
      recursive: false,
      platform: 'windows'
    });
  };
  await assert.rejects(firstRecord('APP.LOG'), /accepted record/);
  await assert.rejects(firstRecord('APP.TXT'), /Unexpected copy source name/);
});

test('copies relative files and patterns from the advertised Node platform through the CLI', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'marscp-rel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const client = fakeNodeClient({
    cwd: root,
    nodes: [
      { id: 'target', displayName: 'dev', platform: windows ? 'windows' : 'linux', connected: true }
    ]
  });
  const input = path.join(root, 'reports');
  const out = path.join(root, 'out');
  await mkdir(input);
  await mkdir(out);
  await writeFile(path.join(input, 'one.txt'), 'one');
  await writeFile(path.join(input, 'APP.LOG'), 'two');
  const env = {
    MAR_CTL_CONTEXT_REQUIRED: '1',
    MAR_CTL_SERVER_URL: 'https://server.test',
    MAR_CTL_USER_TOKEN: 'marctl_user_fixture.' + 'a'.repeat(43)
  };
  for (const name of ['one.txt', windows ? '*.log' : '*.LOG']) {
    let errors = '';
    const status = await main(['scp', `dev:reports${path.sep}${name}`, out], {
      client,
      env,
      stderr: { write: (s) => (errors += s) }
    });
    assert.equal(status, 0, errors);
  }
  assert.equal(await readFile(path.join(out, 'one.txt'), 'utf8'), 'one');
  assert.equal(await readFile(path.join(out, 'APP.LOG'), 'utf8'), 'two');
});

test('a trailing slash restricts a remote pattern to directories without overwriting files', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'marscp-glob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = path.join(root, 'out');
  await mkdir(out);
  const client = fakeNodeClient();
  await writeFile(path.join(root, 'file.log'), 'source');
  await writeFile(path.join(out, 'file.log'), 'keep');
  await assert.rejects(copy(client, `linux:${root}/*.log/`, out, { recursive: true }));
  await mkdir(path.join(root, 'folder.log'));
  await writeFile(path.join(root, 'folder.log', 'child'), 'nested');
  await copy(client, `linux:${root}/*.log/`, out, { recursive: true });
  assert.deepEqual(await readdir(path.join(out, 'folder.log')), ['child']);
  assert.equal(await readFile(path.join(out, 'file.log'), 'utf8'), 'keep');
});

test('a valid long filename survives recursive publication and overwrite', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'marscp-name-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'src'),
    out = path.join(root, 'out'),
    leaf = 'x'.repeat(220);
  await mkdir(src);
  await writeFile(path.join(src, leaf), 'first');
  const client = fakeNodeClient();
  await copy(client, src, `linux:${out}`, { recursive: true });
  await writeFile(path.join(src, leaf), 'second');
  await copy(client, path.join(src, leaf), `linux:${out}/`);
  assert.deepEqual(await readdir(out), [leaf]);
  assert.equal(await readFile(path.join(out, leaf), 'utf8'), 'second');
});

test('keeps directory-only source scope across dot suffixes and peer records', async () => {
  assert.equal(scpSourceSelection('reports/*.log/./.', true, 'linux').basename, '*.log');
  assert.equal(scpSourceSelection('reports\\*.log\\.', true, 'windows').basename, '*.log');
  assert.equal(scpSourceSelection('reports/*.log/', true, 'linux').directoryOnly, true);
  for (const value of ['~/', '~/.', './', '~\\'])
    assert.deepEqual(scpSourceSelection(value, true, 'windows'), { directoryOnly: true });
  const body = Buffer.from(JSON.stringify({ type: 'file', name: 'one.log' }));
  const header = Buffer.alloc(2);
  header.writeUInt16BE(body.length);
  const source = { read: async (n) => (n === 2 ? header : body) };
  const target = { send: () => assert.fail('forwarded an unrequested file') };
  await assert.rejects(
    copyTree(source, target, '*.log', { pattern: true, recursive: true, directoryOnly: true }),
    /Unexpected copy file/
  );
});

test(
  'does not silently alias invalid UTF-8 filenames to a different file',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'marscp-bytes-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const src = path.join(root, 'source'),
      out = path.join(root, 'target');
    await mkdir(src);
    await mkdir(out);
    const real = path.join(src, '\uFFFD.log');
    await writeFile(real, 'valid');
    const invalid = Buffer.concat([Buffer.from(src + '/'), Buffer.of(255), Buffer.from('.log')]);
    await writeFile(invalid, 'other');
    const client = fakeNodeClient();
    await assert.rejects(
      copy(client, src, `linux:${out}`, { recursive: true }),
      /SCP_SOURCE_FILENAME_INVALID/
    );
    await assert.rejects(copy(client, `linux:${src}/*.log`, out));
    await writeFile(path.join(src, 'ok.txt'), 'ok');
    await copy(client, `linux:${src}/*.txt`, out);
    assert.equal(await readFile(path.join(out, 'ok.txt'), 'utf8'), 'ok');
    await rm(invalid);
    await copy(client, `linux:${src}/*.log`, out);
    assert.equal(await readFile(path.join(out, '\uFFFD.log'), 'utf8'), 'valid');
  }
);
