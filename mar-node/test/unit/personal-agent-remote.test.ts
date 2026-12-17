import { AgentError } from '@myagentroam/agent';
import { it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile, rename, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSandboxMarpa } from '../../src/service/sandbox-marpa.js';
import { TerminalManager } from '../../src/terminal.js';
import { runTerminalCommand } from '../../src/service/terminal-command.js';
import { workspaceTransfer } from '../../src/workspace/workspace-transfer.js';
import { WorkspaceUploadService } from '../../src/workspace/workspace-upload-service.js';

it.runIf(process.platform === 'linux')(
  'preserves binary data over multiple chunks, refuses overwrite and separates exit codes',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'pa-remote-'));
    const manager = new TerminalManager();
    const uploads = new WorkspaceUploadService(
      () => {},
      () => root
    );
    const workspace = { path: root, id: 'w' } as never;
    const attempts: string[] = [];
    const cli = await acquireSandboxMarpa(root, async (command, signal) => {
      if (command.action === 'upload' && ['lost', 'rejected'].includes(command.path)) {
        attempts.push(command.part.kind);
        if (command.part.kind === 'complete') {
          if (command.path === 'rejected')
            throw new AgentError('UPLOAD_TARGET_EXISTS', 'Target exists.');
          throw new AgentError('REMOTE_OPERATION_OUTCOME_UNKNOWN', 'No receipt.');
        }
      }
      if (command.action === 'upload' && command.path === 'short-receipt') {
        attempts.push(command.part.kind);
        const receipt = await workspaceTransfer(workspace, uploads, command, signal);
        return command.part.kind === 'complete' ? { ...receipt, receivedBytes: 0 } : receipt;
      }
      if (command.action === 'workspaces') return { query: command.query };
      if (command.action === 'exec')
        return runTerminalCommand(manager, workspace, command.content, signal);
      if (command.action === 'upload' || command.action === 'download')
        return workspaceTransfer(workspace, uploads, command, signal);
      throw new Error('unexpected command');
    });
    const execute = (command: string, input?: Buffer) => {
      const request = promisify(execFile)('/bin/bash', ['-c', `marpa ${command}`], {
        cwd: root,
        env: {
          TMPDIR: root,
          PATH: cli.profile.mount.source + ':' + process.env.PATH,
          MARPA_SOCKET: join(cli.profile.mount.source, 'relay.sock')
        },
        encoding: 'buffer'
      });
      request.child.stdin!.end(input);
      return request;
    };
    const run = (args: string, input?: Buffer) => execute(args + ' --node n --workspace w', input);
    try {
      const bytes = randomBytes(320000);
      const failed = run('upload --path short-receipt', Buffer.from('x'));
      await expect(failed).rejects.toMatchObject({ code: 1, stdout: Buffer.alloc(0) });
      await expect(
        failed.catch((error: { stderr: Buffer }) => JSON.parse(error.stderr.toString()))
      ).resolves.toMatchObject({ error: 'REMOTE_OPERATION_OUTCOME_UNKNOWN' });
      expect(attempts).toEqual(['create', 'write', 'complete']);
      for (const path of ['rejected', 'lost']) {
        attempts.length = 0;
        const request = run('upload --path ' + path, Buffer.from('x'));
        await expect(request).rejects.toMatchObject({ code: 1, stdout: Buffer.alloc(0) });
        expect(attempts).toEqual([
          'create',
          'write',
          'complete',
          ...(path === 'rejected' ? ['cancel'] : [])
        ]);
      }
      const empty = await run('upload --path empty', Buffer.alloc(0));
      expect(JSON.parse(empty.stdout.toString())).toMatchObject({ receivedBytes: 0 });
      for (const action of ['upload', 'download'])
        expect((await execute(action + ' --help')).stdout.toString()).toContain(
          'marpa ' + action + ' --node'
        );
      expect(JSON.parse((await execute('workspaces --query --stdin')).stdout.toString())).toEqual({
        query: '--stdin'
      });
      const literalPath = '--node ID --workspace ID --path --help';
      await execute('upload ' + literalPath, bytes);
      expect((await execute('download ' + literalPath)).stdout.equals(bytes)).toBe(true);
      await run('upload --path payload', bytes);
      expect((await readFile(join(root, 'payload'))).equals(bytes)).toBe(true);
      await expect(run('upload --path payload', Buffer.from('wrong'))).rejects.toThrow();
      await expect(
        run('upload --path --overwrite payload', Buffer.from('wrong'))
      ).rejects.toThrow();
      await expect(
        run('upload --overwrite --path payload --overwrite', Buffer.from('wrong'))
      ).rejects.toThrow();
      expect((await run('download --path payload')).stdout.equals(bytes)).toBe(true);
      await expect(run('download --path ../missing')).rejects.toThrow();
      const download = {
        action: 'download' as const,
        nodeId: 'n',
        workspaceId: 'w',
        path: 'payload'
      };
      const first = await workspaceTransfer(workspace, uploads, {
        ...download,
        part: { offset: 0 }
      });
      if (!('bytes' in first) || !first.next) throw new Error('Expected another chunk');
      const replacement = join(root, 'new-payload');
      await writeFile(replacement, Buffer.alloc(bytes.length));
      await utimes(replacement, 1000, 1000);
      await rename(replacement, join(root, 'payload'));
      await expect(
        workspaceTransfer(workspace, uploads, {
          ...download,
          part: { offset: first.next, revision: first.revision }
        })
      ).rejects.toThrow('FILE_CHANGED');
      await run('upload --path payload --overwrite', Buffer.from('replacement'));
      expect((await run('download --path payload')).stdout.toString()).toBe('replacement');
      const controller = new AbortController();
      const pending = runTerminalCommand(manager, workspace, 'sleep 20', controller.signal);
      controller.abort();
      await expect(pending).rejects.toThrow('REQUEST_CANCELLED');
      expect(manager.hasActiveTerminals()).toBe(false);
      const result = await run(
        'exec --stdin',
        Buffer.from('printf hello; printf problem >&2; exit 7')
      );
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        exitCode: 7,
        stdout: 'hello',
        stderr: 'problem'
      });
    } finally {
      await cli.close();
      await manager.shutdown();
      await uploads.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  }
);
