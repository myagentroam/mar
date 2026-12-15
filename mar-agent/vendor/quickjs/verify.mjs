// Build-time integrity gate. The worker never downloads, compiles or hashes the runtime.
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import lock from './quickjs.lock.json' with { type: 'json' };
import agent from '../../package.json' with { type: 'json' };
import { verifyQuickJS } from './integrity.mjs';

const runtime = process.argv[2] ?? resolve(import.meta.dirname, 'runtime');
await verifyQuickJS(lock, agent, (path) => readFile(resolve(runtime, basename(path))));
console.log(`Verified QuickJS ${lock.version}`);
