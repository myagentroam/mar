import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ComputerUseError } from './contracts.js';

/** Owns one binding's Node-local screenshot files; each script writes to a fresh directory. */
export class ComputerUseCaptureFiles {
  #directory: string | undefined;

  async createScriptDirectory(): Promise<string> {
    try {
      this.#directory ??= await mkdtemp(join(tmpdir(), 'mar-computer-use-'));
      return await mkdtemp(join(this.#directory, 'script-'));
    } catch (cause) {
      throw new ComputerUseError(
        'COMPUTER_CAPTURE_STORAGE_UNAVAILABLE',
        'Could not prepare temporary screenshot storage.',
        { cause }
      );
    }
  }

  async close(): Promise<void> {
    if (this.#directory !== undefined) await rm(this.#directory, { recursive: true, force: true });
    this.#directory = undefined;
  }
}
