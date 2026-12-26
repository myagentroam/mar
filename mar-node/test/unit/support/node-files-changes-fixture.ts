import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach } from 'vitest';
import { NodeConnector } from '../../../src/connector.js';
import { NodeDatabase } from '../../../src/database.js';

export const directories: string[] = [];

export const execFile = promisify(execFileCallback);
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

export function connectorFor(
  database: NodeDatabase,
  allowedRoots?: readonly string[],
  dataDirectory?: string
): NodeConnector {
  return new NodeConnector({
    reconnect: false,
    database,
    ...(allowedRoots === undefined && dataDirectory === undefined
      ? {}
      : {
          config: {
            serverUrl: 'http://server.test',
            allowedRoots: allowedRoots ?? [],
            ...(dataDirectory === undefined ? {} : { dataDirectory })
          }
        }),
    capabilities: {
      platform: 'linux',
      architecture: 'x64',
      nodeVersion: process.version,
      codex: { available: false },
      claudeCode: { available: false }
    }
  });
}

export function operation(connector: NodeConnector, name: string, data: unknown): Promise<unknown> {
  return (
    connector as unknown as {
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    }
  ).executeNodeOperation(name, data);
}

export async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'my-agent-roam-files-'));
  directories.push(path);
  return path;
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFile('git', args, { cwd });
  return result.stdout;
}
