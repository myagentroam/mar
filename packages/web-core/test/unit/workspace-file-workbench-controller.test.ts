import { createFileAccessFixture } from '../support/file-access-fixture.js';
import { expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { createWorkspaceFileTabService } from '../../src/service/workspace-file-tab-service.js';
import { filePreviewKind } from '../../src/util/file-preview.js';
import { standaloneFileOpenIntent } from '../../src/service/standalone-file-window-service.js';
import type { WorkspaceDirectFileRange } from '../../src/model/workspace-direct-file.js';

it.each([
  ['ordinary', 'file.ts', undefined, true],
  ['repository', 'file.ts', '', false],
  ['binary', 'file.txt', undefined, false]
] as const)(
  'prewarms code navigation only for an eligible %s preview',
  async (_case, path, repositoryPath, expected) => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const request = vi.fn(async (_url: string) => ({}));
    const http = { request } as unknown as ReturnType<typeof createScopedHttpService>;
    const bytes =
      _case === 'binary' ? new Uint8Array([65, 0, 66]) : new TextEncoder().encode('text');
    const owner = createWorkspaceFileWorkbenchController({
      externalTarget: () => target,
      fileWriteEnabled: () => true,
      onPopupBlocked: vi.fn(),
      target: () => target,
      page: () => undefined,
      prewarmEnabled: () => true,
      resolveRepositoryPath: () => undefined,
      reveal: async () => {},
      comparison: async () => undefined,
      onOpenFailure: vi.fn(),
      onRevealFailure: vi.fn(),
      access: createFileAccessFixture({
        http,
        transfers: () => ({
          readPreviewRange: async () => ({
            bytes,
            size: bytes.length,
            offset: 0,
            nextOffset: null,
            revision: 'r'
          })
        })
      }),
      preview: { onWritten: vi.fn() },
      navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
    });
    try {
      await owner.openWorkspaceFile(path, undefined, undefined, false, undefined, repositoryPath);
      expect(request.mock.calls.some(([url]) => url.includes('/symbols/prepare?'))).toBe(expected);
    } finally {
      owner.dispose();
    }
  }
);

it.each([false, true])(
  'keeps navigation per tab and cancels the inactive tab (history=%s)',
  async (history) => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    let finish!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => {
      finish = resolve;
    });
    const definition = (path: string) => ({
      definition: {
        state: 'READY',
        targets: [{ path, line: 3 }],
        references: [],
        paths: [],
        truncated: false
      }
    });
    const request = vi.fn((url: string) =>
      url.includes('symbol=pending') ? pending : Promise.resolve(definition('target.ts'))
    );
    const http = { request } as unknown as ReturnType<typeof createScopedHttpService>;
    const bytes = new TextEncoder().encode('thing');
    const range = async () => ({
      bytes,
      size: bytes.length,
      offset: 0,
      nextOffset: null,
      revision: 'r'
    });
    const owner = createWorkspaceFileWorkbenchController({
      externalTarget: () => target,
      fileWriteEnabled: () => false,
      onPopupBlocked: vi.fn(),
      target: () => target,
      page: () => undefined,
      prewarmEnabled: () => false,
      resolveRepositoryPath: () => undefined,
      reveal: async () => {},
      comparison: async () => undefined,
      onOpenFailure: vi.fn(),
      onRevealFailure: vi.fn(),
      access: createFileAccessFixture({
        http,
        transfers: () => ({ readPreviewRange: range })
      }),
      preview: { onWritten: vi.fn() },
      navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
    });
    try {
      const intent = (path: string) => ({
        kind: history ? ('HISTORY_TEXT' as const) : ('WORKTREE_TEXT' as const),
        ...target,
        path,
        repositoryPath: '',
        worktreePath: '',
        ...(history ? { commit: 'a'.repeat(40), refs: [] } : {})
      });
      if (history) await owner.openTab(intent('first.ts'));
      else await owner.openFile('first.ts');
      const first = owner.activeTabId.value!;
      if (history) await owner.openTab(intent('second.ts'));
      else await owner.openFile('second.ts');
      const second = owner.activeTabId.value!;
      owner.activateTab(first);
      await owner.navigate({ ...target, pageId: first, path: 'first.ts' }, { symbol: 'thing' });
      const firstFrame = owner.frames.value.find((frame) => frame.id === first)!;
      expect(firstFrame.navigationTargets.value).toMatchObject([{ path: 'target.ts' }]);
      owner.activateTab(second);
      const secondFrame = owner.frames.value.find((frame) => frame.id === second)!;
      const navigating = owner.navigate(
        { ...target, pageId: second, path: 'second.ts' },
        { symbol: 'pending' }
      );
      expect(secondFrame.navigationLoading.value).toBe(true);
      owner.activateTab(first);
      expect(secondFrame.navigationLoading.value).toBe(false);
      finish(definition('late.ts'));
      await navigating;
      expect(secondFrame.navigationTargets.value).toEqual([]);
      expect(firstFrame.navigationTargets.value).toMatchObject([{ path: 'target.ts' }]);
      owner.closeTabs([second]);
      expect(owner.tabList.value.map((tab) => tab.id)).toEqual([first]);
    } finally {
      owner.dispose();
    }
  }
);

it.each(['close background', 'close source', 'switch tabs'] as const)(
  'keeps file navigation owned by its source tab on %s',
  async (action) => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const ready = (...paths: { path: string; line: number }[]) => ({
      definition: { state: 'READY', targets: [], paths, truncated: false }
    });
    const pending = Promise.withResolvers<ReturnType<typeof ready>>();
    const request = vi.fn();
    const http = { request } as ReturnType<typeof createScopedHttpService>;
    const onFailure = vi.fn();
    const bytes = new TextEncoder().encode('import "./target";\n\nexport {};');
    const owner: ReturnType<typeof createWorkspaceFileWorkbenchController> =
      createWorkspaceFileWorkbenchController({
        externalTarget: () => target,
        fileWriteEnabled: () => false,
        onPopupBlocked: vi.fn(),
        target: () => target,
        page: () => undefined,
        prewarmEnabled: () => false,
        resolveRepositoryPath: () => undefined,
        reveal: async () => {},
        comparison: async () => undefined,
        onOpenFailure: vi.fn(),
        onRevealFailure: vi.fn(),
        access: createFileAccessFixture({
          http,
          transfers: () => ({
            readPreviewRange: async () => ({
              bytes,
              size: bytes.length,
              offset: 0,
              nextOffset: null,
              revision: 'r'
            })
          })
        }),
        preview: { onWritten: vi.fn() },
        navigation: {
          http,
          onFailure,
          onFileTarget: (destination, sourceId) => owner.openNavigationTarget(destination, sourceId)
        }
      });
    try {
      const fileReference = {
        reference: {
          languageId: 'ecmascript',
          extractorId: 'ecmascript-import',
          kind: 'module',
          value: './target',
          from: 8,
          to: 16
        },
        sourceContext: { text: 'import "./target";', position: 10 }
      } as const;
      const navigate = (pageId: number, path: string) =>
        owner.navigate({ ...target, pageId, path }, fileReference);
      await owner.openFile('background.ts');
      const background = owner.frames.value.find((frame) => frame.id === owner.activeTabId.value)!;
      request.mockResolvedValueOnce(
        ready({ path: 'one.ts', line: 1 }, { path: 'two.ts', line: 1 })
      );
      await navigate(background.id, 'background.ts');
      expect(background.navigationTargets.value.map(({ path }) => path)).toEqual([
        'one.ts',
        'two.ts'
      ]);

      await owner.openFile('source.ts');
      const source = owner.frames.value.find((frame) => frame.id === owner.activeTabId.value)!;
      request.mockReturnValueOnce(pending.promise);
      const navigating = navigate(source.id, 'source.ts');
      expect(source.navigationLoading.value).toBe(true);

      if (action === 'close background') {
        owner.closeTabs([background.id]);
        const loadingAfterClose = source.navigationLoading.value;
        pending.resolve(ready({ path: 'source.ts', line: 3 }));
        await navigating;
        expect(source.targetLine.value).toBe(3);
        expect(loadingAfterClose).toBe(true);
        expect(source.navigationLoading.value).toBe(false);
        expect(owner.activeTabId.value).toBe(source.id);
        expect(owner.frames.value.map(({ id }) => id)).toEqual([source.id]);
        expect(background.navigationTargets.value).toEqual([]);
      } else {
        if (action === 'close source') owner.closeTabs([source.id]);
        else owner.activateTab(background.id);
        expect(owner.activeTabId.value).toBe(background.id);
        expect(source.navigationLoading.value).toBe(false);

        request.mockResolvedValueOnce(ready({ path: 'background.ts', line: 2 }));
        await navigate(background.id, 'background.ts');
        pending.resolve(ready({ path: 'late.ts', line: 1 }));
        await navigating;
        expect(background.targetLine.value).toBe(2);
        expect(owner.activeTabId.value).toBe(background.id);
        expect(owner.tabList.value.map(({ path }) => path)).toEqual(
          action === 'close source' ? ['background.ts'] : ['background.ts', 'source.ts']
        );
      }
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
      pending.resolve(ready());
    }
  }
);

it('opens previews independently of a slow reveal and prevents its late failure from replacing the latest target', async () => {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  let rejectReveal!: (error: unknown) => void;
  const delayedReveal = new Promise<void>((_resolve, reject) => {
    rejectReveal = reject;
  });
  const reveal = vi.fn().mockReturnValueOnce(delayedReveal).mockResolvedValue(undefined);
  const onRevealFailure = vi.fn();
  const http = createScopedHttpService();
  const bytes = new TextEncoder().encode('content');
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    page: () => undefined,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal,
    comparison: async () => undefined,
    onOpenFailure: vi.fn(),
    onRevealFailure,
    access: createFileAccessFixture({
      http,
      transfers: () => ({
        readPreviewRange: async () => ({
          bytes,
          size: bytes.length,
          offset: 0,
          nextOffset: null,
          revision: 'r'
        })
      })
    }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  try {
    await owner.openFile('deep/A.ts');
    await owner.openFile('deep/B.ts');
    expect(owner.tabList.value.map((tab) => tab.path)).toEqual(['deep/A.ts', 'deep/B.ts']);
    expect(owner.activeTab.value?.path).toBe('deep/B.ts');
    rejectReveal(new Error('late reveal'));
    await nextTick();
    expect(owner.activeTab.value?.path).toBe('deep/B.ts');
    expect(onRevealFailure).not.toHaveBeenCalled();
    await owner.openFile('deep/A.ts', 6, 7);
    expect(owner.activeTab.value?.path).toBe('deep/A.ts');
    const frame = owner.frames.value.find((entry) => entry.id === owner.activeTabId.value);
    expect(frame?.targetLine.value).toBe(6);
    expect(frame?.targetColumn.value).toBe(7);
  } finally {
    owner.dispose();
  }
});

it('shows an unknown-extension tab while its bounded content read is pending', async () => {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  const bytes = new TextEncoder().encode('plain text');
  let finish!: (value: WorkspaceDirectFileRange) => void;
  const pending = new Promise<WorkspaceDirectFileRange>((resolve) => {
    finish = resolve;
  });
  const read = vi.fn(() => pending);
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => true,
    onPopupBlocked: vi.fn(),
    target: () => target,
    page: () => undefined,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    comparison: async () => undefined,
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    access: createFileAccessFixture({ http, transfers: () => ({ readPreviewRange: read }) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  try {
    const opening = owner.openFile('draft.custom');
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    expect(owner.tabList.value).toMatchObject([{ path: 'draft.custom' }]);
    expect(owner.frames.value[0]?.loading.value).toBe(true);
    finish({ bytes, size: bytes.length, offset: 0, nextOffset: null, revision: 'r' });
    await opening;
    expect(owner.frames.value[0]?.loading.value).toBe(false);
    expect(owner.frames.value[0]?.fileContent.value).toMatchObject({
      path: 'draft.custom',
      content: 'plain text'
    });
  } finally {
    owner.dispose();
  }
});

function markdownNavigationFixture(
  read: ReturnType<ReturnType<typeof createFileAccessFixture>>['readPreviewRange'],
  page?: ReturnType<Parameters<typeof createWorkspaceFileWorkbenchController>[0]['page']>
) {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    page: () => page,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    comparison: async () => undefined,
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    access: createFileAccessFixture({ http, transfers: () => ({ readPreviewRange: read }) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  return { owner, target };
}

function markdownNavigationRange(): WorkspaceDirectFileRange {
  const bytes = new TextEncoder().encode('# Report\n\n## First\n\n## Last\n');
  return { bytes, size: bytes.length, offset: 0, nextOffset: null, revision: 'r' };
}

it('uses the in-flight preview read for consecutive Markdown links and applies the last heading', async () => {
  const pending = Promise.withResolvers<WorkspaceDirectFileRange>();
  const read = vi.fn(() => pending.promise);
  const { owner } = markdownNavigationFixture(read);
  try {
    const opening = owner.openFile('report.md');
    owner.openMarkdownHeading('report.md', 'first', false, 'main');
    owner.openMarkdownHeading('report.md', 'last', false, 'main');
    expect(read).toHaveBeenCalledTimes(1);
    pending.resolve(markdownNavigationRange());
    await opening;
    expect(owner.frames.value[0]?.targetLine.value).toBe(5);
  } finally {
    owner.dispose();
  }
});

it('ignores a heading result after the tab confirms close, before the leave animation ends', async () => {
  const pending = Promise.withResolvers<WorkspaceDirectFileRange>();
  const { owner, target } = markdownNavigationFixture(() => pending.promise);
  try {
    const opening = owner.openStandalone({ ...target, path: 'report.md', heading: 'last' });
    const frame = owner.frames.value[0]!;
    owner.prepareConfirmedTabClose([frame.id]);
    pending.resolve(markdownNavigationRange());
    await opening;
    expect(frame.fileContent.value?.content).toContain('## Last');
    expect(frame.targetLine.value).toBeUndefined();
    owner.closeTabs([frame.id]);
  } finally {
    owner.dispose();
  }
});

it('can go back from a loading Markdown file without waiting for or applying its heading', async () => {
  const pending = Promise.withResolvers<WorkspaceDirectFileRange>();
  const { owner, target } = markdownNavigationFixture(async ({ path }) =>
    path === 'report.md' ? pending.promise : markdownNavigationRange()
  );
  try {
    await owner.openFile('source.md');
    const opening = owner.openStandalone({ ...target, path: 'report.md', heading: 'last' });
    const report = owner.frames.value[1]!;
    expect(owner.canGoBack.value).toBe(true);
    owner.travel(-1);
    expect(owner.activeTab.value?.path).toBe('source.md');
    pending.resolve(markdownNavigationRange());
    await opening;
    expect(report.targetLine.value).toBeUndefined();
  } finally {
    pending.resolve(markdownNavigationRange());
    owner.dispose();
  }
});

it('keeps one return step when a second heading is requested before a newly opened file loads', async () => {
  const pending = Promise.withResolvers<WorkspaceDirectFileRange>();
  const { owner, target } = markdownNavigationFixture(async ({ path }) =>
    path === 'report.md' ? pending.promise : markdownNavigationRange()
  );
  try {
    await owner.openFile('source.md');
    const opening = owner.openStandalone({ ...target, path: 'report.md', heading: 'first' });
    owner.openMarkdownHeading('report.md', 'last', false, 'main');
    pending.resolve(markdownNavigationRange());
    await opening;
    expect(owner.frames.value[1]?.targetLine.value).toBe(5);
    owner.travel(-1);
    expect(owner.activeTab.value?.path).toBe('source.md');
  } finally {
    pending.resolve(markdownNavigationRange());
    owner.dispose();
  }
});

it('abandons a pending heading when going back to a position in the same tab', async () => {
  const retry = Promise.withResolvers<WorkspaceDirectFileRange>();
  const navigateTo = vi.fn();
  const cursorPosition = vi.fn(() => ({ line: 1, column: 1 }));
  const { owner, target } = markdownNavigationFixture(
    vi.fn().mockResolvedValueOnce(markdownNavigationRange()).mockReturnValueOnce(retry.promise),
    {
      requestCloseAll: async () => true,
      captureDirtyDrafts: () => [],
      hasPendingSave: () => false,
      cursorPosition,
      navigateTo,
      focusPage: () => true
    }
  );
  try {
    await owner.openStandalone({ ...target, path: 'report.md' });
    const frame = owner.frames.value[0]!;
    owner.openMarkdownHeading('report.md', 'first', false, 'main');
    expect(frame.targetLine.value).toBe(3);
    cursorPosition.mockReturnValue({ line: 3, column: 1 });
    const reloading = owner.reloadFile(frame.id);
    owner.openMarkdownHeading('report.md', 'last', false, 'main');
    owner.travel(-1);
    await nextTick();
    expect(navigateTo).toHaveBeenLastCalledWith(frame.id, 1, 1);
    retry.resolve(markdownNavigationRange());
    await reloading;
    expect(frame.targetLine.value).toBe(1);
    expect(navigateTo).toHaveBeenLastCalledWith(frame.id, 1, 1);
  } finally {
    retry.resolve(markdownNavigationRange());
    owner.dispose();
  }
});

it.each([false, true])(
  'only retries the current Markdown heading intent (superseded=%s)',
  async (superseded) => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValue(markdownNavigationRange());
    const { owner, target } = markdownNavigationFixture(read);
    try {
      await owner.openStandalone({ ...target, path: 'report.md', heading: 'last' });
      const frame = owner.frames.value[0]!;
      expect(frame.error.value).toEqual(new Error('Unavailable'));
      if (superseded) {
        await owner.openFile('another.md');
        owner.activateTab(frame.id);
      }
      await owner.reloadFile(frame.id);
      expect(frame.error.value).toBeUndefined();
      expect(frame.targetLine.value).toBe(superseded ? undefined : 5);
    } finally {
      owner.dispose();
    }
  }
);

it.each(['WORKTREE_DIFF', 'HISTORY_DIFF'] as const)(
  'opens %s as a Diff without reading a raw preview',
  async (kind) => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const request = vi.fn();
    const http = { request } as unknown as ReturnType<typeof createScopedHttpService>;
    const owner = createWorkspaceFileWorkbenchController({
      externalTarget: () => target,
      fileWriteEnabled: () => false,
      onPopupBlocked: vi.fn(),
      target: () => target,
      page: () => undefined,
      prewarmEnabled: () => false,
      resolveRepositoryPath: () => undefined,
      reveal: async () => {},
      comparison: async () => undefined,
      onOpenFailure: vi.fn(),
      onRevealFailure: vi.fn(),
      access: createFileAccessFixture({ http, transfers: () => ({}) }),
      preview: { onWritten: vi.fn() },
      navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
    });
    try {
      await owner.openTab({
        kind,
        ...target,
        path: 'notes.md',
        repositoryPath: '',
        worktreePath: '',
        ...(kind === 'HISTORY_DIFF' ? { commit: 'b'.repeat(40) } : {})
      });
      expect(owner.tabList.value).toMatchObject([{ kind, path: 'notes.md' }]);
      expect(owner.frames.value).toEqual([]);
      expect(request).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
    }
  }
);

it('retains historical cursor location when opening and restoring a text tab', async () => {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  const bytes = new TextEncoder().encode('first\nsecond\nthird\n');
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    page: () => undefined,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    comparison: async () => undefined,
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    access: createFileAccessFixture({
      http,
      transfers: () => ({
        readPreviewRange: async () => ({
          offset: 0,
          bytes,
          size: bytes.length,
          revision: 'a'.repeat(64),
          nextOffset: null
        })
      })
    }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  try {
    await owner.openTab({
      kind: 'HISTORY_TEXT',
      ...target,
      path: 'src/history.ts',
      repositoryPath: '',
      worktreePath: '',
      commit: 'b'.repeat(40),
      targetLine: 3,
      targetColumn: 2
    });
    expect(owner.tabList.value).toMatchObject([{ targetLine: 3, targetColumn: 2 }]);
    expect(owner.frames.value[0]!.targetLine.value).toBe(3);
    expect(owner.frames.value[0]!.targetColumn.value).toBe(2);
    owner.restore(owner.snapshot());
    await vi.waitFor(() =>
      expect(owner.frames.value[0]?.fileContent.value?.content).toBe('first\nsecond\nthird\n')
    );
    expect(owner.frames.value[0]!.targetLine.value).toBe(3);
    expect(owner.frames.value[0]!.targetColumn.value).toBe(2);
  } finally {
    owner.dispose();
  }
});

it('keeps a Git media preview scoped to its linked worktree', async () => {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    page: () => undefined,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    comparison: async () => undefined,
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  try {
    await owner.openTab({
      kind: 'WORKTREE_DIFF',
      ...target,
      path: 'assets/photo.png',
      repositoryPath: '',
      worktreePath: '/repo/linked'
    });
    expect(owner.tabList.value).toMatchObject([
      { kind: 'WORKTREE_PREVIEW', worktreePath: '/repo/linked', path: 'assets/photo.png' }
    ]);
    const url = new URL(owner.frames.value[0]!.contentUrl.value!, 'http://test.local');
    expect(url.searchParams.get('worktreePath')).toBe('/repo/linked');
    expect(url.searchParams.has('repositoryPath')).toBe(false);
  } finally {
    owner.dispose();
  }
});

it.each(['WORKTREE_DIFF', 'HISTORY_TEXT'] as const)(
  'focuses a reopened %s preview and rejects invalid history sources',
  async (kind) => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const focusPage = vi.fn(() => true);
    const port = {
      requestCloseAll: async () => true,
      captureDirtyDrafts: () => [],
      hasPendingSave: () => false,
      cursorPosition: () => undefined,
      navigateTo: vi.fn(),
      focusPage
    };
    const http = createScopedHttpService();
    const owner = createWorkspaceFileWorkbenchController({
      externalTarget: () => target,
      fileWriteEnabled: () => false,
      onPopupBlocked: vi.fn(),
      target: () => target,
      page: () => port,
      prewarmEnabled: () => false,
      resolveRepositoryPath: () => undefined,
      reveal: async () => {},
      comparison: async () => undefined,
      onOpenFailure: vi.fn(),
      onRevealFailure: vi.fn(),
      access: createFileAccessFixture({
        http,
        transfers: () => ({
          readPreviewRange: async () => ({
            offset: 0,
            bytes: new Uint8Array([0]),
            size: 20,
            nextOffset: null,
            revision: 'r'
          })
        })
      }),
      preview: { onWritten: vi.fn() },
      navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
    });
    const intent = {
      kind,
      ...target,
      path: 'manual.pdf',
      repositoryPath: '',
      worktreePath: '',
      ...(kind === 'HISTORY_TEXT' ? { commit: 'b'.repeat(40), refs: ['main'] } : {})
    };
    try {
      await owner.openTab(intent);
      const tab = owner.activeTab.value!;
      focusPage.mockClear();
      await owner.openTab(intent);
      await nextTick();
      expect(owner.tabList.value).toHaveLength(1);
      expect(owner.activeTab.value?.id).toBe(tab.id);
      expect(focusPage).toHaveBeenCalledExactlyOnceWith(tab.id);
      focusPage.mockClear();
      await owner.openTab({
        kind: 'HISTORY_TEXT',
        ...target,
        path: 'other.ts',
        repositoryPath: '',
        worktreePath: ''
      });
      await nextTick();
      expect(focusPage).not.toHaveBeenCalled();
      expect(owner.tabList.value).toHaveLength(1);
    } finally {
      owner.dispose();
    }
  }
);

it.each(['WORKTREE_DIFF', 'HISTORY_TEXT'] as const)(
  'does not focus late %s data after the active tab, target, or tab lifetime changes',
  async (kind) => {
    for (const destination of ['another tab', 'another Workspace', 'closed tab'] as const) {
      let target = { nodeId: 'node', workspaceId: 'workspace' };
      const object = { url: 'blob:preview', size: 20, revision: 'r' };
      const { promise: pending, resolve: release } = Promise.withResolvers<typeof object>();
      const readObject = vi.fn(({ path }: { path: string }) =>
        path === 'A.pdf' ? pending : Promise.resolve(object)
      );
      const focusPage = vi.fn(() => true);
      const port = {
        requestCloseAll: async () => true,
        captureDirtyDrafts: () => [],
        hasPendingSave: () => false,
        cursorPosition: () => undefined,
        navigateTo: vi.fn(),
        focusPage
      };
      const http = createScopedHttpService();
      const owner = createWorkspaceFileWorkbenchController({
        externalTarget: () => target,
        fileWriteEnabled: () => false,
        onPopupBlocked: vi.fn(),
        target: () => target,
        page: () => port,
        prewarmEnabled: () => false,
        resolveRepositoryPath: () => undefined,
        reveal: async () => {},
        comparison: async () => undefined,
        onOpenFailure: vi.fn(),
        onRevealFailure: vi.fn(),
        access: createFileAccessFixture({
          http,
          transfers: () => ({ readPreviewObject: readObject })
        }),
        preview: { onWritten: vi.fn() },
        navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
      });
      const intent = (path: string) => ({
        kind,
        ...target,
        path,
        repositoryPath: '',
        worktreePath: '',
        ...(kind === 'HISTORY_TEXT' ? { commit: 'b'.repeat(40), refs: ['main'] } : {})
      });
      try {
        const opening = owner.openTab(intent('A.pdf'));
        await vi.waitFor(() => expect(readObject).toHaveBeenCalled());
        const first = owner.activeTab.value!;
        if (destination === 'another tab') await owner.openTab(intent('B.pdf'));
        else if (destination === 'another Workspace') target = { ...target, workspaceId: 'other' };
        else owner.closeTabs([first.id]);
        await nextTick();
        const active = owner.activeTabId.value;
        const calls = focusPage.mock.calls.length;
        release(object);
        await opening;
        await nextTick();
        expect(focusPage).toHaveBeenCalledTimes(calls);
        expect(owner.activeTabId.value).toBe(active);
      } finally {
        release(object);
        owner.dispose();
      }
    }
  }
);

it.each([
  ['photo.png', 'image'],
  ['diagram.svg', 'image'],
  ['manual.pdf', 'pdf'],
  ['report.docx', 'document'],
  ['table.xlsx', 'spreadsheet'],
  ['slides.pptx', 'presentation'],
  ['clip.mp4', 'video'],
  ['sound.mp3', 'audio']
] as const)(
  'opens Git %s in its %s format using the correct preview source',
  async (path, kind) => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const commit = 'b'.repeat(40);
    const http = createScopedHttpService();
    const native = kind === 'image' || kind === 'video' || kind === 'audio';
    for (const history of [false, true]) {
      const readPreviewObject = vi.fn().mockResolvedValue({
        size: 20,
        revision: 'revision',
        url: 'blob:git-preview'
      });
      const fetchContent = vi.fn(
        async () =>
          new Response(null, { status: 206, headers: { 'content-range': 'bytes 0-0/20' } })
      );
      const owner = createWorkspaceFileWorkbenchController({
        externalTarget: () => target,
        fileWriteEnabled: () => false,
        onPopupBlocked: vi.fn(),
        target: () => target,
        page: () => undefined,
        prewarmEnabled: () => false,
        resolveRepositoryPath: (repositoryPath) => repositoryPath,
        reveal: async () => {},
        comparison: async () => undefined,
        onOpenFailure: vi.fn(),
        onRevealFailure: vi.fn(),
        access: createFileAccessFixture({
          http,
          fetchContent,
          transfers: () => ({ readPreviewObject })
        }),
        preview: { onWritten: vi.fn() },
        navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
      });
      try {
        const params = new URLSearchParams({
          standaloneFile: '1',
          fileTabKind: history ? 'HISTORY_DIFF' : 'WORKTREE_DIFF',
          ...target,
          path,
          repositoryPath: 'packages/media',
          gitFile: '1',
          worktreePath: '',
          ...(history ? { commit, refs: 'refs/heads/main' } : {})
        });
        const intent = standaloneFileOpenIntent(`/console?${params}`)?.tab;
        expect(intent).toBeDefined();
        await owner.openTab(intent!);
        const frame = owner.frames.value[0]!;
        expect(owner.tabList.value).toMatchObject([
          {
            kind: history ? 'HISTORY_TEXT' : 'WORKTREE_PREVIEW',
            path,
            repositoryPath: 'packages/media',
            ...(history ? { commit } : { gitFile: true })
          }
        ]);
        expect(
          filePreviewKind(frame.fileContent.value!.path, frame.fileContent.value!.encoding)
        ).toBe(kind);
        expect(frame.loading.value).toBe(false);
        if (!native) {
          expect(frame.contentUrl.value).toBe('blob:git-preview');
          expect(readPreviewObject).toHaveBeenCalledExactlyOnceWith(
            {
              ...target,
              path,
              ...(history
                ? {
                    history: { commit, repositoryPath: 'packages/media', refs: ['refs/heads/main'] }
                  }
                : { repositoryPath: 'packages/media' })
            },
            expect.any(AbortSignal)
          );
          expect(fetchContent).not.toHaveBeenCalled();
          continue;
        }
        expect(readPreviewObject).not.toHaveBeenCalled();
        const url = new URL(frame.contentUrl.value!, 'http://test.local');
        expect(url.pathname).toBe(
          `/api/workspaces/workspace${history ? `/git/commits/${commit}` : ''}/files/content`
        );
        expect(url.searchParams.get('repositoryPath')).toBe('packages/media');
        expect(url.searchParams.get('path')).toBe(path);
        if (history) expect(url.searchParams.getAll('refs')).toEqual(['refs/heads/main']);
        if (history && path === 'photo.png') {
          const cached = owner.snapshot();
          owner.restore(cached);
          await vi.waitFor(() =>
            expect(owner.frames.value[0]?.contentUrl.value).toBe(url.pathname + url.search)
          );
          expect(owner.tabList.value).toHaveLength(1);
        }
      } finally {
        owner.dispose();
      }
    }
  }
);
import { createScopedHttpService } from '../../src/service/scoped-http-service.js';
import { createWorkspaceFileWorkbenchController } from '../../src/service/workspace-file-workbench-controller.js';
import type { WorkspaceFileOpenIntent } from '../../src/util/workspace-file-tab.js';

function createQuotePaneWorkbench(
  comparison: Parameters<
    typeof createWorkspaceFileWorkbenchController
  >[0]['comparison'] = async () => undefined
) {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  const http = createScopedHttpService();
  const bytes = new TextEncoder().encode('const value = 1;\n');
  const read = async () => ({
    bytes,
    size: bytes.length,
    offset: 0,
    nextOffset: null,
    revision: 'revision-1'
  });
  return createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    page: () => undefined,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison,
    access: createFileAccessFixture({
      http,
      transfers: () => ({ readPreviewRange: read })
    }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
}

it('keeps one tab per file across media and source opens and releases them on reset', async () => {
  const owner = createQuotePaneWorkbench();
  try {
    await owner.openFile('notes.ts');
    const first = owner.activeTab.value;
    await owner.openFile('chart.png');
    await owner.openFile('movie.mp4');
    await owner.openFile('notes.ts');
    expect(owner.tabList.value).toHaveLength(3);
    expect(owner.activeTab.value?.id).toBe(first?.id);
    owner.reset();
    expect(owner.tabList.value).toHaveLength(0);
  } finally {
    owner.dispose();
  }
});

it('defaults ordinary opens to main and updates the same tab from Aside without pane leakage', async () => {
  const owner = createQuotePaneWorkbench();
  try {
    await owner.openFile('src/main.ts');
    const mainId = owner.activeTabId.value!;
    expect(owner.activeTab.value?.quotePane).toBe('main');

    await owner.openFile('src/aside.ts', undefined, undefined, 'aside');
    const asideId = owner.activeTabId.value!;
    expect(owner.activeTab.value?.quotePane).toBe('aside');
    await owner.openFile('src/aside.ts', undefined, undefined, 'aside');
    expect(owner.activeTab.value).toMatchObject({ id: asideId, quotePane: 'aside' });

    await owner.openFile('src/main.ts', undefined, undefined, 'aside');
    expect(owner.activeTab.value).toMatchObject({ id: mainId, quotePane: 'aside' });
    await owner.openFile('src/main.ts');
    expect(owner.activeTab.value).toMatchObject({ id: mainId, quotePane: 'main' });

    owner.activateTab(asideId);
    expect(owner.activeTab.value?.quotePane).toBe('aside');
    owner.activateTab(mainId);
    expect(owner.activeTab.value?.quotePane).toBe('main');
  } finally {
    owner.dispose();
  }
});

it('retains Aside ownership on a tool-change diff returned by comparison', async () => {
  const intent: WorkspaceFileOpenIntent = {
    kind: 'TOOL_CHANGE_DIFF',
    nodeId: 'node',
    workspaceId: 'workspace',
    path: 'src/main.ts',
    repositoryPath: '',
    worktreePath: '',
    paths: ['src/main.ts'],
    toolChange: {
      scope: 'SESSION',
      sessionId: 'session-1',
      changeId: 'change-1',
      diff: {
        status: 'available',
        source: 'TOOL_CHANGE',
        resourceRef: '22222222-2222-4222-8222-222222222222',
        format: 'unified-diff',
        byteSize: 32,
        sha256: 'a'.repeat(64)
      }
    }
  };
  const comparison = vi.fn(async () => intent);
  const owner = createQuotePaneWorkbench(comparison);
  try {
    await owner.openComparison('src/main.ts', undefined, undefined, 'aside');
    expect(comparison).toHaveBeenCalledWith('src/main.ts');
    expect(owner.activeTab.value).toMatchObject({ kind: 'TOOL_CHANGE_DIFF', quotePane: 'aside' });
  } finally {
    owner.dispose();
  }
});

it('uses one navigation entry for same-page positions and cross-file targets', async () => {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  const http = createScopedHttpService();
  const navigateTo = vi.fn();
  const port = {
    requestCloseAll: vi.fn(async () => true),
    captureDirtyDrafts: () => [],
    hasPendingSave: () => false,
    cursorPosition: () => undefined,
    navigateTo,
    focusPage: () => true
  };
  const owner = createWorkspaceFileWorkbenchController({
    target: () => target,
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => port,
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFailure: vi.fn(), onFileTarget: vi.fn() }
  });
  try {
    await owner.openFile('same.ts');
    const id = owner.activeTab.value!.id;
    owner.openNavigationTarget({ source: 'DEFINITION', path: 'same.ts', line: 10, column: 3 }, id);
    expect(navigateTo).toHaveBeenCalledWith(id, 10, 3);
    owner.openNavigationTarget({ source: 'REFERENCE', path: 'other.ts', line: 7, column: 2 }, id);
    await vi.waitFor(() =>
      expect(owner.activeTab.value).toMatchObject({
        path: 'other.ts',
        targetLine: 7,
        targetColumn: 2
      })
    );
    expect(navigateTo).toHaveBeenCalledOnce();
  } finally {
    owner.dispose();
  }
});

it('owns external file, Git and HTML window intents with live target and write capability', () => {
  let target = { nodeId: 'node-a', workspaceId: 'workspace-a' };
  let writable = false;
  const blocked = vi.fn();
  const windows: Array<{
    location: { replace: ReturnType<typeof vi.fn> };
    focus: ReturnType<typeof vi.fn>;
    closed: boolean;
    opener: null;
    dispatchEvent: () => boolean;
  }> = [];
  const open = vi.fn(() => {
    const popup = {
      location: { replace: vi.fn() },
      focus: vi.fn(),
      closed: false,
      opener: null,
      dispatchEvent: () => true
    };
    windows.push(popup);
    return popup;
  });
  vi.stubGlobal('window', { open, matchMedia: () => ({ matches: false }) });
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    target: () => target,
    externalTarget: () => target,
    fileWriteEnabled: () => writable,
    onPopupBlocked: blocked,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => undefined,
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFailure: vi.fn(), onFileTarget: vi.fn() }
  });
  try {
    owner.openExternal('first.ts', 4, 2);
    const first = new URL(windows[0]!.location.replace.mock.calls[0]![0], 'http://localhost');
    expect(first.searchParams.get('workspaceId')).toBe('workspace-a');
    expect(first.searchParams.has('write')).toBe(false);
    target = { nodeId: 'node-b', workspaceId: 'workspace-b' };
    writable = true;
    owner.openExternal('editable.ts');
    const editable = new URL(windows[0]!.location.replace.mock.calls[1]![0], 'http://localhost');
    expect(editable.searchParams.get('workspaceId')).toBe('workspace-b');
    expect(editable.searchParams.get('write')).toBe('1');
    owner.openDiffExternal({
      kind: 'HISTORY_DIFF',
      ...target,
      path: 'new.ts',
      repositoryPath: 'sub',
      worktreePath: '',
      commit: 'abc',
      refs: ['main'],
      paths: ['new.ts', 'next.ts']
    });
    const diff = new URL(windows[0]!.location.replace.mock.calls[2]![0], 'http://localhost');
    expect(diff.searchParams.get('workspaceId')).toBe('workspace-b');
    expect(diff.searchParams.has('write')).toBe(false);
    expect(diff.searchParams.getAll('paths')).toEqual(['new.ts', 'next.ts']);
    expect(diff.searchParams.getAll('refs')).toEqual(['main']);
    owner.openHtmlExternal('index.html');
    owner.openHtmlExternal('other.html');
    expect(open).toHaveBeenCalledTimes(3);
    expect(blocked).not.toHaveBeenCalled();
  } finally {
    owner.dispose();
    vi.unstubAllGlobals();
  }
});
import type { ScopedHttpService } from '../../src/service/scoped-http-service.js';

it.each(['new open', 'new snapshot', 'closed tab'] as const)(
  'keeps restoration scoped when a %s arrives while a read is pending',
  async (change) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested: string[] = [];
    const request = vi.fn(async (url: string) => {
      const path = new URL(url, 'http://test.local').searchParams.get('path') ?? '';
      requested.push(path);
      if (path === 'first.html') await held;
      return {
        file: {
          path,
          encoding: 'utf-8',
          content: path,
          size: 10,
          nextOffset: null,
          revision: 'a'.repeat(64)
        }
      };
    });
    const http = { request } as unknown as ScopedHttpService;
    const focusPage = vi.fn(() => true);
    const port = {
      requestCloseAll: async () => true,
      captureDirtyDrafts: () => [],
      hasPendingSave: () => false,
      cursorPosition: () => undefined,
      navigateTo: vi.fn(),
      focusPage
    };
    const owner = createWorkspaceFileWorkbenchController({
      externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
      fileWriteEnabled: () => false,
      onPopupBlocked: () => {},
      target: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
      prewarmEnabled: () => false,
      resolveRepositoryPath: () => undefined,
      reveal: async () => {},
      onOpenFailure: vi.fn(),
      onRevealFailure: vi.fn(),
      comparison: async () => undefined,
      page: () => port,
      access: createFileAccessFixture({ http, transfers: () => ({}) }),
      preview: { onWritten: vi.fn() },
      navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
    });
    const tabs = createWorkspaceFileTabService();
    for (const path of ['first.html', 'second.ts', 'third.ts'])
      tabs.open({
        kind: 'WORKTREE_TEXT',
        nodeId: 'node',
        workspaceId: 'workspace',
        path,
        repositoryPath: '',
        worktreePath: ''
      });
    owner.restore({ fileTabs: tabs.snapshot(), dirtyTextDrafts: [] });
    try {
      await vi.waitFor(() => expect(requested).toContain('first.html'));
      if (change === 'new open') {
        expect(owner.suspendForHtml()).toBe(true);
        await owner.openFile('latest.ts');
      } else if (change === 'closed tab')
        owner.closeTabs([owner.tabList.value.find((tab) => tab.path === 'third.ts')!.id]);
      else {
        const replacement = createWorkspaceFileTabService();
        replacement.open({
          kind: 'WORKTREE_TEXT',
          nodeId: 'node',
          workspaceId: 'workspace',
          path: 'new.ts',
          repositoryPath: '',
          worktreePath: ''
        });
        owner.restore({ fileTabs: replacement.snapshot(), dirtyTextDrafts: [] });
      }
      release();
      await vi.waitFor(() =>
        expect(requested).toContain(change === 'new snapshot' ? 'new.ts' : 'second.ts')
      );
      if (change === 'new open') {
        await vi.waitFor(() => expect(requested).toContain('third.ts'));
        expect(owner.activeTab.value?.path).toBe('latest.ts');
        expect(focusPage).toHaveBeenCalledTimes(1);
      } else if (change === 'closed tab') {
        await nextTick();
        expect(requested).not.toContain('third.ts');
        expect(owner.tabList.value.map((tab) => tab.path)).toEqual(['first.html', 'second.ts']);
      } else {
        await nextTick();
        expect(requested).not.toContain('second.ts');
        expect(owner.tabList.value.map((tab) => tab.path)).toEqual(['new.ts']);
      }
    } finally {
      release();
      owner.dispose();
    }
  }
);

it('owns file navigation independently of tool visibility and removes closed locations', async () => {
  const page = {
    requestCloseAll: async () => true,
    captureDirtyDrafts: () => [],
    hasPendingSave: () => false,
    cursorPosition: () => ({ line: 2, column: 3 }),
    navigateTo: vi.fn(),
    focusPage: vi.fn(() => true)
  };
  const http = createScopedHttpService();
  const workbench = createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => false,
    onPopupBlocked: () => {},
    target: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => page,
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: () => {} },
    navigation: { http, onFailure: () => {}, onFileTarget: () => {} }
  });
  const intent = {
    kind: 'WORKTREE_DIFF' as const,
    nodeId: 'node',
    workspaceId: 'workspace',
    repositoryPath: '',
    worktreePath: ''
  };
  await workbench.openTab({ ...intent, path: 'a.ts' });
  const first = workbench.activeTab.value!;
  await workbench.openTab({ ...intent, path: 'b.ts', targetLine: 8 });
  const second = workbench.activeTab.value!;
  expect(workbench.canGoBack.value).toBe(true);
  workbench.travel(-1);
  await nextTick();
  expect(workbench.activeTabId.value).toBe(first.id);
  expect(page.navigateTo).toHaveBeenCalledWith(first.id, 2, 3);
  workbench.closeTabs([second.id]);
  expect(workbench.canGoForward.value).toBe(false);
});

it('releases an in-flight preview when its confirmed tab closes', async () => {
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const pending = new Promise<WorkspaceDirectFileRange>((resolve) => {
    finish = () =>
      resolve({ bytes: new Uint8Array(), size: 0, offset: 0, nextOffset: null, revision: 'r' });
  });
  const readPreviewRange = vi.fn(
    (
      ...args: Parameters<
        ReturnType<ReturnType<typeof createFileAccessFixture>>['readPreviewRange']
      >
    ) => {
      signal = args[3];
      return pending;
    }
  );
  const http = createScopedHttpService();
  const workbench = createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => false,
    onPopupBlocked: () => {},
    target: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => undefined,
    access: createFileAccessFixture({ http, transfers: () => ({ readPreviewRange }) }),
    preview: { onWritten: () => {} },
    navigation: { http, onFailure: () => {}, onFileTarget: () => {} }
  });
  const target = { nodeId: 'n', workspaceId: 'w', path: 'a.txt' };
  const opening = workbench.openFile(target.path);
  const tab = workbench.activeTab.value!;
  expect(signal?.aborted).toBe(false);
  workbench.closeTabs([tab.id]);
  expect(signal?.aborted).toBe(true);
  expect(workbench.tabList.value).toEqual([]);
  finish();
  await opening;
  expect(workbench.frames.value).toEqual([]);
});

it('does not deliver deferred navigation to a replacement page or tab', async () => {
  const makePage = () => ({
    cursorPosition: () => ({ line: 1, column: 1 }),
    navigateTo: vi.fn(),
    focusPage: vi.fn(() => true),
    requestCloseAll: async () => true,
    captureDirtyDrafts: () => [],
    hasPendingSave: () => false
  });
  const oldPage = makePage();
  const newPage = makePage();
  let page = oldPage;
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => false,
    onPopupBlocked: () => {},
    target: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => page,
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: () => {} },
    navigation: { http, onFailure: () => {}, onFileTarget: () => {} }
  });
  const intent = {
    kind: 'WORKTREE_DIFF' as const,
    nodeId: 'node',
    workspaceId: 'workspace',
    repositoryPath: '',
    worktreePath: ''
  };
  await owner.openTab({ ...intent, path: 'a' });
  await owner.openTab({ ...intent, path: 'b' });
  owner.travel(-1);
  page = newPage;
  await nextTick();
  expect(oldPage.navigateTo).not.toHaveBeenCalled();
  expect(newPage.navigateTo).not.toHaveBeenCalled();
});

it('does not reopen an old comparison after a newer file intent', async () => {
  let finish!: (
    value: import('../../src/util/workspace-file-tab.js').WorkspaceFileOpenIntent
  ) => void;
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => false,
    onPopupBlocked: () => {},
    target: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    page: () => undefined,
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: () => {} },
    navigation: { http, onFailure: () => {}, onFileTarget: () => {} }
  });
  const intent = {
    kind: 'WORKTREE_DIFF' as const,
    nodeId: 'node',
    workspaceId: 'workspace',
    repositoryPath: '',
    worktreePath: '',
    path: 'old.ts'
  };
  const pending = owner.openComparison('old.ts');
  await owner.openTab({ ...intent, path: 'new.ts' });
  finish(intent);
  await pending;
  expect(owner.tabList.value.map((tab) => tab.path)).toEqual(['new.ts']);
});

it('restarts a retained comparison after interrupted close and ignores the old result', async () => {
  const previous = Promise.withResolvers<WorkspaceFileOpenIntent>();
  const restarted = Promise.withResolvers<WorkspaceFileOpenIntent>();
  const comparison = vi
    .fn()
    .mockReturnValueOnce(previous.promise)
    .mockReturnValueOnce(restarted.promise);
  const owner = createQuotePaneWorkbench(comparison);
  const intent = {
    kind: 'WORKTREE_DIFF' as const,
    nodeId: 'node',
    workspaceId: 'workspace',
    repositoryPath: '',
    worktreePath: '',
    path: 'src/main.ts'
  };
  try {
    const opening = owner.openComparison(intent.path, undefined, undefined, 'aside');
    const pending = owner.pendingComparison.value!;
    const resume = owner.prepareConfirmedTabClose([pending.tab.id]);
    resume();
    expect(comparison.mock.calls).toEqual([[intent.path], [intent.path]]);
    expect(owner.pendingComparison.value?.tab).toBe(pending.tab);

    previous.resolve({ ...intent, path: 'stale.ts' });
    await opening;
    expect(owner.pendingComparison.value?.tab).toBe(pending.tab);
    expect(owner.tabList.value).toEqual([]);

    restarted.resolve(intent);
    await vi.waitFor(() => expect(owner.pendingComparison.value).toBeUndefined());
    expect(owner.activeTab.value).toMatchObject({ ...intent, quotePane: 'aside' });
  } finally {
    owner.dispose();
  }
});

it.each(['completed', 'superseded'] as const)(
  'does not restore a comparison after a %s close',
  async (outcome) => {
    const previous = Promise.withResolvers<undefined>();
    const replacement = Promise.withResolvers<undefined>();
    const comparison = vi
      .fn()
      .mockReturnValueOnce(previous.promise)
      .mockReturnValueOnce(replacement.promise);
    const owner = createQuotePaneWorkbench(comparison);
    try {
      const opening = owner.openComparison('old.ts');
      const id = owner.pendingComparison.value!.tab.id;
      const resume = owner.prepareConfirmedTabClose([id]);
      if (outcome === 'completed') owner.closeTabs([id]);
      const newer = outcome === 'superseded' ? owner.openComparison('new.ts') : undefined;
      const pending = owner.pendingComparison.value;
      resume();
      previous.resolve(undefined);
      await opening;
      expect(owner.pendingComparison.value).toBe(pending);
      expect(owner.tabList.value).toEqual([]);
      expect(comparison.mock.calls).toEqual(
        outcome === 'completed' ? [['old.ts']] : [['old.ts'], ['new.ts']]
      );
      replacement.resolve(undefined);
      await newer;
    } finally {
      owner.dispose();
    }
  }
);

it('keeps a failed comparison manually retryable after an interrupted close', async () => {
  const comparison = vi
    .fn()
    .mockRejectedValueOnce(new Error('Changes unavailable'))
    .mockResolvedValueOnce(undefined);
  const owner = createQuotePaneWorkbench(comparison);
  try {
    await owner.openComparison('src/main.ts');
    const pending = owner.pendingComparison.value!;
    const resume = owner.prepareConfirmedTabClose([pending.tab.id]);
    pending.error!.retry();
    expect(comparison).toHaveBeenCalledOnce();

    resume();
    expect(owner.pendingComparison.value).toBe(pending);
    expect(comparison).toHaveBeenCalledOnce();

    pending.error!.retry();
    await vi.waitFor(() => expect(owner.pendingComparison.value).toBeUndefined());
    expect(comparison).toHaveBeenCalledTimes(2);
    expect(owner.activeTab.value?.path).toBe('src/main.ts');
  } finally {
    owner.dispose();
  }
});

it('restarts a pending comparison retry after an interrupted close', async () => {
  const retry = Promise.withResolvers<undefined>();
  const restarted = Promise.withResolvers<undefined>();
  const failure = new Error('Changes unavailable');
  const comparison = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockReturnValueOnce(retry.promise)
    .mockReturnValueOnce(restarted.promise);
  const owner = createQuotePaneWorkbench(comparison);
  try {
    await owner.openComparison('src/main.ts');
    owner.pendingComparison.value!.error!.retry();
    const pending = owner.pendingComparison.value!;
    expect(pending.retrying).toBe(true);

    const resume = owner.prepareConfirmedTabClose([pending.tab.id]);
    resume();
    expect(comparison).toHaveBeenCalledTimes(3);
    retry.reject(new Error('Stale retry failure'));
    await retry.promise.catch(() => undefined);
    expect(owner.pendingComparison.value).toBe(pending);
    expect(owner.pendingComparison.value?.error?.cause).toBe(failure);

    restarted.resolve(undefined);
    await vi.waitFor(() => expect(owner.pendingComparison.value).toBeUndefined());
    expect(owner.activeTab.value?.path).toBe('src/main.ts');
  } finally {
    owner.dispose();
  }
});

it.each(['target', 'failure'] as const)(
  'ignores a late navigation %s after suspending for HTML',
  async (outcome) => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    const request = vi.fn(
      () =>
        new Promise<unknown>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        })
    );
    const http = { request } as unknown as ScopedHttpService;
    const onFileTarget =
      vi.fn<
        Parameters<typeof createWorkspaceFileWorkbenchController>[0]['navigation']['onFileTarget']
      >();
    const onFailure = vi.fn();
    const bytes = new TextEncoder().encode('import "./late"');
    const owner = createWorkspaceFileWorkbenchController({
      externalTarget: () => target,
      fileWriteEnabled: () => false,
      onPopupBlocked: vi.fn(),
      target: () => target,
      page: () => undefined,
      prewarmEnabled: () => false,
      resolveRepositoryPath: () => undefined,
      reveal: async () => {},
      comparison: async () => undefined,
      onOpenFailure: vi.fn(),
      onRevealFailure: vi.fn(),
      access: createFileAccessFixture({
        http,
        transfers: () => ({
          readPreviewRange: async () => ({
            bytes,
            size: bytes.length,
            offset: 0,
            nextOffset: null,
            revision: 'r'
          })
        })
      }),
      preview: { onWritten: vi.fn() },
      navigation: { http, onFileTarget, onFailure }
    });
    onFileTarget.mockImplementation((location, pageId) => {
      void owner.openNavigationTarget(location, pageId);
    });
    try {
      await owner.openFile('main.ts');
      const frame = owner.frames.value[0]!;
      const pending = owner.navigate(
        { ...target, pageId: frame.id, path: 'main.ts' },
        {
          reference: {
            languageId: 'ecmascript',
            extractorId: 'ecmascript-import',
            kind: 'module',
            value: './late',
            from: 0,
            to: 15
          },
          sourceContext: { text: 'import "./late"', position: 10 }
        }
      );
      expect(frame.navigationLoading.value).toBe(true);
      expect(owner.suspendForHtml()).toBe(true);
      if (outcome === 'failure') fail(new Error('late navigation failure'));
      else
        finish({
          definition: {
            state: 'READY',
            targets: [],
            references: [],
            paths: [{ path: 'late.ts', line: 1 }],
            truncated: false
          }
        });
      await pending;
      expect(owner.suspended.value).toBe(true);
      expect(frame.navigationLoading.value).toBe(false);
      expect(owner.tabList.value.map((tab) => tab.path)).toEqual(['main.ts']);
      expect(onFileTarget).not.toHaveBeenCalled();
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
    }
  }
);

it('captures dirty drafts and cursor when suspending, but refuses while saving', () => {
  let saving = true;
  let identity = '';
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => false,
    onPopupBlocked: () => {},
    target: () => ({ nodeId: 'n', workspaceId: 'w' }),
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => ({
      cursorPosition: () => ({ line: 9, column: 4 }),
      navigateTo: vi.fn(),
      focusPage: vi.fn(() => true),
      requestCloseAll: async () => true,
      captureDirtyDrafts: () => [
        { tabIdentity: identity, path: 'a.ts', content: 'draft', expectedRevision: 'r1' }
      ],
      hasPendingSave: () => saving
    }),
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  const fixtureTabs = createWorkspaceFileTabService();
  const tab = fixtureTabs.open({
    kind: 'WORKTREE_TEXT',
    nodeId: 'n',
    workspaceId: 'w',
    path: 'a.ts',
    repositoryPath: '',
    worktreePath: ''
  });
  identity = tab.identity;
  owner.restore({ fileTabs: fixtureTabs.snapshot(), dirtyTextDrafts: [] });
  expect(owner.suspendForHtml()).toBe(false);
  expect(owner.suspended.value).toBe(false);
  saving = false;
  expect(owner.suspendForHtml()).toBe(true);
  expect(owner.hasSuspendedDrafts()).toBe(true);
  expect(owner.snapshot().dirtyTextDrafts).toEqual([
    { tabIdentity: identity, path: 'a.ts', content: 'draft', expectedRevision: 'r1' }
  ]);
  expect(owner.snapshot().fileTabs.tabs[0]).toMatchObject({ targetLine: 9, targetColumn: 4 });
  owner.closeTabs([tab.id]);
  expect(owner.snapshot().dirtyTextDrafts).toEqual([]);
  expect(owner.hasSuspendedDrafts()).toBe(false);
});

it('keeps full reset semantics for target switches and explicit reset', async () => {
  const target = ref({ nodeId: 'n', workspaceId: 'a' });
  const http = createScopedHttpService();
  let identity = '';
  let path = 'a.ts';
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target.value,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target.value,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => ({
      requestCloseAll: async () => true,
      captureDirtyDrafts: () => [
        { tabIdentity: identity, path, content: 'unsaved', expectedRevision: 'r1' }
      ],
      hasPendingSave: () => false,
      cursorPosition: () => undefined,
      navigateTo: vi.fn(),
      focusPage: vi.fn(() => true)
    }),
    access: createFileAccessFixture({
      http,
      transfers: () => ({
        readPreviewRange: async () => ({
          bytes: new TextEncoder().encode('text'),
          size: 4,
          offset: 0,
          nextOffset: null,
          revision: 'r1'
        })
      })
    }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() },
    lifecycle: {
      ready: () => true,
      workspaceKind: () => 'GIT_WORKSPACE',
      isReloadingForUpdate: () => false,
      bootstrap: {
        authenticated: () => true,
        hasNodes: () => true,
        manifestLoading: () => false,
        selectWorkspace: async () => true,
        captureRoute: vi.fn()
      }
    }
  });

  try {
    await owner.openFile(path);
    identity = owner.activeTab.value!.identity;
    expect(owner.suspendForHtml()).toBe(true);
    expect(owner.hasSuspendedDrafts()).toBe(true);

    const stale = owner.snapshot();
    target.value = { nodeId: 'n', workspaceId: 'b' };
    await nextTick();
    expect(owner.tabList.value).toEqual([]);
    owner.restore(stale);
    expect(owner.tabList.value).toEqual([]);
    expect(owner.frames.value).toEqual([]);
    expect(owner.suspended.value).toBe(false);
    expect(owner.hasDraft(identity)).toBe(false);

    path = 'b.ts';
    await owner.openFile(path);
    identity = owner.activeTab.value!.identity;
    expect(owner.suspendForHtml()).toBe(true);
    expect(owner.hasSuspendedDrafts()).toBe(true);
    owner.reset();
    expect(owner.tabList.value).toEqual([]);
    expect(owner.frames.value).toEqual([]);
    expect(owner.suspended.value).toBe(false);
    expect(owner.hasDraft(identity)).toBe(false);
  } finally {
    owner.dispose();
  }
});

it('aborts a pending preview read on dispose and ignores its late result', async () => {
  const target = { nodeId: 'n', workspaceId: 'w' };
  let finishRead!: (value: WorkspaceDirectFileRange) => void;
  let readSignal: AbortSignal | undefined;
  const pendingRead = new Promise<WorkspaceDirectFileRange>((resolve) => {
    finishRead = resolve;
  });
  const readPreviewRange = vi.fn(
    (
      ...args: Parameters<
        ReturnType<ReturnType<typeof createFileAccessFixture>>['readPreviewRange']
      >
    ): Promise<WorkspaceDirectFileRange> => {
      readSignal = args[3];
      return pendingRead;
    }
  );
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => undefined,
    access: createFileAccessFixture({ http, transfers: () => ({ readPreviewRange }) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  let disposed = false;

  try {
    const opening = owner.openFile('pending.ts');
    await vi.waitFor(() => expect(readSignal).toBeDefined());
    const frame = owner.frames.value[0]!;
    owner.dispose();
    disposed = true;
    expect(readSignal?.aborted).toBe(true);

    finishRead({
      bytes: new Uint8Array([108, 97, 116, 101]),
      size: 4,
      offset: 0,
      nextOffset: null,
      revision: 'r1'
    });
    await opening;
    expect(frame.fileContent.value?.content).toBe('');
    expect(frame.loading.value).toBe(false);
  } finally {
    if (!disposed) owner.dispose();
  }
});

it('resumes a retained private file on interrupted close without accepting the old read', async () => {
  const target = { nodeId: 'n', workspaceId: 'w' };
  const validation = Promise.withResolvers<unknown>();
  const validated = { file: { encoding: 'utf-8', content: 'p', size: 1, nextOffset: null } };
  const request = vi.fn().mockReturnValueOnce(validation.promise).mockResolvedValue(validated);
  const http = { request } as unknown as ReturnType<typeof createScopedHttpService>;
  const readPreviewRange = vi.fn(async () => ({
    bytes: new TextEncoder().encode('private text'),
    size: 12,
    offset: 0,
    nextOffset: null,
    revision: 'r1'
  }));
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => undefined,
    access: createFileAccessFixture({ http, transfers: () => ({ readPreviewRange }) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  try {
    const opening = owner.openFile('.mar/temp-files/run/pending.ts');
    const frame = owner.frames.value[0]!;
    const resume = owner.prepareConfirmedTabClose([frame.id]);
    validation.resolve(validated);
    await opening;
    expect(frame.loading.value).toBe(true);
    expect(readPreviewRange).not.toHaveBeenCalled();
    resume();
    await vi.waitFor(() => expect(frame.fileContent.value?.content).toBe('private text'));
    expect(owner.activeTabId.value).toBe(frame.id);
    expect(request).toHaveBeenCalledTimes(2);
    expect(readPreviewRange).toHaveBeenCalledTimes(1);
  } finally {
    owner.dispose();
  }
});

it('commits confirmed closure of an unmounted dirty tab without retaining its draft', () => {
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => false,
    onPopupBlocked: () => {},
    target: () => undefined,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => undefined,
    access: createFileAccessFixture({ http, transfers: () => ({}) }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  const fixtureTabs = createWorkspaceFileTabService();
  const tab = fixtureTabs.open({
    kind: 'WORKTREE_TEXT',
    nodeId: 'n',
    workspaceId: 'w',
    path: 'a.ts',
    repositoryPath: '',
    worktreePath: ''
  });
  owner.restore({
    fileTabs: fixtureTabs.snapshot(),
    dirtyTextDrafts: [
      { tabIdentity: tab.identity, path: 'a.ts', content: 'draft', expectedRevision: 'r' }
    ],
    fileWindowSuspended: true
  });
  expect(owner.hasSuspendedDrafts()).toBe(true);
  owner.closeTabs([tab.id]);
  expect(owner.snapshot().dirtyTextDrafts).toEqual([]);
  expect(owner.snapshot().fileTabs.tabs).toEqual([]);
  expect(owner.hasSuspendedDrafts()).toBe(false);
});

it('restores before the page mounts and delivers only the latest ordinary open focus on registration', async () => {
  let ready = false;
  let port: import('../../src/model/workspace-file-workbench.js').WorkspaceFilePagePort | undefined;
  const http = createScopedHttpService();
  const owner = createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => false,
    onPopupBlocked: () => {},
    target: () => (ready ? { nodeId: 'n', workspaceId: 'w' } : undefined),
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison: async () => undefined,
    page: () => port,
    access: createFileAccessFixture({
      http,
      transfers: () => ({
        readPreviewRange: async () => ({
          revision: 'r',
          size: 0,
          offset: 0,
          bytes: new Uint8Array(),
          nextOffset: null
        })
      })
    }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
  const fixtureTabs = createWorkspaceFileTabService();
  const tab = fixtureTabs.open({
    kind: 'WORKTREE_TEXT',
    nodeId: 'n',
    workspaceId: 'w',
    path: 'draft.ts',
    repositoryPath: '',
    worktreePath: ''
  });
  const snapshot = {
    fileTabs: fixtureTabs.snapshot(),
    dirtyTextDrafts: [
      { tabIdentity: tab.identity, path: tab.path, content: 'dirty', expectedRevision: 'r' }
    ]
  };
  owner.restore(snapshot);
  await nextTick();
  expect(owner.snapshot().dirtyTextDrafts).toEqual(snapshot.dirtyTextDrafts);
  ready = true;
  owner.resumeRestoration();
  await owner.openFile('first.ts');
  await owner.openFile('latest.ts');
  await nextTick();
  const active = owner.activeTab.value;
  const focusPage = vi.fn(() => true);
  port = {
    requestCloseAll: async () => true,
    captureDirtyDrafts: () => [],
    hasPendingSave: () => false,
    cursorPosition: () => undefined,
    navigateTo: vi.fn(),
    focusPage
  };
  owner.pageReady();
  owner.pageReady();
  expect(active?.path).toBe('latest.ts');
  expect(focusPage).toHaveBeenCalledTimes(1);
  expect(focusPage).toHaveBeenCalledWith(active!.id);
  expect(owner.snapshot().dirtyTextDrafts).toEqual(snapshot.dirtyTextDrafts);
  owner.dispose();
});

it.each(['diff', 'scoped-file'] as const)(
  'delivers the current %s intent to a late page without focusing a superseded target',
  async (kind) => {
    let target = { nodeId: 'n', workspaceId: 'w' };
    let port:
      import('../../src/model/workspace-file-workbench.js').WorkspaceFilePagePort | undefined;
    const focusPage = vi.fn(() => true);
    const http = createScopedHttpService();
    const owner = createWorkspaceFileWorkbenchController({
      externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
      fileWriteEnabled: () => false,
      onPopupBlocked: () => {},
      target: () => target,
      page: () => port,
      prewarmEnabled: () => false,
      resolveRepositoryPath: () => undefined,
      reveal: async () => {},
      onOpenFailure: vi.fn(),
      onRevealFailure: vi.fn(),
      comparison: async () => undefined,
      access: createFileAccessFixture({
        http,
        transfers: () => ({
          readPreviewRange: async () => ({
            revision: 'r',
            size: 0,
            offset: 0,
            bytes: new Uint8Array(),
            nextOffset: null
          })
        })
      }),
      preview: { onWritten: vi.fn() },
      navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
    });
    const open = (path: string) =>
      kind === 'diff'
        ? owner.openTab({
            kind: 'WORKTREE_DIFF',
            ...target,
            path,
            repositoryPath: '',
            worktreePath: ''
          })
        : owner.openWorkspaceFile(path, undefined, '/linked');
    await open('first.ts');
    await open('latest.ts');
    await nextTick();
    const latest = owner.activeTab.value!;
    port = {
      requestCloseAll: async () => true,
      captureDirtyDrafts: () => [],
      hasPendingSave: () => false,
      cursorPosition: () => undefined,
      navigateTo: vi.fn(),
      focusPage
    };
    owner.pageReady();
    owner.pageReady();
    expect(focusPage).toHaveBeenCalledOnce();
    expect(focusPage).toHaveBeenCalledWith(latest.id);
    port = undefined;
    await open('obsolete.ts');
    target = { nodeId: 'n', workspaceId: 'other' };
    port = {
      requestCloseAll: async () => true,
      captureDirtyDrafts: () => [],
      hasPendingSave: () => false,
      cursorPosition: () => undefined,
      navigateTo: vi.fn(),
      focusPage
    };
    owner.pageReady();
    expect(focusPage).toHaveBeenCalledOnce();
    owner.dispose();
  }
);
