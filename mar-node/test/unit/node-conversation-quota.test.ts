import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { conversationQuota } from '../../src/hosting/conversation-quota.js';

it.skipIf(process.platform !== 'linux')(
  'binds quota requests to the mounted root and fails closed on quota or transport errors',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-quota-'));
    const path = join(root, 'quota.sock');
    const seen: string[] = [];
    const replies = ['OK\n', 'OK\n', 'FULL\n', 'ERROR\n'];
    const server = createServer((socket) =>
      socket.once('data', (data) => {
        seen.push(data.toString());
        socket.end(replies.shift()!);
      })
    );
    try {
      const quota = conversationQuota(root, path);
      await expect(quota.check()).rejects.toThrow('CONVERSATION_HOSTING_STORAGE_UNAVAILABLE');
      await new Promise<void>((resolve) => server.listen(path, resolve));
      await quota.check();
      await quota.apply('user_a', 'conversation_b', 8388608);
      const meta = await stat(root, { bigint: true });
      expect(seen).toEqual([
        `${meta.dev} ${meta.ino}\n`,
        `${meta.dev} ${meta.ino} user_a conversation_b 8388608\n`
      ]);
      await expect(quota.apply('user_a', 'conversation_b', 4096)).rejects.toThrow(
        'CONVERSATION_QUOTA_EXCEEDED'
      );
      await expect(quota.check()).rejects.toThrow('CONVERSATION_HOSTING_STORAGE_UNAVAILABLE');
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
