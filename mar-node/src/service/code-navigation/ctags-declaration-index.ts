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
import type { WorkspaceSymbolReference } from '@myagentroam/protocol';
import type { WorkspaceFileEntry } from '../../workspace/contracts.js';
import type { NodeWorkspace } from '../../workspace/contracts.js';
import { normalizeWorkspacePath } from '../../workspace/path-access.js';
import { workspaceSearchExcludes } from '../../workspace/workspace-search-excludes.js';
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
import { compareTagNames, parseTag, TagReader } from './ctags-query.js';
import {
  compareTargets,
  sourceFileFingerprint,
  validateSymbolTarget,
  type NavigationTagRecord
} from './navigation-target-validator.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_INDEX_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_TAGS_BYTES = 512 * 1024 * 1024;
const MAX_CANDIDATES = 100;
const MAX_MATCHING_TAGS = 2048;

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
  readonly includeReferences: boolean;
}

export interface DeclarationTarget {
  readonly path: string;
  readonly line: number;
  readonly kind: string | undefined;
  readonly scope: string | undefined;
  readonly preview: string;
}

interface VerifiedSymbolTargets {
  readonly verifiedTargets: readonly DeclarationTarget[];
  readonly references: readonly WorkspaceSymbolReference[];
  readonly truncated: boolean;
}

const EMPTY_SYMBOL_TARGETS: VerifiedSymbolTargets = {
  verifiedTargets: [],
  references: [],
  truncated: false
};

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
  // Cache only the parsed manifest. A snapshot change, replacement or in-place
  // edit invalidates it; query hits are still checked against the actual files.
  private readonly manifests = new WeakMap<
    readonly WorkspaceFileEntry[],
    { key: string; read: Promise<IndexManifest | undefined> }
  >();
  private readonly builds = new Map<string, Promise<void>>();
  private readonly preparations = new Map<string, Promise<void>>();
  private readonly candidateRefreshes = new Map<string, Promise<void>>();
  private readonly locations = new Map<string, IndexLocation>();
  private readonly failures = new Map<string, SymbolIndexFailure>();
  // An oversized tags file is deterministic for the same declaration input.
  // Keep the fingerprint, not the snapshot, across file-index refreshes.
  private readonly limitedInputs = new Map<string, string>();
  // Builds share a directory lock, not a lifetime. Re-registering the same path
  // must not revive a retired build or let it publish a capacity failure.
  private readonly forgotten = new WeakSet<IndexLocation>();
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
    const registered = this.locations.get(workspaceId);
    if (registered?.directory === directory) return registered;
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
    return location;
  }

  private async manifest(
    path: string,
    entries?: readonly WorkspaceFileEntry[]
  ): Promise<IndexManifest | undefined> {
    if (!entries) return readManifest(path);
    const metadata = await stat(path, { bigint: true }).catch(() => undefined);
    if (!metadata) return undefined;
    const key = `${path}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}:${metadata.birthtimeNs}`;
    const cached = this.manifests.get(entries);
    if (cached?.key === key) return cached.read;
    const read = readManifest(path);
    this.manifests.set(entries, { key, read });
    const manifest = await read;
    if (!manifest && this.manifests.get(entries)?.read === read) this.manifests.delete(entries);
    return manifest;
  }

  /** A generation that may still answer `STALE`, or `undefined` before any build. */
  private async readGeneration(
    location: IndexLocation,
    entries?: readonly WorkspaceFileEntry[]
  ): Promise<DeclarationGeneration | undefined> {
    const manifest = await this.manifest(location.manifest, entries);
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
        if (this.forgotten.has(location)) return;
        return this.ensureBuild(prepared, location).catch((error: unknown) =>
          this.recordBuildFailure(location, error, prepared)
        );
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
    if (this.builds.has(location.directory)) return;
    void this.ensureBuild(input, location, previous).catch((error: unknown) =>
      this.recordBuildFailure(location, error, input)
    );
  }

  private recordBuildFailure(
    location: IndexLocation,
    error: unknown,
    input?: DeclarationInput
  ): void {
    if (this.forgotten.has(location)) return;
    const failure = buildFailure(error);
    if (failure !== 'SYMBOL_INDEX_LIMIT_EXCEEDED') this.failures.set(location.directory, failure);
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

  /** Preparation and lookup must agree on whether the current input can be retried. */
  private async snapshot(workspace: NodeWorkspace) {
    const location = await this.location(workspace.path, workspace.id);
    const candidates = this.options.files.peekContentCandidates(workspace);
    const forceRefreshGeneration = this.forceFreshCandidates.get(workspace.id);
    const generation = await this.readGeneration(location, candidates?.entries);
    const failed = this.limitedInputs.get(location.directory);
    // Do not load a cold index, or compare a forced refresh against the old snapshot.
    const input =
      failed !== undefined && candidates && (!generation || forceRefreshGeneration === undefined)
        ? await this.declarationInput(workspace, false)
        : undefined;
    const limited =
      input !== undefined &&
      input.sourceFingerprint === failed &&
      !(generation?.current && generation.manifest.sourceFingerprint === failed);
    return { location, candidates, forceRefreshGeneration, generation, input, limited };
  }

  forget(workspaceId: string): void {
    const location = this.locations.get(workspaceId);
    this.locations.delete(workspaceId);
    this.forceFreshCandidates.delete(workspaceId);
    if (location === undefined) return;
    this.failures.delete(location.directory);
    this.limitedInputs.delete(location.directory);
    this.forgotten.add(location);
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
    const { location, candidates, forceRefreshGeneration, generation, input, limited } =
      await this.snapshot(workspace);
    if (limited) return { state: 'FAILED', failure: 'SYMBOL_INDEX_LIMIT_EXCEEDED' };
    // A compatible old generation is not necessarily current for the new input.
    if (
      input &&
      generation?.current &&
      input.sourceFingerprint !== generation.manifest.sourceFingerprint
    ) {
      this.startBuild(input, location, generation.manifest);
      return { state: 'STALE' };
    }
    if (generation !== undefined) {
      if (!generation.current || candidates === undefined || forceRefreshGeneration !== undefined)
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

  /** Looks up both tag kinds in one generation, including revalidated stale hits. */
  async query(
    workspace: NodeWorkspace,
    currentPath: string,
    symbol: string,
    includeReferences: boolean
  ): Promise<
    VerifiedSymbolTargets & {
      readonly state: WorkspaceSymbolIndexState;
      readonly failure?: SymbolIndexFailure;
    }
  > {
    if (!(await this.available())) return { ...EMPTY_SYMBOL_TARGETS, state: 'UNAVAILABLE' };
    const { location, candidates, forceRefreshGeneration, generation, input, limited } =
      await this.snapshot(workspace);
    if (limited && input) {
      // A capacity failure ends polling, not revalidation of the previous generation.
      const result = generation
        ? await this.findTargets(generation, {
            symbol,
            currentPath,
            includeReferences,
            root: input.root,
            eligiblePaths: input.eligiblePaths
          })
        : EMPTY_SYMBOL_TARGETS;
      return {
        ...result,
        state: 'FAILED',
        failure: 'SYMBOL_INDEX_LIMIT_EXCEEDED',
        truncated: generation !== undefined
      };
    }
    if (generation === undefined && candidates === undefined) {
      const failure = this.takeFailure(location);
      if (failure !== undefined) return { ...EMPTY_SYMBOL_TARGETS, state: 'FAILED', failure };
      this.startPreparation(workspace, location);
      return { ...EMPTY_SYMBOL_TARGETS, state: 'BUILDING' };
    }
    if (
      generation !== undefined &&
      (!generation.current || candidates === undefined || forceRefreshGeneration !== undefined)
    ) {
      const failure = this.takeFailure(location);
      if (failure !== undefined) return { ...EMPTY_SYMBOL_TARGETS, state: 'FAILED', failure };
      const result = await this.findTargets(generation, {
        symbol,
        currentPath,
        includeReferences,
        root: await realpath(workspace.path)
      });
      this.refreshInBackground(workspace, location, {
        requireFresh: forceRefreshGeneration !== undefined,
        mustBuild: !generation.current,
        forceRefreshGeneration
      });
      return {
        ...result,
        state: 'STALE',
        truncated: result.truncated || generation.manifest.truncated
      };
    }
    const prepared = input ?? (await this.declarationInput(workspace, generation === undefined));
    if (generation === undefined) {
      const failure = this.takeFailure(location);
      if (failure !== undefined) return { ...EMPTY_SYMBOL_TARGETS, state: 'FAILED', failure };
      this.startBuild(prepared, location);
      return { ...EMPTY_SYMBOL_TARGETS, state: 'BUILDING', truncated: prepared.truncated };
    }
    const fresh = generation.manifest.sourceFingerprint === prepared.sourceFingerprint;
    if (!fresh) {
      const failure = this.takeFailure(location);
      if (failure !== undefined) return { ...EMPTY_SYMBOL_TARGETS, state: 'FAILED', failure };
    }
    const result = await this.findTargets(generation, {
      symbol,
      currentPath,
      includeReferences,
      root: prepared.root,
      eligiblePaths: prepared.eligiblePaths
    });
    if (!fresh) this.startBuild(prepared, location, generation.manifest);
    return {
      ...result,
      state: fresh ? 'READY' : 'STALE',
      truncated: result.truncated || prepared.truncated || (!fresh && generation.manifest.truncated)
    };
  }

  /** Exact-name lookup followed by per-target workspace validation. */
  private async findTargets(
    generation: DeclarationGeneration,
    query: DeclarationQuery
  ): Promise<VerifiedSymbolTargets> {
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
      const reader = new TagReader(handle, size);
      const definitions: { tag: NavigationTagRecord; fingerprint: string }[] = [];
      // u-ctags locates references by line. Different roles at the same
      // location lead to the same jump and count as one source read.
      const referenceRecords = new Map<string, (typeof definitions)[number]>();
      let matchingTags = 0;
      let truncated = false;
      lookup: for (const name of names) {
        let offset = await reader.firstOffset(name);
        while (offset < size) {
          const line = await reader.lineAt(offset);
          if (line === undefined) break;
          offset = line.nextOffset;
          const tag = parseTag(line.text);
          if (tag === undefined || tag.name !== name) {
            if (tag !== undefined && compareTagNames(tag.name, name) > 0) break;
            continue;
          }
          if (++matchingTags > MAX_MATCHING_TAGS) {
            truncated = true;
            break lookup;
          }
          if (
            name !== query.symbol &&
            (tag.kind !== 'variable' || navigationLanguageForPath(tag.path)?.id !== 'scss')
          )
            continue;
          // Only Ctags can classify an indexed hit as a reference. Source reads
          // validate that location and supply its preview; they never add hits.
          if (tag.reference && !query.includeReferences) continue;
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
          // References must not consume the source validation budget before
          // declarations that sort later in the same-name run.
          if (tag.reference) {
            const key = `${tag.path}\0${tag.line}`;
            if (referenceRecords.has(key)) continue;
            if (referenceRecords.size < MAX_CANDIDATES)
              referenceRecords.set(key, { tag, fingerprint });
            else truncated = true;
          } else {
            if (definitions.length === MAX_CANDIDATES) {
              truncated = true;
              break lookup;
            }
            definitions.push({ tag, fingerprint });
          }
        }
      }
      const referenceBudget = MAX_CANDIDATES - definitions.length;
      if (referenceRecords.size > referenceBudget) truncated = true;
      const records = [...definitions, ...[...referenceRecords.values()].slice(0, referenceBudget)];
      // A persisted generation may predate a rule edit. Without a live snapshot,
      // recheck just the bounded hits before reading any of their source text.
      const excludes =
        query.eligiblePaths === undefined && records.length > 0
          ? await workspaceSearchExcludes(query.root)
          : undefined;
      const valid = (
        await Promise.all(
          records.map(async ({ tag, fingerprint }) => {
            if (await excludes?.excludesPath(tag.path, false)) return [];
            const location = await validateSymbolTarget(
              query.root,
              tag,
              matcherForPath(tag.path).matchColumn,
              fingerprint
            );
            return location === undefined ? [] : [{ ...tag, ...location }];
          })
        )
      )
        .flat()
        .sort((left, right) => compareTargets(left, right, query.currentPath));
      const verifiedTargets: DeclarationTarget[] = [];
      const references: WorkspaceSymbolReference[] = [];
      for (const { path, line, kind, scope, preview, column, reference } of valid) {
        if (reference) references.push({ path, line, column, preview });
        else verifiedTargets.push({ path, line, kind, scope, preview });
      }
      return { verifiedTargets, references, truncated };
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
        // A late refresh must not reacquire a released file index after unregistration.
        if (this.forgotten.has(location)) return;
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
    // A cold or invalidated snapshot can reach here through background preparation.
    if (
      this.forgotten.has(location) ||
      this.limitedInputs.get(location.directory) === input.sourceFingerprint
    )
      return Promise.resolve();
    const build = this.build(input, location, previous).finally(async () => {
      try {
        if (this.forgotten.has(location))
          await rm(location.directory, { recursive: true, force: true });
      } finally {
        if (this.builds.get(location.directory) === build) this.builds.delete(location.directory);
      }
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
      if (this.forgotten.has(location)) return;
      if (!tagsMetadata.isFile()) throw new Error('SYMBOL_INDEX_BUILD_FAILED');
      if (tagsMetadata.size > MAX_TAGS_BYTES) {
        this.limitedInputs.set(location.directory, input.sourceFingerprint);
        throw new Error('SYMBOL_INDEX_LIMIT_EXCEEDED');
      }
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
      this.limitedInputs.delete(location.directory);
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
