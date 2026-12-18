import { ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { createWorkbenchComposerInteractionController } from '../../src/service/workbench-composer-interaction-controller.js';
import { createRunnerInteractionService } from '../../src/service/runner-interaction-service.js';
import { createComposerReferenceService } from '../../src/service/composer-reference-service.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';

function fixture(sessionEnabled = false, recalledText?: string) {
  const input = ref('');
  const runnerInteractions = createRunnerInteractionService({
    input,
    draftSessionOpen: ref(true),
    selectedSession: ref(undefined),
    profile: ref({
      runner: 'codex',
      models: [],
      accessOptions: [],
      commands: [
        {
          id: 'plan',
          runner: 'codex',
          label: 'Plan',
          description: 'Plan the task',
          inputHint: '',
          source: 'CODEX_APP_SERVER',
          interaction: 'TOGGLE',
          available: true,
          reasonCode: null
        },
        {
          id: 'goal',
          runner: 'codex',
          label: 'Goal',
          description: 'Set a goal',
          inputHint: '/goal <objective>',
          source: 'CODEX_APP_SERVER',
          interaction: 'VALUE',
          available: true,
          reasonCode: null
        }
      ],
      capabilities: []
    }),
    quickPrompts: ref([
      { id: 'review', phrase: 'review', prompt: 'Review the changes', updatedAt: 1 }
    ])
  });
  const fileReferences = createComposerReferenceService(
    input,
    sessionEnabled
      ? {
          nodeId: ref('node'),
          workspaceId: ref('workspace'),
          ready: () => true,
          request: vi.fn(async () => ({ sessions: [], nextCursor: null })) as never,
          sessions: { ready: () => true, currentSessionId: ref(undefined) }
        }
      : undefined
  );
  const options = {
    input,
    workspaceTarget: ref<import('../../src/model/workbench.js').WorkspaceTarget | undefined>({
      nodeId: 'node',
      workspaceId: 'workspace'
    }),
    filesReady: ref(true),
    mobileViewport: ref(false),
    canInterruptTurn: ref(false),
    runnerProfilesLoading: ref(false),
    runnerProfilesFailed: ref(false),
    commandPickerOpen: runnerInteractions.commandPickerOpen,
    fileReferences,
    runnerInteractions,
    hasRunnerProfile: vi.fn(() => false),
    loadRunnerProfiles: vi.fn().mockResolvedValue(undefined),
    ensureComposerSkills: vi.fn(),
    ensureQuickPrompts: vi.fn(),
    selectSkill: vi.fn(),
    stopActiveRun: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn(),
    loadOlderConversationTurns: vi.fn().mockResolvedValue(undefined),
    handleConversationScroll: vi.fn(),
    scrollToLatest: vi.fn(),
    scrollToLatestAfterLayout: vi.fn().mockResolvedValue(undefined),
    sentHistory: {
      reset: vi.fn(),
      recall: (direction: 'older' | 'newer', replace: (text: string) => boolean) =>
        direction === 'older' && recalledText !== undefined && replace(recalledText)
    },
    editRange: vi.fn((start: number, end: number, text: string) => {
      input.value = input.value.slice(0, start) + text + input.value.slice(end);
      return true;
    })
  };
  return { ...options, controller: createWorkbenchComposerInteractionController(options) };
}

function dispatchComposerKey(
  f: ReturnType<typeof fixture>,
  key: string,
  preventDefault = vi.fn(),
  readOnly = false
): void {
  const target = { nodeType: 1 } as Node;
  const root = { readOnly, contains: (node: Node) => node === target } as HTMLTextAreaElement;
  const release = f.controller.registerShortcuts(() => root);
  try {
    consoleKeyboardShortcutService.handle({
      key,
      target,
      preventDefault,
      stopPropagation() {}
    } as unknown as KeyboardEvent);
  } finally {
    release();
  }
}

function dispatchComposerEscape(f: ReturnType<typeof fixture>, preventDefault = vi.fn()): void {
  dispatchComposerKey(f, 'Escape', preventDefault);
}

describe('Public Composer Input Coordination', () => {
  it.each(['/plan', '#review', '@src', 'plain text'])(
    'does not accept a hidden candidate or send a locked draft: %s',
    (text) => {
      const f = fixture();
      f.input.value = text;
      f.controller.onComposerInput();
      f.fileReferences.entries.value = [{ path: 'src/main.ts', name: 'main.ts', kind: 'FILE' }];
      const prevent = vi.fn();
      dispatchComposerKey(f, 'Enter', prevent, true);
      expect(f.input.value).toBe(text);
      expect(f.editRange).not.toHaveBeenCalled();
      expect(f.sendMessage).not.toHaveBeenCalled();
      expect(prevent).not.toHaveBeenCalled();
      dispatchComposerKey(f, 'Enter', prevent);
      expect(prevent).toHaveBeenCalledOnce();
      f.fileReferences.close();
    }
  );
  it('deselects a pending command only after successful recall, without clearing slash-prefixed text', () => {
    const savedText = '/goal quoted as ordinary text';
    const f = fixture(false, savedText);
    f.input.value = '/goal';
    f.controller.onComposerInput();
    dispatchComposerKey(f, 'Enter');
    expect(f.runnerInteractions.selectedCommand.value?.id).toBe('goal');
    expect(f.sendMessage).not.toHaveBeenCalled();

    const replace = vi.fn((text: string) => {
      f.input.value = text;
      return true;
    });
    const historyKey = (key: string) =>
      ({ key, altKey: true, preventDefault: vi.fn() }) as unknown as KeyboardEvent;
    f.controller.onComposerKeydown(historyKey('ArrowDown'), replace);
    expect(replace).not.toHaveBeenCalled();
    expect(f.runnerInteractions.selectedCommand.value?.id).toBe('goal');
    f.controller.onComposerKeydown(historyKey('ArrowUp'), () => false);
    expect(f.runnerInteractions.selectedCommand.value?.id).toBe('goal');

    f.controller.onComposerKeydown(historyKey('ArrowUp'), replace);
    f.controller.onComposerCursor(savedText.length, 'ArrowUp');
    expect(f.runnerInteractions.selectedCommand.value).toBeUndefined();
    expect(f.input.value).toBe(savedText);
    expect(f.commandPickerOpen.value).toBe(false);
    expect(f.sendMessage).not.toHaveBeenCalled();
    dispatchComposerKey(f, 'Enter');
    expect(f.sendMessage).toHaveBeenCalledOnce();
  });

  it.each(['@session #topic', '@session /topic'])(
    'keeps %s in session search without loading unrelated prompt or command sources',
    (value) => {
      const f = fixture(true);
      f.input.value = value;
      f.controller.onComposerInput();
      expect(f.fileReferences.open.value).toBe(true);
      expect(f.fileReferences.match.value?.sessionOnly).toBe(true);
      expect(f.ensureQuickPrompts).not.toHaveBeenCalled();
      expect(f.ensureComposerSkills).not.toHaveBeenCalled();
      expect(f.loadRunnerProfiles).not.toHaveBeenCalled();
      expect(f.commandPickerOpen.value).toBe(false);
      f.fileReferences.close();
    }
  );
  it('a hidden picker cannot intercept Escape for an interruptible run', () => {
    const f = fixture();
    f.canInterruptTurn.value = true;
    f.input.value = '/plan';
    f.controller.onComposerInput();
    expect(f.commandPickerOpen.value).toBe(true);
    dispatchComposerKey(f, 'Escape', vi.fn(), true);
    expect(f.stopActiveRun).toHaveBeenCalledOnce();
    expect(f.input.value).toBe('/plan');
  });

  it('Escape routes an active turn to the same stop callback as the toolbar', () => {
    const f = fixture();
    f.canInterruptTurn.value = true;
    const preventDefault = vi.fn();
    dispatchComposerEscape(f, preventDefault);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(f.stopActiveRun).toHaveBeenCalledOnce();
    expect(f.sendMessage).not.toHaveBeenCalled();
  });

  it('Escape closes a file picker without interrupting the active turn', () => {
    const f = fixture();
    f.canInterruptTurn.value = true;
    f.fileReferences.open.value = true;
    dispatchComposerEscape(f);
    expect(f.fileReferences.open.value).toBe(false);
    expect(f.stopActiveRun).not.toHaveBeenCalled();
  });

  describe.each([false, true])('Picker Escape with mobile viewport %s', (mobile) => {
    it.each([
      { input: '/plan', kind: 'runner', count: 1 },
      { input: '/missing', kind: 'runner', count: 0 },
      { input: '#review', kind: 'quick-prompt', count: 1 },
      { input: '#missing', kind: 'quick-prompt', count: 0 }
    ])('closes $input before stopping an active turn', ({ input, kind, count }) => {
      const f = fixture();
      f.mobileViewport.value = mobile;
      f.canInterruptTurn.value = true;
      f.input.value = `Before ${input} After`;
      f.controller.onComposerInput(`Before ${input}`.length);
      expect(f.commandPickerOpen.value).toBe(true);
      expect(f.runnerInteractions.pickerKind.value).toBe(kind);
      expect(f.runnerInteractions.visibleEntryCount.value).toBe(count);

      const preventDefault = vi.fn();
      dispatchComposerEscape(f, preventDefault);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(f.commandPickerOpen.value).toBe(false);
      expect(f.runnerInteractions.pickerKind.value).toBeUndefined();
      expect(f.input.value).toBe(`Before ${input} After`);
      expect(f.stopActiveRun).not.toHaveBeenCalled();
      expect(f.sendMessage).not.toHaveBeenCalled();

      dispatchComposerEscape(f, preventDefault);
      expect(f.stopActiveRun).toHaveBeenCalledOnce();
    });
  });

  it.each(['/plan', '#review'])(
    'Escape dismisses %s while idle without changing the draft',
    (input) => {
      const f = fixture();
      f.input.value = input;
      f.controller.onComposerInput();
      const preventDefault = vi.fn();
      dispatchComposerEscape(f, preventDefault);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(f.commandPickerOpen.value).toBe(false);
      expect(f.input.value).toBe(input);
      expect(f.stopActiveRun).not.toHaveBeenCalled();
      expect(f.sendMessage).not.toHaveBeenCalled();
      f.controller.onComposerInput();
      expect(f.commandPickerOpen.value).toBe(true);
    }
  );

  it('Keyboard input loads skill, profile, or quick-prompt candidates for the word at the cursor; paste does not load candidates', () => {
    const f = fixture();
    f.input.value = '/plan';
    f.controller.onComposerInput();
    expect(f.ensureComposerSkills).toHaveBeenCalledOnce();
    expect(f.loadRunnerProfiles).toHaveBeenCalledWith('node');
    f.input.value = '#prompt';
    f.controller.onComposerInput();
    expect(f.ensureQuickPrompts).toHaveBeenCalledOnce();
    f.input.value = '/paste';
    f.controller.onComposerInput(f.input.value.length, 'paste');
    expect(f.ensureComposerSkills).toHaveBeenCalledOnce();
    expect(f.loadRunnerProfiles).toHaveBeenCalledOnce();
    expect(f.commandPickerOpen.value).toBe(false);
    expect(f.fileReferences.open.value).toBe(false);
  });

  it('File candidates and commands are mutually exclusive; Enter selects a resource tag, restores the cursor, and does not submit the message', () => {
    const f = fixture();
    f.input.value = '@src';
    f.commandPickerOpen.value = true;
    f.controller.onComposerCursor(f.input.value.length);
    expect(f.commandPickerOpen.value).toBe(false);
    f.fileReferences.entries.value = [{ path: 'src/main.ts', name: 'main.ts', kind: 'FILE' }];
    const preventDefault = vi.fn();
    dispatchComposerKey(f, 'Enter', preventDefault);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(f.input.value).toBe('');
    expect(f.fileReferences.selected.value).toEqual([
      { type: 'file', path: 'src/main.ts', label: 'main.ts' }
    ]);
    expect(f.editRange).toHaveBeenCalledWith(0, 4, '');
    expect(f.sendMessage).not.toHaveBeenCalled();
  });

  it('Closes file candidates when file capabilities or the Workspace is unavailable', () => {
    const f = fixture();
    f.input.value = '@src';
    f.filesReady.value = false;
    f.controller.onComposerInput();
    expect(f.fileReferences.open.value).toBe(false);
    f.filesReady.value = true;
    f.workspaceTarget.value = undefined;
    f.controller.onComposerInput();
    expect(f.fileReferences.open.value).toBe(false);
  });
});
