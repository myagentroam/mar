import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { NodeConnector } from '../../../src/connector.js';

export function operation(
  connector: NodeConnector,
  operation: string,
  data: unknown
): Promise<unknown> {
  return (
    connector as unknown as {
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    }
  ).executeNodeOperation(operation, data);
}
const workspacePaths: string[] = [];
afterEach(async () => {
  await Promise.all(
    workspacePaths.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

export async function workspacePath(name: string): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), name + '-')));
  workspacePaths.push(path);
  return path;
}
