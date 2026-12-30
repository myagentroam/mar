import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import {
  ConversationSandbox,
  ConversationSandboxes
} from '../../src/runner/mar-agent/conversation-sandboxes.js';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent } from '../../../mar-agent/dist/model/contracts.js';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';
import { MarAgentConversationRuntime } from '../../src/runner/mar-agent/conversation-runtime.js';
import type { MarAgentRuntimeModelConfiguration } from '@myagentroam/protocol';

const model: MarAgentRuntimeModelConfiguration = {
  ...runtimeModelDefaults,
  id: 'm',
  name: 'Model',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://model.invalid/v1',
  credential: { type: 'INLINE_API_KEY', value: 'fixture' },
  modelId: 'm',
  contextWindowTokens: 100000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  defaultReasoningEffort: 'high',
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
  'reuses the live sandbox and its managed process across hosted Runs and renews only on sandbox use',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-resident-'));
    const workspaceDirectory = join(root, 'workspace');
    const sandboxHomeDirectory = join(root, 'sandbox-home');
    const filesDirectory = join(root, 'files');
    const scratchDirectory = join(root, 'scratch');
    const temporaryDirectory = join(root, 'tmp');
    const sandbox = (networkMode: 'NONE' | 'UNRESTRICTED' = 'NONE', maxMemoryBytes = 1024 ** 3) =>
      new BubblewrapSandboxExecutor({
        profile: conversationSandboxProfile({
          workspaceDirectory,
          sandboxHomeDirectory,
          filesDirectory,
          scratchDirectory,
          temporaryDirectory,
          networkMode,
          maxMemoryBytes,
          bundled: { commands: [], mounts: [], environment: {} }
        })
      });
    const starts = vi.spyOn(BubblewrapSandboxExecutor.prototype, 'openSession');
    let turn = 0;
    let chatOnly = false;
    const outputs: string[] = [];
    let processId = '';
    const runtime = new MarAgentConversationRuntime({
      generateTitle: async () => undefined,
      createAgent: (options) =>
        createAgentWithAdapter(options, (configuration) => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            const messages = JSON.stringify(request.messages);
            if (chatOnly || outputs.length === turn) {
              if (!chatOnly) outputs[turn - 1] = messages;
              if (turn === 1) processId = messages.match(/p_[a-z0-9]+/)?.[0] ?? '';
              yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
              yield { type: 'completed', reason: 'completed' };
              return;
            }
            const command =
              turn === 1
                ? 'echo $$ > "$HOME/owner"; read answer; echo "persisted-$answer" > "$HOME/reply"'
                : turn === 2
                  ? 'kill -0 $(cat "$HOME/owner") && echo "same-namespace-$ROUND"'
                  : turn === 4
                    ? 'cat "$HOME/reply"'
                    : 'test "$(cat "$HOME/reply")" = persisted-seen-stdin && echo "restored-$ROUND"';
            yield {
              type: 'client_tool.call',
              callId: 'call-' + turn,
              name: turn === 3 ? 'run_command_wait' : 'run_command',
              arguments:
                turn === 3
                  ? { action: 'write', processId, data: 'seen-stdin\n', permission: null }
                  : { command, login: false, yieldMs: turn === 1 ? 0 : 5000, permission: null }
            };
            outputs.push('');
            yield { type: 'completed', reason: 'tool_use' };
          }
        }))
    });
    try {
      for (const dir of [
        join(workspaceDirectory, 'files'),
        join(workspaceDirectory, 'scratch'),
        sandboxHomeDirectory,
        filesDirectory,
        scratchDirectory,
        temporaryDirectory
      ])
        await mkdir(dir, { recursive: true });
      const base = {
        conversationId: 'chat',
        workspaceDirectory,
        homeDirectory: join(root, 'home'),
        systemInstruction: 'Hosted.',
        models: [model],
        pathMounts: [
          { logicalPath: '/workspace', physicalPath: workspaceDirectory, writable: false }
        ],
        processExecutor: sandbox()
      };
      const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
      let requestId = 0;
      const run = async (executor = sandbox(), chat = false) => {
        chatOnly = chat;
        if (!chat) ++turn;
        ++requestId;
        const prompt = 'Step ' + turn;
        const handle = await runtime.startRun({
          ...base,
          sessionId,
          processExecutor: executor,
          clientMessageId: 'msg-' + requestId,
          prompt,
          userPrompt: prompt,
          attachmentIds: [],
          access: 'auto',
          modelId: model.id,
          temporaryDirectory,
          webAccess: false,
          executionEnvironment: { ROUND: String(turn) },
          conversationPreferences: 'pref-' + turn
        });
        expect(await handle.completion).toMatchObject({ status: 'SUCCEEDED' });
        if (chat) return '';
        expect(outputs.at(-1)).toContain('pref-' + turn);
        return outputs.at(-1)!;
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
      await run(sandbox(), true);
      expect(starts).not.toHaveBeenCalled();
      await run();
      expect(processId).toMatch(/^p_/);
      await vi.advanceTimersByTimeAsync(14 * 60000);
      expect(await run()).toContain('same-namespace-2');
      await vi.advanceTimersByTimeAsync(14 * 60000);
      await run();
      await vi.advanceTimersByTimeAsync(2 * 60000);
      expect(await run()).toContain('persisted-seen-stdin');
      expect(starts).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(14 * 60000);
      await run(sandbox(), true);
      await runtime.history({ ...base, sessionId });
      await vi.advanceTimersByTimeAsync(60000);
      expect(await run()).toContain('restored-5');
      expect(starts).toHaveBeenCalledTimes(2);
      await run(sandbox('UNRESTRICTED'));
      expect(starts).toHaveBeenCalledTimes(3);
      const previous = await starts.mock.results.at(-1)!.value;
      await run(sandbox('UNRESTRICTED', 1536 * 1024 ** 2));
      expect(previous.closed).toBe(true);
      expect(starts).toHaveBeenCalledTimes(4);
      await runtime.releaseSession({ ...base, sessionId });
      for (const start of starts.mock.results) expect((await start.value).closed).toBe(true);
    } finally {
      vi.useRealTimers();
      starts.mockRestore();
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000
);

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
  'runs memory_recall through Code Mode after a sandbox exits during the same Run',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-code-recall-'));
    const workspaceDirectory = join(root, 'workspace');
    const sandboxHomeDirectory = join(root, 'sandbox-home');
    const filesDirectory = join(root, 'files');
    const scratchDirectory = join(root, 'scratch');
    const temporaryDirectory = join(root, 'tmp');
    const starts = vi.spyOn(BubblewrapSandboxExecutor.prototype, 'openSession');
    const keywords = ['release workflow', 'stage-node-internals'];
    const memoryRecall = vi.fn(async () => ({ results: [{ cue: 'recall-ok' }] }));
    let output = '';
    let calls = 0;
    const runtime = new MarAgentConversationRuntime({
      generateTitle: async () => undefined,
      createAgent: (options) =>
        createAgentWithAdapter(options, (configuration) => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            if (calls++ === 0) {
              yield {
                type: 'client_tool.call',
                callId: 'start',
                name: 'run_code',
                arguments: { code: 'observe.text(40+2)', permission: null }
              };
              yield { type: 'completed', reason: 'tool_use' };
              return;
            }
            if (calls === 2) {
              // Force loss of the real namespace between two model calls in one active Run.
              const first = await starts.mock.results[0]!.value;
              await first.dispose();
              expect(
                JSON.stringify(request.tools.find((tool) => tool.name === 'run_code'))
              ).toContain('read the result from .data');
              yield {
                type: 'client_tool.call',
                callId: 'recall',
                name: 'run_code',
                arguments: {
                  code: `observe.text((await tools.memory_recall({keywords:${JSON.stringify(keywords)}})).data)`,
                  permission: null
                }
              };
              yield { type: 'completed', reason: 'tool_use' };
              return;
            }
            output = JSON.stringify(request.messages);
            yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
            yield { type: 'completed', reason: 'completed' };
          }
        }))
    });
    try {
      for (const path of [
        join(workspaceDirectory, 'files'),
        join(workspaceDirectory, 'scratch'),
        filesDirectory,
        scratchDirectory,
        temporaryDirectory,
        sandboxHomeDirectory
      ])
        await mkdir(path, { recursive: true });
      const base = {
        conversationId: 'chat',
        workspaceDirectory,
        homeDirectory: join(root, 'home'),
        systemInstruction: 'Hosted.',
        models: [{ ...model, codeMode: true }],
        pathMounts: [
          { logicalPath: '/workspace', physicalPath: workspaceDirectory, writable: false }
        ],
        processExecutor: new BubblewrapSandboxExecutor({
          profile: conversationSandboxProfile({
            workspaceDirectory,
            sandboxHomeDirectory,
            filesDirectory,
            scratchDirectory,
            temporaryDirectory,
            networkMode: 'NONE',
            sourceWorkspacePath: '/home/template/source'
          })
        })
      };
      const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
      const memory = {
        summary: '',
        progressId: '66a9988f-5db3-4df0-abc3-458523d38392',
        recallId: 'f41ce4e5-8a15-4041-80fb-2e99dba27c05'
      };
      const handle = await runtime.startRun({
        ...base,
        sessionId,
        clientMessageId: 'message',
        prompt: 'Recall',
        userPrompt: 'Recall',
        attachmentIds: [],
        access: 'auto',
        modelId: model.id,
        temporaryDirectory,
        webAccess: false,
        memory,
        memoryRecall
      });
      expect(await handle.completion).toMatchObject({ status: 'SUCCEEDED' });
      expect(output).toContain('recall-ok');
      expect(starts).toHaveBeenCalledTimes(2);
      expect(memoryRecall).toHaveBeenCalledExactlyOnceWith(
        memory.recallId,
        { keywords },
        expect.any(AbortSignal)
      );
    } finally {
      starts.mockRestore();
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
  15000
);

function sandboxFixture() {
  const policy = new BubblewrapSandboxExecutor({
    profile: conversationSandboxProfile({
      workspaceDirectory: '/workspace',
      sandboxHomeDirectory: '/sandbox-home',
      filesDirectory: '/files',
      scratchDirectory: '/scratch',
      temporaryDirectory: '/tmp',
      networkMode: 'NONE',
      bundled: { commands: [], mounts: [], environment: {} }
    })
  });
  const session = {
    closed: false,
    spawn: vi.fn().mockResolvedValue({}),
    dispose: vi.fn().mockResolvedValue(undefined)
  };
  const open = vi.spyOn(policy, 'openSession').mockResolvedValue(session);
  const sandbox = new ConversationSandbox('id', 'home', policy, '/workspace');
  const request = { command: 'true', environment: {}, cwd: '/workspace', detached: true };
  return { session, sandbox, request, open };
}

it('shares lazy startup between concurrent commands and retries a failed launch', async () => {
  const { session, sandbox, request, open } = sandboxFixture();
  open.mockRejectedValueOnce(new Error('startup failed'));
  await expect(sandbox.spawn(request)).rejects.toThrow('startup failed');
  await Promise.all([sandbox.spawn(request), sandbox.spawn(request)]);
  expect(open).toHaveBeenCalledTimes(2);
  expect(session.spawn).toHaveBeenCalledTimes(2);
  await sandbox.dispose();
  expect(session.dispose).toHaveBeenCalledTimes(1);
});

it('replaces an exited sandbox for new requests without replaying a failed command', async () => {
  const { session, sandbox, request, open } = sandboxFixture();
  const replacement = {
    closed: false,
    spawn: vi.fn().mockResolvedValue({}),
    dispose: vi.fn().mockResolvedValue(undefined)
  };
  session.spawn.mockImplementationOnce(async () => {
    session.closed = true;
    throw new Error('sandbox exited');
  });
  open.mockResolvedValueOnce(session).mockResolvedValueOnce(replacement);
  await expect(sandbox.spawn(request)).rejects.toThrow('sandbox exited');
  expect(open).toHaveBeenCalledTimes(1);
  await Promise.all([sandbox.spawn(request), sandbox.spawn(request)]);
  expect(open).toHaveBeenCalledTimes(2);
  expect(session.spawn).toHaveBeenCalledTimes(1);
  expect(replacement.spawn).toHaveBeenCalledTimes(2);
  await sandbox.dispose();
  expect(replacement.dispose).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  'waits for namespace teardown before replacement (release: %s)',
  async (release) => {
    const { session, sandbox, request, open } = sandboxFixture();
    await sandbox.spawn(request);
    const drained = Promise.withResolvers<void>();
    session.closed = true;
    session.dispose.mockReturnValue(drained.promise);
    const replacement = sandboxFixture().session;
    open.mockResolvedValue(replacement);
    const commands = Promise.allSettled([sandbox.spawn(request), sandbox.spawn(request)]);
    const closing = release ? sandbox.dispose() : undefined;
    try {
      await Promise.resolve();
      expect(open).toHaveBeenCalledTimes(1);
      expect(session.dispose).toHaveBeenCalledTimes(1);
    } finally {
      drained.resolve();
    }
    const results = await commands;
    if (release) {
      await closing;
      expect(results).toMatchObject(
        Array(2).fill({ status: 'rejected', reason: { name: 'AbortError' } })
      );
      expect(open).toHaveBeenCalledTimes(1);
      expect(replacement.spawn).not.toHaveBeenCalled();
    } else {
      expect(results).toMatchObject(Array(2).fill({ status: 'fulfilled' }));
      expect(open).toHaveBeenCalledTimes(2);
      expect(replacement.spawn).toHaveBeenCalledTimes(2);
      await sandbox.dispose();
    }
  }
);

it('honors a later command started by a retained code cell while the conversation is idle', async () => {
  const { sandbox, session, request } = sandboxFixture();
  const registry = new ConversationSandboxes();
  vi.useFakeTimers();
  try {
    await sandbox.spawn(request);
    await registry.park('session', sandbox);
    await vi.advanceTimersByTimeAsync(14 * 60000);
    await sandbox.spawn(request);
    await vi.advanceTimersByTimeAsync(60000);
    expect(session.dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(14 * 60000);
    expect(session.dispose).toHaveBeenCalledTimes(1);
  } finally {
    await registry.dispose();
    vi.useRealTimers();
  }
});

it('does not launch a command after the owner releases the sandbox during startup', async () => {
  const { sandbox, session, request, open } = sandboxFixture();
  const pending = Promise.withResolvers<typeof session>();
  open.mockReturnValueOnce(pending.promise);
  const command = sandbox.spawn(request);
  const closing = sandbox.dispose();
  pending.resolve(session);
  await closing;
  await expect(command).rejects.toMatchObject({ name: 'AbortError' });
  await expect(sandbox.spawn(request)).rejects.toMatchObject({ name: 'AbortError' });
  expect(session.spawn).not.toHaveBeenCalled();
  expect(session.dispose).toHaveBeenCalledTimes(1);
});
