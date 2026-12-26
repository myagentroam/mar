import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach } from 'vitest';

export async function activeDirectory(home: string, id: string): Promise<string> {
  const root = join(home, '.mar', 'agent', 'sessions');
  const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8')) as {
    sessions: Array<{ id: string; storage?: { encoding: number; generation?: string } }>;
  };
  const entry = index.sessions.find((item) => item.id === id);
  if (!entry) throw new Error('Session missing from fixture index');
  return entry.storage?.encoding === 2
    ? join(root, id, 'v2', entry.storage.generation!)
    : join(root, id);
}

export const homes: string[] = [];
afterEach(async () =>
  Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
);
