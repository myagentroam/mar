import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { NodeConnector } from '../../../src/connector.js';
import { NodeDatabase } from '../../../src/database.js';

vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ws')>();
  const { mockedWebSocket } = await import('./control-socket.js');
  return { ...actual, default: mockedWebSocket(actual.default) };
});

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

export async function saveTempWorkspace(database: NodeDatabase, prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  return database.saveWorkspace({ path, kind: 'DIRECTORY', gitSummary: null });
}
