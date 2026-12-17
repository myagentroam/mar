import { isForkBoundary } from '../../record-projection.js';
import { markupText } from '../../../prompts/markup.js';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { recoverInlineMediaState } from '../../inline-media.js';
import {
  prepareToolResultResources,
  writeToolResultResourceIndex,
  type ToolResourceLocator
} from '../../tool-result-resources.js';
import {
  isCompactCheckpoint,
  needsLegacyStateRecovery,
  executionModelFromRecord,
  prunedUserTurns
} from '../execution-state.js';
import type { SessionMeta, SessionRecord } from '../types.js';
import { emptyStateLocators, type StateRecordPosition } from '../state-baseline.js';
import { syncJsonlDirectory } from './fs-durability.js';
import { forkedPayload, stageSessionSegments } from './history.js';
import { copyGeneratedImages, generatedImageFileNames } from './images.js';
import { sessionDirectoryExists } from './open-recovery.js';
import { copyResources } from './resources.js';

/** Materialize a private branch from the locked source prefix; the Store owns index publication. */
export async function forkSessionOperation(
  source: SessionMeta,
  prefix: readonly SessionRecord[],
  title: string,
  resources: { generatedImageRoot: string; notice: string | undefined } | { notice: string },
  sourceDirectory: string,
  owner: {
    begin(target: SessionMeta): Promise<{ directory: string; release(): Promise<void> }>;
    indexRecord(target: SessionMeta, record: SessionRecord, position: StateRecordPosition): void;
    publish(target: SessionMeta): Promise<void>;
    reject(target: SessionMeta, error: unknown): Promise<boolean>;
  }
) {
  const sourceSessionId = source.id;
  const createdAt = new Date().toISOString();
  const targetId = randomUUID();
  const generation = randomUUID();
  const target: SessionMeta = {
    id: targetId,
    title,
    workspace: source.workspace,
    createdAt,
    lastActivityAt: createdAt,
    source: { type: 'user' },
    storage: { encoding: 2, generation },
    stateFormat: 1,
    nextSequence: 1,
    automaticTitlePending: false,
    resume: {
      version: 1,
      userTurns: 0,
      todoRevision: 0,
      state: emptyStateLocators(),
      executionModelIndexed: true,
      firstUserMessageIndexed: true
    },
    segments: []
  };
  const original = prefix[0]?.payload as { firstRetainedSequence?: number };
  const pruned = original?.firstRetainedSequence !== undefined;
  const retired = prunedUserTurns(prefix[0]);
  if (pruned) target.resume!.userTurns = retired;
  const publication = await owner.begin(target);
  const targetDirectory = join(publication.directory, 'v2', generation);
  let discard = false;
  let failed = false;
  try {
    await mkdir(join(publication.directory, 'v2'), { mode: 0o700 });
    await mkdir(targetDirectory, { mode: 0o700 });
    await syncJsonlDirectory(join(publication.directory, 'v2'));
    await syncJsonlDirectory(publication.directory);
    const copied: SessionRecord[] = [
      {
        recordId: randomUUID(),
        sequence: 1,
        timestamp: createdAt,
        sessionId: target.id,
        type: 'session.created',
        payload: {
          title: target.title,
          workspace: target.workspace,
          automaticTitle: false,
          source: target.source,
          ...(pruned
            ? {
                firstRetainedSequence: 2,
                prunedUserTurns: retired,
                ...executionModelFromRecord(prefix[0]!)
              }
            : {})
        }
      }
    ];
    const retained = prefix.slice(1);
    const resourcesByOwner = new Map<string, Array<{ resourceRef: string; bytes: Buffer }>>();
    for (const [resourceRef, { owner, bytes }] of await prepareToolResultResources(
      sourceDirectory,
      retained
    )) {
      const resources = resourcesByOwner.get(owner) ?? [];
      resources.push({ resourceRef, bytes });
      resourcesByOwner.set(owner, resources);
    }
    const resourceLocators = new Map<string, ToolResourceLocator>();
    const inlineState = recoverInlineMediaState(retained);
    const stateAnchor =
      inlineState &&
      retained.findLast(
        (record) => record.type === 'resource.window' || record.type === 'compact.completed'
      );
    const forkIdentities = new Map<string, { recordId: string; sequence: number }>();
    // Only the first retained checkpoint can own receipts whose original journal rows
    // were removed. Remap those private identities without inventing visible user turns.
    if (pruned && isCompactCheckpoint(retained[0])) {
      const baseline = retained[0]!.payload as {
        pendingInputs?: SessionRecord[];
        retainedModelContext?: { inputRef?: string; metadata?: { recordId?: string } }[];
      };
      for (const input of baseline.pendingInputs ?? [])
        forkIdentities.set(input.recordId, { recordId: randomUUID(), sequence: 1 });
      for (const item of baseline.retainedModelContext ?? []) {
        const ref = item.inputRef ?? item.metadata?.recordId;
        if (ref && !forkIdentities.has(ref))
          forkIdentities.set(ref, { recordId: randomUUID(), sequence: 1 });
      }
    }
    for (const record of retained) {
      if (
        record.type === 'context.gc.completed' ||
        record.type === 'compact.prepared' ||
        record.type === 'responses.continuation' ||
        record.type === 'tool.resource'
      )
        continue;
      const pendingLocators: Array<{ resourceRef: string; bodySequences: number[] }> = [];
      for (const { resourceRef, bytes } of resourcesByOwner.get(record.recordId) ?? []) {
        const bodySequences: number[] = [];
        // Small private records share normal segment durability and rollback boundaries.
        for (let offset = 0; offset < Math.max(1, bytes.length); offset += 1024 * 1024) {
          const sequence = copied.length + 1;
          bodySequences.push(sequence);
          copied.push({
            recordId: randomUUID(),
            sequence,
            sessionId: target.id,
            type: 'tool.resource',
            payload: {
              resourceRef,
              dataBase64: bytes.subarray(offset, offset + 1024 * 1024).toString('base64')
            },
            ...(record.executionId === undefined ? {} : { executionId: record.executionId }),
            ...(record.turnId === undefined ? {} : { turnId: record.turnId }),
            timestamp: record.timestamp
          });
        }
        pendingLocators.push({ resourceRef, bodySequences });
      }
      resourcesByOwner.delete(record.recordId);
      const identity = { recordId: randomUUID(), sequence: copied.length + 1 };
      for (const { resourceRef, bodySequences } of pendingLocators)
        resourceLocators.set(resourceRef, { ...identity, bodySequences });
      forkIdentities.set(record.recordId, identity);
      copied.push({
        ...identity,
        sessionId: target.id,
        type: record.type,
        payload: forkedPayload(
          record.type,
          record === stateAnchor
            ? record.type === 'resource.window'
              ? inlineState
              : {
                  ...(record.payload as Record<string, unknown>),
                  inlineMediaState: inlineState
                }
            : record.payload,
          sourceSessionId,
          target.id,
          title,
          forkIdentities,
          !('generatedImageRoot' in resources)
        ),
        ...(record.executionId === undefined ? {} : { executionId: record.executionId }),
        ...(record.turnId === undefined ? {} : { turnId: record.turnId }),
        timestamp: record.timestamp
      });
    }
    // Keep the boundary in durable model context, never as an executable user turn.
    if (resources.notice !== undefined) {
      // Re-forking at the same cut replaces the inherited notice. Earlier cuts stay intact.
      while (isForkBoundary(copied.at(-1))) copied.pop();
      const turnId = copied.findLast((record) => record.turnId !== undefined)?.turnId;
      copied.push({
        recordId: randomUUID(),
        sequence: copied.length + 1,
        timestamp: createdAt,
        sessionId: target.id,
        ...(turnId === undefined ? {} : { turnId }),
        type: 'model.context',
        payload: {
          role: 'user',
          contextKind: 'contextual',
          forkBoundary: true,
          content: markupText('mar_fork', '\n' + resources.notice + '\n')
        }
      });
    }
    // A fork is unpublished until every segment and referenced image is durable.
    const staged = await stageSessionSegments(targetDirectory, copied, 'fork', (record, position) =>
      owner.indexRecord(target, record, position)
    );
    if (needsLegacyStateRecovery(copied.findLast(isCompactCheckpoint), target.resume?.state))
      delete target.stateFormat;
    for (const file of staged.files) await rename(file.temporaryPath, file.path);
    target.segments = staged.segments;
    target.nextSequence = copied.length + 1;
    await writeToolResultResourceIndex(targetDirectory, resourceLocators);
    if ('generatedImageRoot' in resources) {
      await copyGeneratedImages(
        resources.generatedImageRoot,
        publication.directory,
        generatedImageFileNames(retained)
      );
      await copyResources(sourceDirectory, targetDirectory, retained);
    }
    for (const path of [
      join(targetDirectory, 'resources'),
      join(targetDirectory, 'tool_results'),
      join(publication.directory, 'generated_images')
    ])
      if (await sessionDirectoryExists(path)) await syncJsonlDirectory(path);
    await syncJsonlDirectory(targetDirectory);
    await syncJsonlDirectory(publication.directory);
    target.lastActivityAt = target.createdAt;
    await owner.publish(target);
    await rm(join(publication.directory, 'publication-pending'), { force: true });
    return {
      id: target.id,
      title: target.title,
      workspace: target.workspace,
      createdAt: target.createdAt,
      lastActivityAt: target.createdAt,
      source: target.source
    };
  } catch (error) {
    failed = true;
    discard = await owner.reject(target, error).catch(() => false);
    throw error;
  } finally {
    const cleanup = async () => {
      try {
        await publication.release();
      } finally {
        if (discard) await rm(publication.directory, { recursive: true, force: true });
      }
    };
    if (failed) await cleanup().catch(() => undefined);
    else await cleanup();
  }
}
