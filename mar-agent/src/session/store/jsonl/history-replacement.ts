import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { toolResultResourceFiles } from '../../tool-result-resources.js';
import {
  beginSessionStorageTransaction,
  finishCommittedPrune,
  retiredSessionTrashPath,
  recoverSessionStorageTransaction,
  type SessionStorageTransaction
} from './transaction-recovery.js';
import { deriveExecutionState } from '../execution-state.js';
import type { RecordPositionObserver, StateRecordPosition } from '../state-baseline.js';
import {
  renameIfExists,
  retainedSessionTitle,
  stageRetainedSegments,
  stageSessionSegments,
  stageUnreferencedImages
} from './history.js';
import { generatedImageFileNames } from './images.js';
import { CONTEXTUAL_WORLD_STATE_FILE } from './open-recovery.js';
import { resourceFiles } from './resources.js';
import { syncJsonlDirectory } from './fs-durability.js';
import { forEachTransactionFile } from './transaction-files.js';
import type { SessionMeta, SessionRecord } from '../types.js';

interface HistoryReplacementContext {
  readonly directory: string;
  readonly sessionDirectory: string;
  readonly targetGeneration?: string;
  segmentPaths(): Promise<string[]>;
  settleIndex(
    request: HistoryIndexRequest,
    recover: (committed: boolean) => Promise<void>
  ): Promise<HistoryIndexOutcome>;
}

interface HistoryIndexBase {
  readonly transactionId: string;
  readonly nextSequence: number;
  readonly segments: NonNullable<SessionMeta['segments']>;
  readonly targetGeneration?: string;
}

type HistoryIndexChange = HistoryIndexBase &
  (
    | {
        readonly kind: 'rollback' | 'prune';
        readonly title?: string;
        readonly state: ReturnType<typeof deriveExecutionState>;
      }
    | { readonly kind: 'clear'; readonly clearedAt: string }
  );

type HistoryIndexRequest =
  | { readonly kind: 'apply'; readonly change: HistoryIndexChange }
  | { readonly kind: 'recover'; readonly transactionId: string; readonly error: unknown };

export type HistoryIndexOutcome =
  | {
      readonly status: 'committed';
      readonly meta: SessionMeta;
      readonly removedResourceCount?: number;
      readonly error?: unknown;
      readonly recoveryRequired?: true;
    }
  | { readonly status: 'not-committed' | 'unknown'; readonly error: unknown };

/** Execute one journal replacement transaction while its caller holds maintenance. */
export async function replaceSessionHistory(
  meta: SessionMeta,
  prefix: readonly SessionRecord[],
  operation:
    | {
        kind: 'rollback';
        originalPaths: readonly string[];
        originalSegments: SessionMeta['segments'];
        originalPositions: ReadonlyMap<number, StateRecordPosition>;
      }
    | { kind: 'prune'; originalPaths: readonly string[] }
    | { kind: 'clear'; clearedAt: string },
  context: HistoryReplacementContext
): Promise<HistoryIndexOutcome> {
  const retained =
    operation.kind === 'rollback'
      ? prefix.filter((record) => record.type !== 'responses.continuation')
      : prefix;
  const targetDirectory =
    context.targetGeneration === undefined
      ? context.directory
      : join(context.sessionDirectory, 'v2', context.targetGeneration);
  // Rollback has already listed the active generation under its writer lease. Complete the
  // remaining discovery before creating staged files: a listing failure has no journal to recover.
  const originalPaths =
    operation.kind !== 'clear' ? operation.originalPaths : await context.segmentPaths();
  const retiredPaths = await retiredSessionPaths(
    context.sessionDirectory,
    context.directory,
    targetDirectory
  );
  const state = operation.kind !== 'clear' ? deriveExecutionState(retained) : undefined;
  const locators = state?.resume.state;
  const wantedPositions = new Set([
    state?.resume.compactSequence,
    state?.resume.todoSequence,
    ...(locators?.code ?? []),
    ...(locators?.extensions.map((entry) => entry.sequence) ?? [])
  ]);
  // Retained files keep their original byte positions. Rewritten files publish the newly
  // serialized positions so reads after rollback never have to re-scan a retained segment.
  const originals =
    operation.kind === 'prune'
      ? meta.segments
      : operation.kind === 'rollback'
        ? operation.originalSegments
        : undefined;
  if (originals && locators)
    for (const sequence of wantedPositions) {
      if (sequence === undefined) continue;
      const position =
        operation.kind === 'rollback'
          ? operation.originalPositions.get(sequence)
          : meta.resume?.state?.positions[sequence];
      if (position) locators.positions[sequence] = position;
    }
  const indexPosition: RecordPositionObserver = ({ sequence }, position) => {
    if (locators && wantedPositions.has(sequence)) locators.positions[sequence] = position;
  };
  const staged =
    originals && operation.kind !== 'clear'
      ? await stageRetainedSegments(
          targetDirectory,
          prefix,
          originals,
          indexPosition,
          operation.kind
        )
      : await stageSessionSegments(
          targetDirectory,
          retained,
          'rollback',
          state ? indexPosition : undefined
        );
  const transactionId = randomUUID();
  const targetNextSequence = operation.kind === 'clear' ? 2 : (retained.at(-1)?.sequence ?? 0) + 1;
  const journalKind = operation.kind === 'prune' ? 'rollback' : operation.kind;
  const contextualWorldStatePath = join(context.directory, CONTEXTUAL_WORLD_STATE_FILE);
  const contextualWorldStateBackup = `${contextualWorldStatePath}.${targetNextSequence}.${transactionId}.${journalKind}-backup`;
  const originalTransactionId = meta.storageTransactionId;
  const backups = originalPaths
    .filter((path) => !staged.reused?.has(basename(path)))
    .map((path) => ({
      path,
      backup: `${path}.${transactionId}.${journalKind}-backup`
    }));
  const transaction: SessionStorageTransaction = {
    version: 1,
    id: transactionId,
    // Prune uses the same file swaps as rollback, but does not retire the active world sidecar.
    kind: journalKind,
    originalSegments: backups.map((item) => basename(item.path)),
    stagedSegments: staged.files.map((item) => ({
      path: basename(item.path),
      temporary: basename(item.temporaryPath)
    })),
    sidecarBackup: basename(contextualWorldStateBackup),
    retiredPaths,
    ...(context.targetGeneration === undefined
      ? {}
      : { targetGeneration: context.targetGeneration })
  };
  let committed = false;
  let uncertain = false;
  const recover = (selected: boolean) =>
    recoverSessionStorageTransaction(
      context.directory,
      selected ? transactionId : originalTransactionId,
      context.sessionDirectory
    );
  try {
    await beginSessionStorageTransaction(context.directory, transaction);
    await syncJsonlDirectory(context.directory);
    if (operation.kind !== 'prune')
      await renameIfExists(contextualWorldStatePath, contextualWorldStateBackup);
    const generated = await stageUnreferencedImages(
      context.sessionDirectory,
      'generated_images',
      operation.kind !== 'clear' ? new Set(generatedImageFileNames(retained)) : new Set(),
      transactionId
    );
    const resources = await stageUnreferencedImages(
      context.directory,
      'resources',
      operation.kind !== 'clear' ? resourceFiles(retained) : new Set(),
      transactionId
    );
    const tools = await stageUnreferencedImages(
      context.directory,
      'tool_results',
      operation.kind !== 'clear' ? toolResultResourceFiles(retained) : new Set(),
      transactionId
    );
    for (const path of retiredPaths)
      await renameIfExists(
        join(context.sessionDirectory, path),
        retiredSessionTrashPath(context.sessionDirectory, path, transactionId)
      );
    await forEachTransactionFile(backups, (item) => rename(item.path, item.backup));
    for (const item of staged.files) {
      await rename(item.temporaryPath, item.path);
    }
    for (const directory of new Set([
      context.directory,
      context.sessionDirectory,
      targetDirectory,
      join(context.sessionDirectory, 'v2'),
      join(context.sessionDirectory, 'generated_images'),
      join(context.directory, 'resources'),
      join(context.directory, 'tool_results')
    ])) {
      try {
        await syncJsonlDirectory(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const title = operation.kind === 'rollback' ? retainedSessionTitle(retained, '') : '';
    const outcome = await context.settleIndex(
      {
        kind: 'apply',
        change: {
          transactionId,
          nextSequence: targetNextSequence,
          segments: staged.segments,
          ...(context.targetGeneration === undefined
            ? {}
            : { targetGeneration: context.targetGeneration }),
          ...(operation.kind !== 'clear'
            ? {
                kind: operation.kind,
                state: state!,
                ...(title ? { title } : {})
              }
            : { kind: 'clear' as const, clearedAt: operation.clearedAt })
        }
      },
      recover
    );
    if (outcome.status !== 'committed' || outcome.error !== undefined) {
      uncertain =
        outcome.status === 'unknown' ||
        (outcome.status === 'committed' && outcome.recoveryRequired === true);
      return outcome;
    }
    committed = true;
    try {
      // Prune keeps the world sidecar. With no retired generations, only these known
      // backups and resources remain; all staged segments are already canonical.
      if (operation.kind === 'prune' && retiredPaths.length === 0)
        await finishCommittedPrune(context.directory, backups, [
          ...generated,
          ...resources,
          ...tools
        ]);
      else await recover(true);
      if (operation.kind !== 'prune') return outcome;
      // Count payloads, not companion metadata files or the shared lookup index.
      let removedResourceCount = generated.length;
      for (const file of resources) if (file.to.endsWith('.bin')) removedResourceCount++;
      for (const file of tools) if (file.to.endsWith('.diff')) removedResourceCount++;
      return { ...outcome, removedResourceCount };
    } catch (error) {
      uncertain = true;
      return { status: 'committed', meta: outcome.meta, error, recoveryRequired: true } as const;
    }
  } catch (error) {
    if (committed) {
      uncertain = true;
      return { status: 'unknown', error } as const;
    }
    const outcome = await context.settleIndex({ kind: 'recover', transactionId, error }, recover);
    uncertain =
      outcome.status === 'unknown' ||
      (outcome.status === 'committed' && outcome.recoveryRequired === true);
    return outcome;
  } finally {
    if (!uncertain && !committed)
      await forEachTransactionFile(staged.files, (item) =>
        rm(item.temporaryPath, { force: true }).catch(() => undefined)
      );
  }
}

async function retiredSessionPaths(
  root: string,
  active: string,
  target: string
): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const paths = entries
    .filter(
      (entry) =>
        root !== active &&
        ((entry.isFile() &&
          (/^events-\d{6}\.jsonl$/u.test(entry.name) ||
            entry.name === 'context-world-state.json')) ||
          (entry.isDirectory() && ['resources', 'tool_results'].includes(entry.name)))
    )
    .map((entry) => entry.name);
  const generations = await readdir(join(root, 'v2'), { withFileTypes: true });
  for (const entry of generations) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/u.test(entry.name)) continue;
    const relative = `v2/${entry.name}`;
    if (join(root, relative) !== active && join(root, relative) !== target) paths.push(relative);
  }
  return paths;
}
