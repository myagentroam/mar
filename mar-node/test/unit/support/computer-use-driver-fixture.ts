import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CUA_DRIVER_ENTRY } from '../../../src/computer-use/cua-adapter.js';

export async function createTransientDriverFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'mar-cua-driver-'));
  const remove = () => rm(directory, { recursive: true, force: true });
  try {
    const entry = join(directory, CUA_DRIVER_ENTRY);
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(join(dirname(entry), '../package.json'), '{"type":"module"}');
    await writeFile(
      entry,
      `export let attempts = 0;
export const CuaDriver = {
  create() {
    if (++attempts === 1) throw new Error('Desktop backend temporarily unavailable');
    return {
      async callTool(name) {
        if (name !== 'check_permissions') throw new Error('Unexpected tool: ' + name);
        return {
          isError: false,
          text: '',
          structuredJson: JSON.stringify({
            x11: true, post_message: true, screen_recording: true, accessibility: true
          }),
          images: []
        };
      },
      async shutdown() {},
      uniffiDestroy() {}
    };
  }
};`
    );
    const driver = (await import(pathToFileURL(entry).href)) as { attempts: number };
    return { directory, attempts: () => driver.attempts, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
