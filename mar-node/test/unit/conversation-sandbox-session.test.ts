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

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
  'reuses the live sandbox and its managed process across hosted Runs and renews only on a Run',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-resident-'));
    const workspaceDirectory = join(root, 'workspace');
    const filesDirectory = join(root, 'files');
    const workDirectory = join(root, 'work');
    const temporaryDirectory = join(root, 'tmp');
    const model: MarAgentRuntimeModelConfiguration = {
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
    const sandbox = (networkMode: 'NONE' | 'UNRESTRICTED' = 'NONE', maxMemoryBytes = 1024 ** 3) =>
      new BubblewrapSandboxExecutor({
        profile: conversationSandboxProfile({
          workspaceDirectory,
          filesDirectory,
          workDirectory,
          temporaryDirectory,
          networkMode,
          maxMemoryBytes,
          bundled: { commands: [], mounts: [], environment: {} }
        })
      });
    const starts = vi.spyOn(BubblewrapSandboxExecutor.prototype, 'openSession');
    let turn = 0;
    const outputs: string[] = [];
    let processId = '';
    const runtime = new MarAgentConversationRuntime({
      generateTitle: async () => undefined,
      createAgent: (options) =>
        createAgentWithAdapter(options, (configuration) => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            const messages = JSON.stringify(request.messages);
            if (outputs.length === turn) {
              outputs[turn - 1] = messages;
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
                    : 'test ! -e "$HOME/owner" && echo "clean-$ROUND"';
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
        join(workspaceDirectory, 'work'),
        filesDirectory,
        workDirectory,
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
      const run = async (executor = sandbox()) => {
        ++turn;
        const prompt = 'Step ' + turn;
        const handle = await runtime.startRun({
          ...base,
          sessionId,
          processExecutor: executor,
          clientMessageId: 'msg-' + turn,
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
        expect(outputs.at(-1)).toContain('pref-' + turn);
        return outputs.at(-1)!;
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      await run();
      expect(processId).toMatch(/^p_/);
      await vi.advanceTimersByTimeAsync(14 * 60000);
      expect(await run()).toContain('same-namespace-2');
      await vi.advanceTimersByTimeAsync(2 * 60000);
      await run();
      expect(await run()).toContain('persisted-seen-stdin');
      expect(starts).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(14 * 60000);
      await runtime.history({ ...base, sessionId });
      await vi.advanceTimersByTimeAsync(60000);
      expect(await run()).toContain('clean-5');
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
