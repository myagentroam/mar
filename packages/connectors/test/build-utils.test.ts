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
  it.each([
    ['connector.py', '#!/usr/bin/env python3\nprint("portable")\n'],
    ['connector.sh', '#!/bin/sh\nprintf portable\\n\n']
  ])('copies arbitrary executable script %s byte-for-byte', async (filename, source) => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-connector-script-'));
    directories.push(directory);
    const input = join(directory, filename);
    const expected = Buffer.from(source);
    await writeFile(input, expected);
    const output = await connectorScriptBytes({
      packageId: 'imagegen',
      sourcePath: input,
      targetPath: filename,
      cwd: directory
    });
    expect(Buffer.from(output)).toEqual(expected);
    expect(await readFile(input)).toEqual(expected);
  });
});
