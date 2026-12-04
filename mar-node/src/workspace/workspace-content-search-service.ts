import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { WorkspaceContentMatch, WorkspaceContentSearch } from '@myagentroam/protocol';
import type { NodeWorkspace } from './contracts.js';
import { logNodeCommandFailure } from '../operational.js';
import { bundledRipgrepPath } from '../ripgrep-binary.js';
import type { WorkspaceFileService } from './workspace-file-service.js';

const RESULT_LIMIT = 200;
const PER_FILE_LIMIT = 20;
const PREVIEW_LIMIT = 8192;
const FILE_BYTE_LIMIT = 2 * 1024 * 1024;
const SCAN_BYTE_LIMIT = 64 * 1024 * 1024;
const OUTPUT_BYTE_LIMIT = 2 * 1024 * 1024;
const TIMEOUT_MS = 5_000;
const WINDOWS_ARGUMENT_BATCH_BYTES = 24 * 1024;
const POSIX_ARGUMENT_BATCH_BYTES = 96 * 1024;
const SEARCH_CONCURRENCY = 2;
const SEARCH_QUEUE_LIMIT = 16;
const CANDIDATE_VALIDATION_CONCURRENCY = 32;

interface SearchInput {
  readonly query: string;
  readonly regex: boolean;
  readonly references?: ReferenceSearchFilter;
}

/** A navigation query chooses its source matches before results or previews are limited. */
export interface ReferenceSearchFilter {
  readonly excludedLines: ReadonlyMap<string, ReadonlySet<number>>;
  readonly matcherForPath: (path: string) => ReferenceLineMatcher;
}

interface ReferenceLineMatcher {
  readonly pattern: string;
  readonly matchColumn: (line: string) => number;
}

interface SearchMatches {
  readonly matches: WorkspaceContentMatch[];
  readonly truncated: boolean;
}
interface Candidate {
  readonly path: string;
  readonly absolutePath: string;
}
interface CommandResult {
  readonly code: number;
  readonly stderr: string;
  readonly truncated: boolean;
}

let activeSearches = 0;
const searchWaiters: (() => void)[] = [];

async function acquireSearch(deadline: number): Promise<() => void> {
  if (activeSearches >= SEARCH_CONCURRENCY) {
    if (searchWaiters.length >= SEARCH_QUEUE_LIMIT) throw new Error('FILE_CONTENT_SEARCH_BUSY');
    await new Promise<void>((resolve, reject) => {
      const resume = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => {
          const index = searchWaiters.indexOf(resume);
          if (index >= 0) searchWaiters.splice(index, 1);
          reject(new Error('CONTENT_SEARCH_TIMEOUT'));
        },
        Math.max(1, deadline - Date.now())
      );
      searchWaiters.push(resume);
    });
  }
  activeSearches += 1;
  return () => {
    activeSearches -= 1;
    searchWaiters.shift()?.();
  };
}

/** Owns bounded source scanning and result projection for Files and navigation. */
export class WorkspaceContentSearchService {
  private readonly pending = new Map<string, Promise<WorkspaceContentSearch>>();

  constructor(
    private readonly files: WorkspaceFileService,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly ripgrep: string | null = resolveRipgrep()
  ) {}

  search(
    workspace: NodeWorkspace,
    input: Record<string, unknown>
  ): Promise<WorkspaceContentSearch> {
    if (typeof input.query !== 'string' || input.query.length < 1 || input.query.length > 256)
      throw new Error('FILE_CONTENT_SEARCH_INVALID');
    if (input.regex !== undefined && typeof input.regex !== 'boolean')
      throw new Error('FILE_CONTENT_SEARCH_INVALID');
    const search: SearchInput = { query: input.query, regex: input.regex === true };
    const key = `${workspace.id}\0${search.regex}\0${search.query}`;
    const existing = this.pending.get(key);
    if (existing !== undefined) return existing;
    const task = this.perform(workspace, search).finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  searchReferences(
    workspace: NodeWorkspace,
    query: string,
    references: ReferenceSearchFilter
  ): Promise<WorkspaceContentSearch> {
    // The excluded lines belong to this declaration lookup, not the shared
    // in-flight key used by unfiltered content searches.
    return this.perform(workspace, { query, regex: false, references });
  }

  private async perform(
    workspace: NodeWorkspace,
    search: SearchInput
  ): Promise<WorkspaceContentSearch> {
    const deadline = Date.now() + TIMEOUT_MS;
    const release = await acquireSearch(deadline);
    try {
      if (search.regex && this.ripgrep === null) throw new Error('RIPGREP_RESOURCE_UNAVAILABLE');
      const prepared = await this.candidates(workspace, deadline);
      if (prepared.files.length === 0) {
        if (search.regex) await this.validateNativeRegex(workspace.path, search, deadline);
        return {
          matches: [],
          engine: 'NODE',
          truncated: prepared.truncated || Date.now() >= deadline,
          skippedFiles: prepared.skippedFiles
        };
      }
      if (this.ripgrep !== null) {
        try {
          const result = await this.nativeSearch(workspace.path, prepared.files, search, deadline);
          return {
            matches: result.matches,
            engine: 'RIPGREP',
            truncated: prepared.truncated || result.truncated || Date.now() >= deadline,
            skippedFiles: prepared.skippedFiles
          };
        } catch (error) {
          if (search.regex) throw error;
          // Missing, incompatible or failed bundled resources safely fall through.
        }
      }
      const fallback = await nodeSearch(prepared.files, search, deadline);
      return {
        matches: fallback.matches,
        engine: 'NODE',
        truncated: prepared.truncated || fallback.truncated || Date.now() >= deadline,
        skippedFiles: prepared.skippedFiles + fallback.skippedFiles
      };
    } finally {
      release();
    }
  }

  private async validateNativeRegex(
    root: string,
    search: SearchInput,
    deadline: number
  ): Promise<void> {
    const command = commandFor([], search, this.ripgrep!);
    const result = await runCommand(command.file, [...command.args, '-'], root, deadline);
    if (result.code === 2) {
      logNodeCommandFailure('rg', { exitCode: result.code, reason: 'INVALID_QUERY' });
      throw new Error('FILE_CONTENT_SEARCH_INVALID');
    }
    if (!command.validCodes.includes(result.code)) {
      logNodeCommandFailure('rg', { exitCode: result.code, stderr: result.stderr });
      throw new Error('CONTENT_SEARCH_COMMAND_FAILED');
    }
  }

  private async candidates(
    workspace: NodeWorkspace,
    deadline: number
  ): Promise<{
    readonly files: readonly Candidate[];
    readonly skippedFiles: number;
    readonly truncated: boolean;
  }> {
    const root = await realpath(workspace.path);
    let candidates: Awaited<
      ReturnType<ReturnType<WorkspaceFileService['index']>['contentCandidates']>
    >;
    try {
      candidates = await beforeDeadline(this.files.index(workspace).contentCandidates(), deadline);
    } catch (error) {
      if (error instanceof Error && error.message === 'CONTENT_SEARCH_TIMEOUT')
        return { files: [], skippedFiles: 0, truncated: true };
      throw error;
    }
    const files: Candidate[] = [];
    let skippedFiles = 0;
    let bytes = 0;
    // A partial snapshot can still have many usable entries. Only this
    // search's own limits may stop validation of those entries early.
    for (
      let offset = 0;
      offset < candidates.entries.length;
      offset += CANDIDATE_VALIDATION_CONCURRENCY
    ) {
      if (Date.now() >= deadline) return { files, skippedFiles, truncated: true };
      const validated = await Promise.all(
        candidates.entries
          .slice(offset, offset + CANDIDATE_VALIDATION_CONCURRENCY)
          .map((entry) => validateCandidate(root, entry.path))
      );
      for (const candidate of validated) {
        if (candidate === undefined) {
          skippedFiles += 1;
          continue;
        }
        if (bytes + candidate.size > SCAN_BYTE_LIMIT)
          return { files, skippedFiles, truncated: true };
        bytes += candidate.size;
        files.push({ path: candidate.path, absolutePath: candidate.absolutePath });
      }
    }
    return { files, skippedFiles, truncated: candidates.truncated };
  }

  private async nativeSearch(
    root: string,
    files: readonly Candidate[],
    search: SearchInput,
    deadline: number
  ): Promise<SearchMatches> {
    const matches: WorkspaceContentMatch[] = [];
    let truncated = false;
    // The native symbol pattern rejects substring hits; known definition lines
    // are the only matches that must not count toward the per-file probe.
    let perFileProbe = PER_FILE_LIMIT + 1;
    for (const lines of search.references?.excludedLines.values() ?? [])
      perFileProbe = Math.max(perFileProbe, PER_FILE_LIMIT + 1 + lines.size);
    const argumentBatchBytes =
      this.platform === 'win32' ? WINDOWS_ARGUMENT_BATCH_BYTES : POSIX_ARGUMENT_BATCH_BYTES;
    const references = search.references;
    const groups =
      references === undefined
        ? ([[undefined, files]] as const)
        : Map.groupBy(files, ({ path }) => references.matcherForPath(path));
    for (const [matcher, group] of groups) {
      // Files sharing an identifier rule share a process. ripgrep must apply
      // that rule before its per-file probe, not after it returns raw hits.
      for (const batch of batches(group, argumentBatchBytes)) {
        if (Date.now() >= deadline) return { matches, truncated: true };
        const command = commandFor(batch, search, this.ripgrep!, perFileProbe, matcher?.pattern);
        const paths = new Map(
          batch.flatMap((file) => [
            [normalizeResultPath(file.path, this.platform), file.path] as const,
            [normalizeResultPath(file.absolutePath, this.platform), file.path] as const
          ])
        );
        const counts = new Map<string, number>();
        const result = await runCommand(command.file, command.args, root, deadline, (record) => {
          const hit = parseRipgrep(record);
          if (hit === undefined) return false;
          const path = paths.get(normalizeResultPath(hit.path, this.platform));
          if (path === undefined) throw new Error('CONTENT_SEARCH_OUTPUT_INVALID');
          const match = contentMatch(
            path,
            hit.line,
            hit.text,
            search,
            matcher?.matchColumn ?? ((source) => ripgrepColumn(source, hit.submatches))
          );
          if (match === undefined) return false;
          const count = counts.get(path) ?? 0;
          if (count === PER_FILE_LIMIT) {
            truncated = true;
            return false;
          }
          if (matches.length === RESULT_LIMIT) return true;
          matches.push(match);
          counts.set(path, count + 1);
          return false;
        });
        if (!command.validCodes.includes(result.code)) {
          if (search.regex && result.code === 2) {
            logNodeCommandFailure('rg', { exitCode: result.code, reason: 'INVALID_QUERY' });
            throw new Error('FILE_CONTENT_SEARCH_INVALID');
          }
          logNodeCommandFailure('rg', { exitCode: result.code, stderr: result.stderr });
          throw new Error('CONTENT_SEARCH_COMMAND_FAILED');
        }
        if (result.truncated) return { matches, truncated: true };
      }
    }
    return { matches, truncated };
  }
}

async function validateCandidate(
  root: string,
  path: string
): Promise<(Candidate & { readonly size: number }) | undefined> {
  try {
    const absolutePath = await realpath(join(root, path));
    const inside = relative(root, absolutePath);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
    const metadata = await lstat(absolutePath);
    return metadata.isFile() && metadata.size <= FILE_BYTE_LIMIT
      ? { path, absolutePath, size: metadata.size }
      : undefined;
  } catch {
    return undefined;
  }
}

async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('CONTENT_SEARCH_TIMEOUT')),
      Math.max(1, deadline - Date.now())
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function normalizeResultPath(path: string, platform: NodeJS.Platform): string {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//u, '');
  return platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

function batches(files: readonly Candidate[], maximumBytes: number): Candidate[][] {
  const result: Candidate[][] = [];
  let current: Candidate[] = [];
  let bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file.path) + 1;
    if (current.length > 0 && bytes + size > maximumBytes) {
      result.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += size;
  }
  if (current.length > 0) result.push(current);
  return result;
}

function commandFor(
  files: readonly Candidate[],
  search: SearchInput,
  ripgrep: string,
  perFileProbe = PER_FILE_LIMIT + 1,
  referencePattern?: string
) {
  return {
    file: ripgrep,
    args: [
      '--json',
      '--no-config',
      search.references === undefined ? '--ignore-case' : '--case-sensitive',
      '--max-count',
      String(perFileProbe),
      ...(search.regex || search.references !== undefined ? [] : ['--fixed-strings']),
      '--',
      referencePattern ?? search.query,
      // A bare '-' selects stdin even after the end-of-options marker.
      ...files.map(({ path }) => (path === '-' ? './-' : path))
    ],
    validCodes: [0, 1]
  };
}

function resolveRipgrep(): string | null {
  try {
    return bundledRipgrepPath();
  } catch {
    return null;
  }
}

async function runCommand(
  file: string,
  args: readonly string[],
  cwd: string,
  deadline: number,
  onRecord?: (record: Buffer) => boolean
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const errors: Buffer[] = [];
    let pending = Buffer.alloc(0);
    let bytes = 0;
    let errorBytes = 0;
    let stopped = false;
    let failed = false;
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill();
      },
      Math.max(1, deadline - Date.now())
    );
    child.once('error', (error) => {
      clearTimeout(timer);
      failed = true;
      logNodeCommandFailure('rg', {
        reason: (error as NodeJS.ErrnoException).code ?? 'START_FAILED',
        durationMs: Math.round(performance.now() - startedAt)
      });
      reject(error);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const remaining = Math.max(0, 1_000 - errorBytes);
      if (remaining === 0) return;
      const retained = chunk.subarray(0, remaining);
      errors.push(retained);
      errorBytes += retained.length;
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopped || failed || timedOut) return;
      const remaining = OUTPUT_BYTE_LIMIT - bytes;
      const overflow = chunk.length > remaining;
      const retained = chunk.subarray(0, remaining);
      bytes += retained.length;
      try {
        if (onRecord !== undefined) {
          pending = Buffer.concat([pending, retained]);
          for (let newline = pending.indexOf(0x0a); newline >= 0; newline = pending.indexOf(0x0a)) {
            const record = pending.subarray(0, newline);
            pending = pending.subarray(newline + 1);
            if (onRecord(record)) {
              stopped = true;
              child.kill();
              return;
            }
          }
        }
        // Keep complete records within budget; the final fragment is not a hit.
        // Like the result cap, this is an intentional stop, not an engine error.
        if (overflow) {
          stopped = true;
          child.kill();
        }
      } catch (error) {
        failed = true;
        child.kill();
        // Settle once the process has exited, before releasing the search slot.
        child.once('close', () => reject(error));
      }
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (failed) return;
      const stderr = Buffer.concat(errors).toString('utf8');
      if (stopped) resolve({ code: 0, stderr, truncated: true });
      else if (timedOut || signal !== null) {
        logNodeCommandFailure('rg', {
          reason: timedOut ? 'TIMEOUT' : 'SIGNAL',
          stderr,
          durationMs: Math.round(performance.now() - startedAt)
        });
        reject(new Error('CONTENT_SEARCH_COMMAND_LIMIT'));
      } else {
        try {
          const truncated = pending.length > 0 && onRecord?.(pending) === true;
          resolve({ code: code ?? -1, stderr, truncated });
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}

type RipgrepSubmatches = readonly { readonly start?: unknown }[];

function parseRipgrep(record: Buffer) {
  if (record.length === 0) return;
  const value = JSON.parse(record.toString('utf8')) as {
    readonly type?: unknown;
    readonly data?: {
      readonly path?: { readonly text?: unknown };
      readonly line_number?: unknown;
      readonly lines?: { readonly text?: unknown };
      readonly submatches?: RipgrepSubmatches;
    };
  };
  if (value.type !== 'match') return;
  const data = value.data;
  if (
    typeof data?.path?.text !== 'string' ||
    typeof data.line_number !== 'number' ||
    !Number.isInteger(data.line_number) ||
    typeof data.lines?.text !== 'string'
  )
    throw new Error('CONTENT_SEARCH_OUTPUT_INVALID');
  return {
    path: data.path.text,
    line: data.line_number,
    text: data.lines.text.replace(/\r?\n$/u, ''),
    submatches: data.submatches
  };
}

function contentMatch(
  path: string,
  line: number,
  text: string,
  search: SearchInput,
  matchColumn: (source: string) => number
): WorkspaceContentMatch | undefined {
  const references = search.references;
  const source = text.endsWith('\r') ? text.slice(0, -1) : text;
  if (references?.excludedLines.get(path)?.has(line)) return undefined;
  const column = matchColumn(source);
  if (column < 0) return undefined;
  // The column is always relative to the actual source, not the preview window.
  let start =
    references !== undefined && column + search.query.length + 1 > PREVIEW_LIMIT
      ? Math.max(0, column - 256)
      : 0;
  if (start > 0 && startsWithLowSurrogate(source, start)) start -= 1;
  const end = start + PREVIEW_LIMIT;
  const preview = source.slice(start, startsWithLowSurrogate(source, end) ? end - 1 : end);
  return { path, line, column: column + 1, preview };
}

function startsWithLowSurrogate(source: string, index: number): boolean {
  const unit = source.charCodeAt(index);
  return unit >= 0xdc00 && unit <= 0xdfff;
}

async function nodeSearch(
  files: readonly Candidate[],
  search: SearchInput,
  deadline: number
): Promise<SearchMatches & { readonly skippedFiles: number }> {
  const matches: WorkspaceContentMatch[] = [];
  // The fallback only compiles escaped literals, never a user regex. Unicode
  // ignore-case matching keeps the source offsets rather than folding strings.
  const literal = new RegExp(search.query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu');
  const literalColumn = (source: string) => literal.exec(source)?.index ?? -1;
  let skippedFiles = 0;
  let truncated = false;
  for (const file of files) {
    if (Date.now() >= deadline) return { matches, skippedFiles, truncated: true };
    const fileResults: WorkspaceContentMatch[] = [];
    const matchColumn = search.references?.matcherForPath(file.path).matchColumn ?? literalColumn;
    const stream = createReadStream(file.absolutePath);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let pending = '';
    let line = 0;
    let fileTruncated = false;
    let resultTruncated = false;
    const addLine = (value: string): boolean => {
      const match = contentMatch(file.path, ++line, value, search, matchColumn);
      if (match !== undefined) {
        if (fileResults.length === PER_FILE_LIMIT) fileTruncated = true;
        else if (matches.length + fileResults.length === RESULT_LIMIT) resultTruncated = true;
        else fileResults.push(match);
      }
      return fileTruncated || resultTruncated || Date.now() >= deadline;
    };
    try {
      let stopped = false;
      for await (const chunk of stream) {
        pending += decoder.decode(chunk as Buffer, { stream: true });
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
          if (addLine(pending.slice(0, newline))) {
            stopped = true;
            break;
          }
          pending = pending.slice(newline + 1);
          newline = pending.indexOf('\n');
        }
        if (stopped) break;
      }
      if (!stopped) {
        pending += decoder.decode();
        if (pending !== '') addLine(pending);
      }
      matches.push(...fileResults);
      if (resultTruncated) return { matches, skippedFiles, truncated: true };
      truncated ||= fileTruncated;
    } catch {
      // Files that disappear, become unreadable or contain invalid UTF-8 are skipped atomically.
      skippedFiles += 1;
    }
  }
  return { matches, skippedFiles, truncated };
}

function ripgrepColumn(
  preview: string,
  submatches: readonly { readonly start?: unknown }[] | undefined
): number {
  const start = submatches?.[0]?.start;
  if (typeof start !== 'number' || !Number.isInteger(start) || start < 0) return -1;
  if (start === 0) return 0;
  return Buffer.from(preview, 'utf8').subarray(0, start).toString('utf8').length;
}
