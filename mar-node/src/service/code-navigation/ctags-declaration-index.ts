import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { relative, resolve, sep } from 'node:path';
import {
  navigationLanguageForPath,
  navigationSymbolLineMatcher
} from '@myagentroam/code-navigation';
import { contributesDeclarations } from '@myagentroam/code-navigation/symbol-navigation';
import type { WorkspaceFileEntry } from '../../workspace/contracts.js';
import type { NodeWorkspace } from '../../workspace/contracts.js';
import { normalizeWorkspacePath } from '../../workspace/path-access.js';
import {
  bundledCtagsPath,
  BUNDLED_CTAGS_VERSION,
  repairBundledCtagsExecutable
} from '../../ctags-binary.js';
import { nodeLog } from '../../operational.js';
import {
  acquireBuild,
  buildIncrementalTags,
  ensurePrivateDirectory,
  generationCompatible,
  INDEX_OPTIONS_VERSION,
  INDEX_SCHEMA_VERSION,
  type IndexLocation,
  type IndexManifest,
  manifestEntry,
  readManifest,
  removeInactiveGenerations,
  runCtags,
  sourceDelta,
  sourceFingerprint,
  tagsAvailable,
  tagsPath
} from './ctags-index-storage.js';
import { compareTagNames, firstTagOffset, parseTag, readTagLine } from './ctags-query.js';
import {
  compareTargets,
  sourceFileFingerprint,
  validateSymbolTarget
} from './navigation-target-validator.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_INDEX_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_TAGS_BYTES = 512 * 1024 * 1024;
const MAX_CANDIDATES = 100;

export type SymbolIndexFailure = 'SYMBOL_INDEX_BUILD_FAILED' | 'SYMBOL_INDEX_LIMIT_EXCEEDED';

/** One filtered, fingerprint-bearing view of a workspace file snapshot. */
interface DeclarationInput {
  readonly root: string;
  readonly entries: readonly WorkspaceFileEntry[];
  /**
   * Exact-name admission for this snapshot, derived once with the entries.
   * Query-time tag filtering must use this set rather than rebuilding one per
   * hot request.
   */
  readonly eligiblePaths: ReadonlySet<string>;
  readonly sourceFingerprint: string;
  readonly sourceFiles: Readonly<Record<string, string>>;
  readonly truncated: boolean;
  readonly candidateScanMs: number;
}

interface DeclarationQuery {
  readonly symbol: string;
  readonly currentPath: string;
  readonly root: string;
  readonly eligiblePaths?: ReadonlySet<string>;
}

export interface DeclarationTarget {
  readonly path: string;
  readonly line: number;
  readonly kind: string | undefined;
  readonly scope: string | undefined;
  readonly preview: string;
}

export type WorkspaceSymbolIndexState = 'UNAVAILABLE' | 'BUILDING' | 'READY' | 'STALE' | 'FAILED';
/** A generation the caller may query, with whether it still matches disk. */
interface DeclarationGeneration {
  readonly manifest: IndexManifest;
  readonly sourceFiles: Readonly<Record<string, string>>;
  readonly tags: string;
  readonly current: boolean;
}

interface DeclarationIndexOptions {
  readonly nodeId: () => string;
  readonly ctagsExecutable?: () => string;
  readonly indexHome?: () => string;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: string;
  /** Narrow read-only view of the shared workspace file snapshot. */
  readonly files: DeclarationFileSource;
}

/**
 * The only dependency this owner has on the workspace file layer. Returning a
 * fresh snapshot is the caller's job; this module never scans directories and
 * never keeps entries alive beyond the derived projection's lifetime.
 */
interface DeclarationFileSource {
  /**
   * Invariant: every published snapshot is a new readonly array. Readers may
   * use array identity to cache a derivation for the snapshot's lifetime, and
   * never observe an array mutated in place.
   */
  readonly contentCandidates: (
    workspace: NodeWorkspace,
    requireFresh: boolean
  ) => Promise<{
    readonly entries: readonly WorkspaceFileEntry[];
    readonly truncated: boolean;
  }>;
  readonly peekContentCandidates: (
    workspace: NodeWorkspace
  ) => { readonly entries: readonly WorkspaceFileEntry[]; readonly truncated: boolean } | undefined;
  readonly refreshContentCandidates: (
    workspace: NodeWorkspace,
    requireFresh: boolean
  ) => Promise<void>;
}

/**
 * Owns the on-disk Ctags declaration index: the generation lifecycle, the
 * manifest, the incremental merge, and exact-name queries.
 *
 * This module deliberately knows nothing about file references, path
 * resolvers, or the front-end source policy. It consumes one already-derived
 * `DeclarationInput` per file snapshot, so a hot symbol query does not
 * re-filter or re-fingerprint the workspace, and a file-reference click never
 * reads a tag generation. Its state is the process-local build/location maps;
 * the caller decides when to prepare, refresh, or forget a workspace.
 */
export class CtagsDeclarationIndex {
  private readonly builds = new Map<string, Promise<void>>();
  private readonly preparations = new Map<string, Promise<void>>();
  private readonly candidateRefreshes = new Map<string, Promise<void>>();
  private readonly locations = new Map<string, IndexLocation>();
  private readonly failures = new Map<string, SymbolIndexFailure>();
  private readonly forgotten = new Set<string>();
  private readonly forceFreshCandidates = new Map<string, number>();
  /**
   * One derived declaration input per immutable file snapshot. A WeakMap keyed
   * by the snapshot array lets the shared `WorkspaceFileIndex` own eviction:
   * dropping a workspace index also drops this projection.
   */
  private readonly declaredInputs = new WeakMap<
    readonly WorkspaceFileEntry[],
    Promise<DeclarationInput>
  >();

  constructor(private readonly options: DeclarationIndexOptions) {}

  async available(): Promise<boolean> {
    const executable = this.executable();
    try {
      await access(executable, constants.X_OK);
      return true;
    } catch {
      if (this.options.ctagsExecutable !== undefined) return false;
      try {
        await repairBundledCtagsExecutable(
          this.options.platform ?? process.platform,
          this.options.architecture ?? process.arch
        );
        await access(executable, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }
  }

  private async location(workspaceRoot: string, workspaceId: string): Promise<IndexLocation> {
    const path = normalizeWorkspacePath(await realpath(workspaceRoot));
    const hash = createHash('sha256').update(path).digest('hex');
    const nodeId = this.options.nodeId();
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(nodeId)) throw new Error('SYMBOL_INDEX_UNAVAILABLE');
    const base = this.options.indexHome?.() ?? resolve(homedir(), '.mar', 'workspace-indexes');
    const nodeDirectory = resolve(base, nodeId);
    const directory = resolve(nodeDirectory, hash);
    if (
      relative(nodeDirectory, directory)
        .split(sep)
        .some((part) => part === '..')
    )
      throw new Error('SYMBOL_INDEX_UNAVAILABLE');
    const location = {
      directory,
      manifest: resolve(directory, 'manifest.json'),
      generations: resolve(directory, 'generations')
    };
    this.locations.set(workspaceId, location);
    this.forgotten.delete(directory);
    return location;
  }

  /** A generation that may still answer `STALE`, or `undefined` before any build. */
  private async readGeneration(
    location: IndexLocation
  ): Promise<DeclarationGeneration | undefined> {
    const manifest = await readManifest(location.manifest);
    const tags =
      manifest === undefined
        ? undefined
        : await tagsPath(location, manifest).catch(() => undefined);
    if (
      manifest === undefined ||
      tags === undefined ||
      manifest.sourceFiles === undefined ||
      !(await tagsAvailable(tags))
    )
      return undefined;
    return {
      manifest,
      tags,
      sourceFiles: manifest.sourceFiles,
      current: generationCompatible(manifest)
    };
  }

  /**
   * Filters one shared file snapshot into index inputs. The filter, sort and
   * fingerprint pass runs once per snapshot; callers retain the result.
   */
  private inputFromEntries(
    root: string,
    candidates: readonly WorkspaceFileEntry[],
    truncated: boolean,
    candidateScanMs: number
  ): DeclarationInput {
    const entries = candidates
      .filter(indexableEntry)
      .sort((left, right) => left.path.localeCompare(right.path));
    let bytes = 0;
    const bounded: WorkspaceFileEntry[] = [];
    for (const entry of entries) {
      if (entry.size === null || bytes + entry.size > MAX_INDEX_BYTES) break;
      bytes += entry.size;
      bounded.push(entry);
    }
    const sourceFiles = Object.fromEntries(
      bounded.map((entry) => [entry.path, sourceFileFingerprint(entry.size!, entry.modifiedAt)])
    );
    return {
      root,
      entries: bounded,
      eligiblePaths: new Set(bounded.map((entry) => entry.path)),
      sourceFingerprint: sourceFingerprint(bounded),
      sourceFiles,
      truncated: truncated || bounded.length !== entries.length,
      candidateScanMs
    };
  }

  /** Starts a build before a cold foreground query returns `BUILDING`. */
  private startPreparation(workspace: NodeWorkspace, location: IndexLocation): void {
    if (this.builds.has(location.directory) || this.preparations.has(location.directory)) return;
    const preparation = this.declarationInput(workspace, true)
      .then((prepared) => {
        if (this.forgotten.has(location.directory)) return;
        return this.ensureBuild(prepared, location);
      })
      .catch((error: unknown) => this.recordBuildFailure(location, error))
      .finally(() => {
        if (this.preparations.get(location.directory) === preparation)
          this.preparations.delete(location.directory);
      });
    this.preparations.set(location.directory, preparation);
  }

  private startBuild(
    input: DeclarationInput,
    location: IndexLocation,
    previous?: IndexManifest
  ): void {
    void this.ensureBuild(input, location, previous).catch((error: unknown) =>
      this.recordBuildFailure(location, error, input)
    );
  }

  private recordBuildFailure(
    location: IndexLocation,
    error: unknown,
    input?: DeclarationInput
  ): void {
    const failure = buildFailure(error);
    this.failures.set(location.directory, failure);
    nodeLog('workspace.code_navigation.index.failed', {
      nodeId: this.options.nodeId(),
      failureCode: failure,
      sourceFiles: input?.entries.length ?? 0,
      candidateScanMs: input?.candidateScanMs ?? 0
    });
  }

  private takeFailure(location: IndexLocation): SymbolIndexFailure | undefined {
    const failure = this.failures.get(location.directory);
    if (failure !== undefined) this.failures.delete(location.directory);
    return failure;
  }

  forget(workspaceId: string): void {
    const location = this.locations.get(workspaceId);
    this.locations.delete(workspaceId);
    this.forceFreshCandidates.delete(workspaceId);
    if (location === undefined) return;
    this.failures.delete(location.directory);
    this.forgotten.add(location.directory);
    if (!this.builds.has(location.directory))
      void rm(location.directory, { recursive: true, force: true });
  }

  /** A Node-originated write makes the next background refresh authoritative. */
  invalidate(workspaceId: string): void {
    this.forceFreshCandidates.set(
      workspaceId,
      (this.forceFreshCandidates.get(workspaceId) ?? 0) + 1
    );
  }

  /**
   * Prepares the declaration index for a symbol-capable source. Returns the
   * caller-visible state; a cold query starts one single-flight build.
   */
  async prepare(
    workspace: NodeWorkspace
  ): Promise<{ readonly state: WorkspaceSymbolIndexState; readonly failure?: SymbolIndexFailure }> {
    if (!(await this.available())) return { state: 'UNAVAILABLE' };
    const location = await this.location(workspace.path, workspace.id);
    const cachedCandidates = this.options.files.peekContentCandidates(workspace);
    const forceRefreshGeneration = this.forceFreshCandidates.get(workspace.id);
    const generation = await this.readGeneration(location);
    if (generation !== undefined) {
      if (
        !generation.current ||
        cachedCandidates === undefined ||
        forceRefreshGeneration !== undefined
      )
        this.refreshInBackground(workspace, location, {
          requireFresh: forceRefreshGeneration !== undefined,
          // A forced refresh only obtains a new input; it does not itself
          // require a rebuild when the input is unchanged.
          mustBuild: !generation.current,
          forceRefreshGeneration
        });
      return { state: generation.current ? 'READY' : 'STALE' };
    }
    const failure = this.takeFailure(location);
    if (failure !== undefined) return { state: 'FAILED', failure };
    this.startPreparation(workspace, location);
    return { state: 'BUILDING' };
  }

  /**
   * Answers a symbol declaration query. `UNAVAILABLE` and `BUILDING` are the
   * only states without targets; a stale generation still answers after
   * per-target revalidation and triggers one background refresh.
   */
  async query(
    workspace: NodeWorkspace,
    currentPath: string,
    symbol: string
  ): Promise<{
    readonly state: WorkspaceSymbolIndexState;
    /** All verified hits within the lookup budget, before the response limit. */
    readonly verifiedTargets: readonly DeclarationTarget[];
    readonly truncated: boolean;
    /** Reference search needs a live snapshot and non-clipped declaration lookup. */
    readonly referenceLookup: 'READY' | 'PERSISTED' | 'TRUNCATED';
    readonly failure?: SymbolIndexFailure;
  }> {
    if (!(await this.available()))
      return {
        state: 'UNAVAILABLE',
        verifiedTargets: [],
        truncated: false,
        referenceLookup: 'READY'
      };
    const location = await this.location(workspace.path, workspace.id);
    const cachedCandidates = this.options.files.peekContentCandidates(workspace);
    const forceRefreshGeneration = this.forceFreshCandidates.get(workspace.id);
    const generation = await this.readGeneration(location);
    if (
      generation === undefined ||
      !generation.current ||
      cachedCandidates === undefined ||
      forceRefreshGeneration !== undefined
    ) {
      if (generation === undefined && cachedCandidates === undefined) {
        const failure = this.takeFailure(location);
        if (failure !== undefined)
          return {
            state: 'FAILED',
            verifiedTargets: [],
            truncated: false,
            referenceLookup: 'READY',
            failure
          };
        this.startPreparation(workspace, location);
        return {
          state: 'BUILDING',
          verifiedTargets: [],
          truncated: false,
          referenceLookup: 'READY'
        };
      }
      if (generation !== undefined) {
        const { verifiedTargets, truncated } = await this.findTargets(generation, {
          symbol,
          currentPath,
          root: await realpath(workspace.path)
        });
        this.refreshInBackground(workspace, location, {
          requireFresh: forceRefreshGeneration !== undefined,
          mustBuild: !generation.current,
          forceRefreshGeneration
        });
        return {
          state: 'STALE',
          verifiedTargets,
          truncated: truncated || generation.manifest.truncated,
          referenceLookup: 'PERSISTED'
        };
      }
    }
    const current =
      generation !== undefined && generation.current && cachedCandidates !== undefined;
    const prepared = await this.declarationInput(workspace, !current);
    if (!current) {
      const failure = this.takeFailure(location);
      if (failure !== undefined)
        return {
          state: 'FAILED',
          verifiedTargets: [],
          truncated: prepared.truncated,
          referenceLookup: 'READY',
          failure
        };
      this.startBuild(prepared, location);
      return {
        state: 'BUILDING',
        verifiedTargets: [],
        truncated: prepared.truncated,
        referenceLookup: 'READY'
      };
    }
    const fresh = generation.manifest.sourceFingerprint === prepared.sourceFingerprint;
    const { verifiedTargets, truncated } = await this.findTargets(generation, {
      symbol,
      currentPath,
      root: prepared.root,
      eligiblePaths: prepared.eligiblePaths
    });
    if (!fresh) {
      if (verifiedTargets.length === 0) {
        const failure = this.takeFailure(location);
        if (failure !== undefined)
          return {
            state: 'FAILED',
            verifiedTargets: [],
            truncated: false,
            referenceLookup: 'READY',
            failure
          };
        this.startBuild(prepared, location, generation.manifest);
        return {
          state: 'BUILDING',
          verifiedTargets: [],
          truncated: prepared.truncated,
          referenceLookup: 'READY'
        };
      }
      this.startBuild(prepared, location, generation.manifest);
    }
    return {
      state: fresh ? 'READY' : 'STALE',
      verifiedTargets,
      // READY is derived from the current snapshot, so its truncation flag must
      // follow that snapshot. A stale generation keeps its own manifest flag.
      truncated: truncated || prepared.truncated || (!fresh && generation.manifest.truncated),
      // A name was skipped before validation; treating that line as a use
      // would turn another declaration into a reference.
      referenceLookup: truncated ? 'TRUNCATED' : 'READY'
    };
  }

  /** Exact-name lookup followed by per-target workspace validation. */
  private async findTargets(
    generation: DeclarationGeneration,
    query: DeclarationQuery
  ): Promise<{
    readonly verifiedTargets: readonly DeclarationTarget[];
    readonly truncated: boolean;
  }> {
    const handle = await open(generation.tags, 'r');
    try {
      // Ctags strips '$' from SCSS variable tags, but workspace-wide queries
      // have no source language and must also keep exact names from other languages.
      const scssName = query.symbol.startsWith('$') ? query.symbol.slice(1) : undefined;
      const names =
        scssName !== undefined && navigationLanguageForPath(query.currentPath)?.id === 'scss'
          ? [scssName]
          : [query.symbol];
      if (query.currentPath === '.' && scssName) names.push(scssName);
      const matcherForPath = navigationSymbolLineMatcher(query.symbol);
      const size = (await handle.stat()).size;
      const records = [];
      let truncated = false;
      lookup: for (const name of names) {
        let offset = await firstTagOffset(handle, size, name);
        while (offset < size) {
          const line = await readTagLine(handle, offset, size);
          if (line === undefined) break;
          offset = line.nextOffset;
          const tag = parseTag(line.text);
          if (tag === undefined || tag.name !== name) {
            if (tag !== undefined && compareTagNames(tag.name, name) > 0) break;
            continue;
          }
          if (
            name !== query.symbol &&
            (tag.kind !== 'variable' || navigationLanguageForPath(tag.path)?.id !== 'scss')
          )
            continue;
          const fingerprint = Object.hasOwn(generation.sourceFiles, tag.path)
            ? generation.sourceFiles[tag.path]
            : undefined;
          if (fingerprint === undefined) continue;
          if (query.eligiblePaths === undefined) {
            // Without a live snapshot a persisted generation still obeys the
            // current admission policy. Recheck only matching tags, not the
            // entire manifest on each STALE query.
            const entry = manifestEntry(tag.path, fingerprint);
            if (entry === undefined || !indexableEntry(entry)) continue;
          } else if (!query.eligiblePaths.has(tag.path)) continue;
          // Share the budget across both names, including records that later
          // fail source validation. A further eligible hit means truncation.
          if (records.length === MAX_CANDIDATES) {
            truncated = true;
            break lookup;
          }
          records.push({ tag, fingerprint });
        }
      }
      const valid = await Promise.all(
        records.map(async ({ tag, fingerprint }) => ({
          record: tag,
          // A live snapshot may be behind an external write, or newer than the
          // tags. The per-file fingerprint must belong to the queried generation.
          preview: await validateSymbolTarget(
            query.root,
            tag,
            matcherForPath(tag.path).matchColumn,
            fingerprint
          )
        }))
      );
      const verifiedTargets = valid
        .flatMap(({ record, preview }) => (preview === undefined ? [] : [{ ...record, preview }]))
        .sort((left, right) => compareTargets(left, right, query.currentPath))
        .map(({ path, line, kind, scope, preview }) => ({ path, line, kind, scope, preview }));
      return { verifiedTargets, truncated };
    } finally {
      await handle.close();
    }
  }

  private executable(): string {
    return (
      this.options.ctagsExecutable?.() ??
      bundledCtagsPath(
        this.options.platform ?? process.platform,
        this.options.architecture ?? process.arch
      )
    );
  }

  /**
   * Returns the derived declaration input for the current shared snapshot.
   * A hot query with the same snapshot array reuses the previous derivation;
   * a new snapshot derives once and is cached under that array.
   */
  private async declarationInput(
    workspace: NodeWorkspace,
    requireFresh: boolean
  ): Promise<DeclarationInput> {
    const startedAt = Date.now();
    const candidates = await this.options.files.contentCandidates(workspace, requireFresh);
    const cached = this.declaredInputs.get(candidates.entries);
    if (cached !== undefined) return cached;
    const input = realpath(workspace.path).then((root) =>
      this.inputFromEntries(root, candidates.entries, candidates.truncated, Date.now() - startedAt)
    );
    this.declaredInputs.set(candidates.entries, input);
    return input;
  }

  /**
   * Refreshes the shared candidate snapshot and builds only when the input
   * actually changed. `mustBuild` still covers an absent or incompatible
   * generation; a forced refresh by itself is not a rebuild reason.
   */
  private refreshInBackground(
    workspace: NodeWorkspace,
    location: IndexLocation,
    options: {
      readonly requireFresh: boolean;
      readonly mustBuild: boolean;
      readonly forceRefreshGeneration: number | undefined;
    }
  ): void {
    if (this.candidateRefreshes.has(location.directory)) return;
    const startedAt = Date.now();
    const refresh = this.options.files
      .refreshContentCandidates(workspace, options.requireFresh)
      .then(async () => {
        const prepared = await this.declarationInput(workspace, false);
        const generated = await this.readGeneration(location);
        const changed =
          generated === undefined ||
          prepared.sourceFingerprint !== generated.manifest.sourceFingerprint;
        nodeLog('workspace.code_navigation.candidates.refreshed', {
          nodeId: this.options.nodeId(),
          sourceFiles: prepared.entries.length,
          candidateScanMs: prepared.candidateScanMs,
          elapsedMs: Date.now() - startedAt,
          changed
        });
        // An incompatible generation must not become the incremental base.
        if (changed || options.mustBuild)
          this.startBuild(
            prepared,
            location,
            generated !== undefined && generated.current ? generated.manifest : undefined
          );
        if (
          options.forceRefreshGeneration !== undefined &&
          this.forceFreshCandidates.get(workspace.id) === options.forceRefreshGeneration
        )
          this.forceFreshCandidates.delete(workspace.id);
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.candidateRefreshes.get(location.directory) === refresh)
          this.candidateRefreshes.delete(location.directory);
      });
    this.candidateRefreshes.set(location.directory, refresh);
  }

  private ensureBuild(
    input: DeclarationInput,
    location: IndexLocation,
    previous?: IndexManifest
  ): Promise<void> {
    const active = this.builds.get(location.directory);
    if (active !== undefined) return active;
    const build = this.build(input, location, previous).finally(async () => {
      if (this.builds.get(location.directory) === build) this.builds.delete(location.directory);
      if (this.forgotten.delete(location.directory))
        await rm(location.directory, { recursive: true, force: true });
    });
    this.builds.set(location.directory, build);
    return build;
  }

  private async build(
    input: DeclarationInput,
    location: IndexLocation,
    previous?: IndexManifest
  ): Promise<void> {
    const startedAt = Date.now();
    const executable = this.executable();
    await access(executable, constants.X_OK);
    await ensurePrivateDirectory(location.directory);
    await ensurePrivateDirectory(location.generations);
    const generation = randomUUID();
    const staging = resolve(location.generations, `${generation}.staging`);
    const committed = resolve(location.generations, generation);
    try {
      await ensurePrivateDirectory(staging);
      const fileList = resolve(staging, 'files.list');
      const tags = resolve(staging, 'tags');
      const oldTags =
        previous?.sourceFiles === undefined
          ? undefined
          : await tagsPath(location, previous).catch(() => undefined);
      const delta =
        oldTags === undefined || previous?.sourceFiles === undefined
          ? undefined
          : sourceDelta(previous.sourceFiles, input.sourceFiles);
      let ctagsMs: number;
      let mode: 'full' | 'incremental';
      if (delta === undefined || delta.changed.length + delta.removed.length > 1024) {
        mode = 'full';
        await writeFile(fileList, input.entries.map((entry) => entry.path).join('\n'), {
          encoding: 'utf8',
          mode: 0o600
        });
        const release = await acquireBuild();
        try {
          ctagsMs = await runCtags(executable, input.root, fileList, tags);
        } finally {
          release();
        }
      } else {
        mode = 'incremental';
        ctagsMs = await buildIncrementalTags(
          executable,
          input.root,
          oldTags!,
          delta,
          staging,
          tags
        );
      }
      const tagsMetadata = await stat(tags);
      if (!tagsMetadata.isFile() || tagsMetadata.size > MAX_TAGS_BYTES)
        throw new Error('SYMBOL_INDEX_LIMIT_EXCEEDED');
      if (this.forgotten.has(location.directory)) return;
      await rename(staging, committed);
      const manifest: IndexManifest = {
        schemaVersion: INDEX_SCHEMA_VERSION,
        optionsVersion: INDEX_OPTIONS_VERSION,
        ctagsVersion: BUNDLED_CTAGS_VERSION,
        sourceFingerprint: input.sourceFingerprint,
        sourceFiles: input.sourceFiles,
        truncated: input.truncated,
        generation
      };
      const manifestNext = resolve(location.directory, `manifest.${generation}.next.json`);
      await writeFile(manifestNext, JSON.stringify(manifest), { encoding: 'utf8', mode: 0o600 });
      await rename(manifestNext, location.manifest);
      this.failures.delete(location.directory);
      await removeInactiveGenerations(location.generations, generation);
      nodeLog('workspace.code_navigation.index.completed', {
        nodeId: this.options.nodeId(),
        mode,
        sourceFiles: input.entries.length,
        sourceBytes: input.entries.reduce((total, entry) => total + (entry.size ?? 0), 0),
        candidateScanMs: input.candidateScanMs,
        ctagsMs,
        tagsBytes: tagsMetadata.size,
        elapsedMs: Date.now() - startedAt
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

function buildFailure(error: unknown): SymbolIndexFailure {
  return error instanceof Error && error.message === 'SYMBOL_INDEX_LIMIT_EXCEEDED'
    ? 'SYMBOL_INDEX_LIMIT_EXCEEDED'
    : 'SYMBOL_INDEX_BUILD_FAILED';
}

/**
 * One product policy for "this file may contribute declarations", applied to
 * both new snapshots and tag candidates from a persisted generation. Markdown
 * is the explicit exception: its generated Ctags mapping exists, but headings
 * are document anchors, not code definitions.
 */
function indexableEntry(entry: WorkspaceFileEntry): boolean {
  return (
    entry.size !== null &&
    entry.size <= MAX_SOURCE_BYTES &&
    contributesDeclarations(entry.path) &&
    !entry.path.includes('\n') &&
    !entry.path.includes('\r')
  );
}
