import { it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { NodeStreamMux } from '@myagentroam/protocol/node-stream-mux';
import { encodeNodeRelayHandshake } from '@myagentroam/protocol/node-stream-wire';
import { acquireSandboxMarpa } from '../../src/service/sandbox-marpa.js';
import { TerminalManager } from '../../src/terminal.js';
import { TerminalService } from '../../src/service/terminal-service.js';

it.runIf(process.platform === 'linux')(
  'streams SSH pipes and SCP workers through a run-owned Unix endpoint',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pa-remote-'));
    const manager = new TerminalManager();
    const service = new TerminalService(() => {
      throw new Error('No workspace required');
    }, manager);
    const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(relay, 'listening');
    const address = relay.address();
    if (typeof address === 'string' || !address) throw new Error('Missing relay');
    relay.on('connection', (ws, req) => {
      const mux = new NodeStreamMux({
        maxStreams: 1,
        send: async (bytes) => {
          ws.send(bytes);
        },
        accept: async ({ kind, grant }) =>
          kind === 'terminal' && req.headers.authorization === 'PersonalTerminal ' + grant
            ? service.streams.consume(grant)
            : undefined
      });
      ws.on('message', (bytes) => mux.receive(bytes));
      ws.on('close', () => mux.disconnect());
      ws.send(encodeNodeRelayHandshake({ type: 'RELAY_READY' }));
    });
    const cli = await acquireSandboxMarpa(
      root,
      async (command) => {
        if (command.action === 'nodes')
          return {
            nodes: [
              { id: 'first', name: 'Dev', canUseNode: true },
              { id: 'second', name: 'Other', canUseNode: true },
              { id: 'hidden', name: 'Hidden', canUseNode: false },
              { id: 'collision', name: 'hidden', canUseNode: true }
            ]
          };
        if (command.action === 'workspaces') return { query: command.query };
        if (command.action !== 'terminal') throw new Error('Unexpected command');
        const { copy, command: script } = command.target;
        const actor = { __requestUserId: 7 };
        const { terminal } = (await service.operations()[
          copy ? 'terminal.copy.open' : 'terminal.command.open'
        ]!({
          ...actor,
          ...(copy ? { copy } : { command: script, secretEnvironment: { PA_TEST: 'ok' } })
        })) as { terminal: { id: string } };
        const { grant } = (await service.operations()['terminal.attach.authorize']!({
          ...actor,
          terminalId: terminal.id,
          closeOnDisconnect: true
        })) as { grant: string };
        return { terminalId: terminal.id, ticket: grant };
      },
      'http://127.0.0.1:' + address.port
    );
    const run = (args: string[], input?: Buffer) => {
      const job = promisify(execFile)(cli.profile.command.source, args, {
        cwd: root,
        env: { PATH: process.env.PATH, MARPA_SOCKET: join(cli.profile.mount.source, 'relay.sock') },
        encoding: 'buffer',
        timeout: 25000
      });
      job.child.stdin!.end(input);
      return job;
    };
    try {
      const bytes = randomBytes(320000);
      expect(
        JSON.parse((await run(['workspaces', '--query', '--stdin'])).stdout.toString())
      ).toEqual({ query: '--stdin' });
      for (const name of ['ssh', 'scp'])
        expect((await run([name, '--help'])).stdout.toString()).toContain('marpa ' + name);
      await expect(run(['ssh', 'Hidden', 'pwd'])).rejects.toMatchObject({ code: 1 });
      await expect(run(['ssh', 'hidden', 'pwd'])).rejects.toMatchObject({ code: 1 });
      const output = await run(['ssh', 'Dev', 'cat; printf "$PA_TEST" >&2'], bytes);
      expect(output.stdout.equals(bytes)).toBe(true);
      expect(output.stderr.toString()).toBe('ok');
      await expect(run(['ssh', 'first', 'exit 7'])).rejects.toMatchObject({ code: 7 });
      await writeFile(join(root, 'local'), bytes);
      await run(['scp', '-p', 'local', 'first:' + join(root, 'remote')]);
      await run(['scp', 'first:' + join(root, 'remote'), 'Other:' + join(root, 'next')]);
      await run(['scp', 'second:' + join(root, 'next'), 'download']);
      expect((await readFile(join(root, 'download'))).equals(bytes)).toBe(true);
      await symlink(join(root, 'local'), join(root, 'link'));
      await expect(run(['scp', 'local', 'first:' + join(root, 'link')])).rejects.toMatchObject({
        code: 1
      });
      expect((await readFile(join(root, 'local'))).equals(bytes)).toBe(true);
      const long = run(['ssh', 'Dev', 'printf started; sleep 16; printf done']);
      const [first] = await once(long.child.stdout!, 'data');
      expect(first.toString()).toBe('started');
      expect((await long).stdout.toString()).toBe('starteddone');
    } finally {
      await cli.close();
      for (const ws of relay.clients) ws.terminate();
      relay.close();
      service.streams.clear();
      await manager.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  },
  45000
);
