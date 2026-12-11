import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AutomationSessionRemovals } from '../../src/application/automation-session-removals.js';
import { NodeDatabase } from '../../src/database.js';

it('replays Session deletion after restart and only advances on the matching acknowledgement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-automation-removals-'));
  const path = join(root, 'node.sqlite');
  let database = new NodeDatabase(path, 'node');
  try {
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const send = vi.fn();
    let online = false;
    const channel = () =>
      new AutomationSessionRemovals(() => (online ? database.raw : undefined), send);
    const first = channel();
    for (const sessionId of ['old', 'next']) {
      database.saveNativeSessionMetadata({
        runner: 'codex',
        externalSessionId: sessionId,
        workspaceId: workspace.id
      });
      expect(
        database.deleteSessionRecord(sessionId, { workspaceId: workspace.id, sessionId })
      ).toEqual({ removed: true });
      first.flush();
    }
    expect(send).not.toHaveBeenCalled();
    expect(database.listSessionRecords(workspace.id)).toEqual([]);
    database.close();
    database = new NodeDatabase(path, 'node');

    online = true;
    const restored = channel();
    restored.flush(true);
    const oldest = { receiptId: 1, workspaceId: workspace.id, sessionId: 'old' };
    const next = { receiptId: 2, workspaceId: workspace.id, sessionId: 'next' };
    expect(send).toHaveBeenCalledExactlyOnceWith(oldest);
    restored.acknowledge({ receiptId: 2 });
    restored.flush();
    expect(send).toHaveBeenCalledTimes(1);
    restored.flush(true);
    restored.acknowledge({ receiptId: 1 });
    expect(send.mock.calls).toEqual([[oldest], [oldest], [next]]);
    restored.acknowledge({ receiptId: 1 });
    restored.acknowledge({ receiptId: 2 });
    restored.flush(true);
    expect(send).toHaveBeenCalledTimes(3);
    expect(database.raw.prepare('SELECT id FROM automation_session_removals').all()).toEqual([]);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
