import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { AgentError } from '../../../error.js';
import {
  historySearchMessage,
  type SessionHistoryScanInput,
  type SessionHistoryScanResult
} from '../../history-search.js';
import type { SessionRecord } from '../../record-contract.js';
import type { SessionMeta } from '../types.js';
import { decodeJsonlRecord } from './jsonl-codec.js';

// Match the flat record header, not nested records copied into checkpoints or tools.
const JSON_CHARACTER = String.raw`(?:[^"\\]|\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt]))`;
const RECORD_HEADER = String.raw`^\{(?:[^{}"\\]|"${JSON_CHARACTER}*")*?"type":"`;
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const jsonLiteral = (text: string) => escapeRegex(JSON.stringify(text).slice(1, -1));

type ReadSession = (
  id: string,
  signal: AbortSignal,
  feed: (meta: SessionMeta, files: readonly string[]) => Promise<void>
) => Promise<void>;

/** One rg streams candidates from whole selected files. A private separator acknowledges the
 * previous file's last candidate before its read pin is released or the source changes.
 */
export async function scanJsonlHistory(
  executable: string,
  sessionIds: readonly string[],
  input: SessionHistoryScanInput,
  projectionMarker: string | undefined,
  accept: (record: SessionRecord) => Promise<void>,
  readSession: ReadSession
): Promise<SessionHistoryScanResult> {
  input.signal.throwIfAborted();
  if (input.query.length > 256)
    throw new AgentError(
      'MAR_AGENT_TOOL_INPUT_INVALID',
      'Session keyword search input is invalid.'
    );
  const sessions = [...new Set(sessionIds)];
  if (!input.query || /[\r\n]/u.test(input.query) || sessions.length === 0)
    return { partial: false };

  const stop = new AbortController();
  const signal = AbortSignal.any([input.signal, stop.signal]);
  const separator = `MAR-SCAN-${randomUUID()}`;
  const marker = new EventEmitter();
  const keyword = `(?i:${jsonLiteral(input.query)})`;
  const marked = projectionMarker ? `(?:${keyword}|${jsonLiteral(projectionMarker)})` : keyword;
  // Cheap type + keyword selection only; codec and public message projection own verification.
  const child = spawn(
    executable,
    [
      '--no-config',
      '--line-buffered',
      '--color=never',
      '--no-filename',
      '--no-line-number',
      '--no-heading',
      '--text',
      '--encoding=none',
      '--byte-offset',
      '-e',
      String.raw`${RECORD_HEADER}turn\.user","payload":\{.*${marked}`,
      '-e',
      String.raw`${RECORD_HEADER}message\.completed","payload":\{.*${keyword}`,
      '-e',
      `^${separator}$`,
      '-'
    ],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
  );
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let finishedInput = false;
  let partial = false;
  let offset = 0;
  let source: { meta: SessionMeta; start: number; end: number } | undefined;
  const failed = () =>
    new AgentError('MAR_AGENT_SESSION_SEARCH_FAILED', 'Session keyword search failed.');
  const abort = () => {
    child.stdin.destroy();
    lines.close();
    child.kill();
  };
  signal.addEventListener('abort', abort, { once: true });
  child.on('error', () => stop.abort(failed()));
  child.stdin.on('error', () => stop.abort(failed()));
  child.stdout.on('error', () => stop.abort(failed()));
  const closed = new Promise<void>((resolve) =>
    child.once('close', (code) => {
      if (!finishedInput || (code !== 0 && code !== 1)) stop.abort(failed());
      resolve();
    })
  );
  const write = async (bytes: string | Buffer) => {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) =>
      child.stdin.write(bytes, (error) => {
        if (error) reject(failed());
        else resolve();
      })
    );
    offset += typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length;
  };
  const feed = async (meta: SessionMeta, files: readonly string[]) => {
    for (const path of files) {
      signal.throwIfAborted();
      const file = await open(path, 'r');
      try {
        const { size } = await file.stat();
        if (size === 0) continue;
        const end = offset + size;
        source = { meta, start: offset, end };
        // The boundary freezes append visibility for this file, not a search window.
        for await (const bytes of file.createReadStream({
          end: size - 1,
          autoClose: false,
          signal
        }))
          await write(bytes as Buffer);
        if (offset !== end) throw failed();
        const acknowledged = once(marker, 'read', { signal });
        await Promise.all([write(`\n${separator}\n`), acknowledged]);
        source = undefined;
      } finally {
        await file.close();
      }
    }
  };
  const produce = async () => {
    for (const id of sessions) {
      signal.throwIfAborted();
      try {
        await readSession(id, signal, feed);
      } catch (error) {
        signal.throwIfAborted();
        if (source !== undefined) throw error; // Cannot resume a broken input frame.
        // Skipping a source is not a successful search of that source, even with no hits.
        partial = true;
      }
    }
    finishedInput = true;
    child.stdin.end();
  };
  const literal = new RegExp(escapeRegex(input.query), 'iu');
  const consume = async () => {
    for await (const line of lines) {
      signal.throwIfAborted();
      const colon = line.indexOf(':');
      const start = Number(line.slice(0, colon));
      const raw = line.slice(colon + 1);
      if (source === undefined || colon < 1 || !Number.isSafeInteger(start) || start < source.start)
        throw failed();
      if (raw === separator && start === source.end + 1) {
        marker.emit('read');
        continue;
      }
      if (start >= source.end) throw failed();
      let record: SessionRecord;
      try {
        record = decodeJsonlRecord(raw, source.meta.storage?.encoding ?? 1);
      } catch {
        // Ignore undecodable candidates, including a snapshot ending inside an in-flight append.
        continue;
      }
      if (record.sessionId !== source.meta.id) continue;
      const message = historySearchMessage(record);
      if (
        message &&
        (literal.test(message.text) ||
          (message.kind === 'user' && projectionMarker && message.text.includes(projectionMarker)))
      )
        await accept(record);
    }
  };
  const settled = async (run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      stop.abort(error);
    }
  };
  try {
    await Promise.all([settled(consume), settled(produce), closed]);
    signal.throwIfAborted();
    return { partial };
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
