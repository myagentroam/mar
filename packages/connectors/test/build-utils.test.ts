import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectorScriptBytes } from '../scripts/build-utils.mjs';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

describe('connector script packaging', () => {
  it('bundles a declared ES module with local imports independently of the package identity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-skill-script-'));
    directories.push(directory);
    const sourcePath = join(directory, 'run.mjs');
    await writeFile(join(directory, 'helper.mjs'), 'export const greeting = "bundled helper";');
    await writeFile(sourcePath, "import { greeting } from './helper.mjs'; console.log(greeting);");
    const bytes = await connectorScriptBytes({ sourcePath, targetPath: 'run.mjs', cwd: directory });
    expect(Buffer.from(bytes).toString()).toContain('bundled helper');
  });

  it.each([
    ['connector.py', '#!/usr/bin/env python3\nprint("portable")\n'],
    ['connector.sh', '#!/bin/sh\nprintf portable\\n\n']
  ])('copies arbitrary script %s byte-for-byte', async (filename, source) => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-connector-script-'));
    directories.push(directory);
    const input = join(directory, filename);
    const expected = Buffer.from(source);
    await writeFile(input, expected);
    const output = await connectorScriptBytes({
      sourcePath: input,
      targetPath: filename,
      cwd: directory
    });
    expect(Buffer.from(output)).toEqual(expected);
    expect(await readFile(input)).toEqual(expected);
  });
});
