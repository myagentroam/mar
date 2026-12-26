import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CUA_DRIVER_ENTRY } from '../../../src/computer-use/cua-adapter.js';

export async function createTransientDriverFixture(
  options: { failFirst?: boolean; images?: { mimeType: string; dataBase64: string }[] } = {}
) {
  const directory = await mkdtemp(join(tmpdir(), 'mar-cua-driver-'));
  const remove = () => rm(directory, { recursive: true, force: true });
  try {
    const entry = join(directory, CUA_DRIVER_ENTRY);
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(join(dirname(entry), '../package.json'), '{"type":"module"}');
    await writeFile(
      entry,
      `export let attempts = 0;
export const calls = [];
export const CuaDriver = {
  create() {
    if (++attempts === 1 && ${options.failFirst ?? true}) throw new Error('Desktop backend temporarily unavailable');
    return {
      async callTool(name, args) {
        calls.push([name, JSON.parse(args)]);
        if (name === 'run_script') {
          const failed = calls.filter(([tool]) => tool === 'run_script').length === 2;
          return {
            isError: failed,
            text: failed ? 'The desktop is unavailable.' : '',
            structuredJson: JSON.stringify(failed
              ? { ok: false, error: { kind: 'exception', op: 'list_windows' } }
              : { ok: true, value: 1 }),
            images: ${JSON.stringify(options.images ?? [])}
          };
        }
        throw new Error('Unexpected tool: ' + name);
      },
      async shutdown() {},
      uniffiDestroy() {}
    };
  }
};`
    );
    const driver = (await import(pathToFileURL(entry).href)) as {
      attempts: number;
      calls: readonly [string, unknown][];
    };
    return { directory, attempts: () => driver.attempts, calls: driver.calls, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
