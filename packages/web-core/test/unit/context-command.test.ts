import { workspaceTargetRef } from './support/workspace-fixture.js';
import { computed, ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import type { RunnerCommand, Session } from '../../src/model/workbench.js';
import { createWorkbenchContextCommandService } from '../../src/service/workbench-context-command-service.js';

vi.mock('../../src/service/message-box-service.js', () => ({
  MarMessageBox: { confirm: vi.fn() }
}));
beforeEach(() => {
  vi.mocked(MarMessageBox.confirm).mockReset().mockResolvedValue('confirm');
});

function fixture() {
  const execute = vi.fn(async () => {});
  const finish = vi.fn(() => true);
  const beginSubmission = vi.fn((): (() => boolean) | undefined => finish);
  const canCompact = ref(true);
  const contextUsageLabel = ref('Context Window: 42k / 100k tokens (42%)\nGC: 3 · 12k tokens');
  const selectedSession = ref({ id: 'session-1' } as Session);
  const notice = vi.fn();
  const nodeId = ref('node-1');
  const service = createWorkbenchContextCommandService({
    workspaceTarget: workspaceTargetRef(nodeId),
    selectedSession: computed(() => selectedSession.value),
    compactCommand: computed(() => ({ id: 'compact' }) as RunnerCommand),
    canCompact: computed(() => canCompact.value),
    contextUsageLabel,
    notice,
    request: vi.fn(),
    execute,
    errorMessage: () => 'denied',
    currentRevision: () => 0,
    beginSubmission
  });
  return {
    service,
    execute,
    finish,
    beginSubmission,
    canCompact,
    contextUsageLabel,
    selectedSession,
    notice,
    nodeId
  };
}

describe('shared context command', () => {
  it('confirms with the opening usage snapshot before acquiring the submission gate', async () => {
    const f = fixture();
    let confirm!: () => void;
    vi.mocked(MarMessageBox.confirm).mockReturnValueOnce(
      new Promise((resolve) => {
        confirm = () => resolve('confirm');
      })
    );
    const openingUsage = f.contextUsageLabel.value;
    const pending = f.service.compactCurrentContext();
    f.contextUsageLabel.value = 'Context Window: 55k / 100k tokens (55%)\nGC: 4 · 15k tokens';
    expect(MarMessageBox.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        props: expect.objectContaining({
          question: 'Compact the current conversation’s context?',
          contextUsageLabel: openingUsage
        })
      }),
      'Compact Context',
      expect.any(Object)
    );
    expect(f.beginSubmission).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    confirm();
    await pending;
    expect(f.beginSubmission).toHaveBeenCalledWith('session:session-1');
    expect(f.execute).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'session-1' }),
      expect.objectContaining({ id: 'compact' }),
      '/compact'
    );
    expect(f.finish).toHaveBeenCalledOnce();
    expect(f.notice).not.toHaveBeenCalled();
  });

  it('does not prompt when compact is unavailable', async () => {
    const f = fixture();
    f.canCompact.value = false;
    await f.service.compactCurrentContext();
    expect(MarMessageBox.confirm).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('does not submit after cancellation', async () => {
    const f = fixture();
    vi.mocked(MarMessageBox.confirm).mockRejectedValue('cancel');
    await f.service.compactCurrentContext();
    expect(f.beginSubmission).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
  });

  it('does not execute while another submission owns the gate', async () => {
    const f = fixture();
    f.beginSubmission.mockReturnValue(undefined);
    await f.service.compactCurrentContext();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('settles an already submitted command after its scope is disposed without reporting into the old view', async () => {
    const { effectScope } = await import('vue');
    const scope = effectScope();
    const f = scope.run(() => fixture())!;
    let reject!: (error: Error) => void;
    f.execute.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        })
    );
    const pending = f.service.compactCurrentContext();
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
    scope.stop();
    reject(new Error('failed'));
    await pending;
    expect(f.finish).toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
  });

  it.each(['working', 'selection', 'node'] as const)(
    'rechecks %s after confirmation',
    async (change) => {
      const f = fixture();
      vi.mocked(MarMessageBox.confirm).mockImplementation(async () => {
        if (change === 'working') f.canCompact.value = false;
        else if (change === 'node') f.nodeId.value = 'node-2';
        else f.selectedSession.value = { id: 'session-2' } as Session;
        return 'confirm';
      });
      await f.service.compactCurrentContext();
      expect(f.beginSubmission).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'reports failure only within the submission window (%s)',
    async (active) => {
      const f = fixture();
      f.finish.mockReturnValue(active);
      const error = new Error('failed');
      f.execute.mockRejectedValue(error);
      await f.service.compactCurrentContext();
      if (active)
        expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('denied'), 'error', error);
      else expect(f.notice).not.toHaveBeenCalled();
    }
  );
});
