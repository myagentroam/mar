import { isDeepStrictEqual } from 'node:util';
import { dirname } from 'node:path';
import { readFile } from 'node:fs/promises';
import { bundledFfmpegPath } from '../../host/bundled-ffmpeg.js';
import { quickjsWorkerAssets } from '../../tools/code-mode/worker-assets.js';
import { SandboxSession } from './sandbox-session.js';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { LocalProcessExecutor, LocalProcessSpawnRequest } from '../../process/contracts.js';
import { AgentError } from '../../error.js';
import { launchBubblewrap } from './bubblewrap-launch.js';
import { compileBubblewrapPolicy } from './bubblewrap-policy.js';
import type { BubblewrapSandboxExecutorOptions } from './profile.js';
import { policyInvalid, unavailable } from './sandbox-error.js';

export class BubblewrapSandboxExecutor implements LocalProcessExecutor {
  readonly #bubblewrapPath: string;

  readonly #options: BubblewrapSandboxExecutorOptions;

  constructor(options: BubblewrapSandboxExecutorOptions) {
    // Launch and later reuse checks must see the same policy even if the caller edits its draft.
    this.#options = structuredClone(options);
    this.#bubblewrapPath = options.bubblewrapPath ?? '/usr/bin/bwrap';
  }

  /** Reuse requires identical isolation, runtime and mount definitions, not executor identity. */
  compatibleWith(other: BubblewrapSandboxExecutor) {
    return (
      this.#bubblewrapPath === other.#bubblewrapPath &&
      isDeepStrictEqual(this.#options.profile, other.#options.profile)
    );
  }

  async openSession(
    cwd: string,
    signal?: AbortSignal
  ): Promise<LocalProcessExecutor & { readonly closed: boolean; dispose(): Promise<void> }> {
    const source = await readFile(new URL('./session-worker.cjs', import.meta.url), 'utf8');
    const spec = await this.#compile({
      command: process.execPath,
      args: ['--input-type=commonjs', '-e', source],
      cwd,
      environment: {},
      detached: true,
      runtimeDirectories: [
        ...quickjsWorkerAssets().runtimeDirectories,
        dirname(bundledFfmpegPath())
      ],
      ...(signal ? { signal } : {})
    });
    const worker = await launchBubblewrap(spec);
    return new SandboxSession(worker, spec).ready(signal);
  }

  async spawn(request: LocalProcessSpawnRequest): Promise<ChildProcessWithoutNullStreams> {
    return launchBubblewrap(await this.#compile(request));
  }
  async #compile(request: LocalProcessSpawnRequest) {
    const signal = request.signal;
    try {
      return await compileBubblewrapPolicy(this.#options, this.#bubblewrapPath, request);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof AgentError && error.code === 'SANDBOX_POLICY_INVALID')
        throw policyInvalid();
      throw unavailable();
    }
  }
}
