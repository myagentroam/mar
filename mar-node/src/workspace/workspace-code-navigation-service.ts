import { realpath } from 'node:fs/promises';
import {
  isNavigationSymbol,
  navigationSourceForPath,
  navigationSymbolLineMatcher
} from '@myagentroam/code-navigation';
import { workspaceFileReferenceSchema, type WorkspaceContentSearch } from '@myagentroam/protocol';
import type { NodeWorkspace } from './contracts.js';
import type { WorkspaceFileService } from './workspace-file-service.js';
import type { ReferenceSearchFilter } from './workspace-content-search-service.js';
import { reparseFileReference } from '../service/code-navigation/file-reference-parser.js';
import {
  resolveFileReference,
  type FileNavigationTarget
} from '../service/code-navigation/file-reference-resolution.js';
import {
  type CtagsDeclarationIndex,
  type DeclarationTarget,
  type SymbolIndexFailure,
  type WorkspaceSymbolIndexState
} from '../service/code-navigation/ctags-declaration-index.js';

const MAX_DEFINITIONS = 20;
const MAX_REFERENCES = 100;

export type { WorkspaceSymbolIndexState };

export interface WorkspaceSymbolDefinitionTarget extends DeclarationTarget {}

export interface WorkspaceSymbolDefinition {
  readonly state: WorkspaceSymbolIndexState;
  readonly targets: readonly WorkspaceSymbolDefinitionTarget[];
  readonly references: readonly {
    readonly path: string;
    readonly line: number;
    readonly column: number;
    readonly preview: string;
  }[];
  readonly referenceTruncated: boolean;
  readonly paths: readonly FileNavigationTarget[];
  readonly truncated: boolean;
  readonly failureCode?: SymbolIndexFailure;
}

export interface WorkspaceSymbolIndexPreparation {
  readonly state: WorkspaceSymbolIndexState;
  readonly failureCode?: SymbolIndexFailure;
}

export interface WorkspaceCodeNavigationServiceOptions {
  readonly files: WorkspaceFileService;
  readonly declarations: CtagsDeclarationIndex;
  readonly searchReferences?: (
    workspace: NodeWorkspace,
    symbol: string,
    filter: ReferenceSearchFilter
  ) => Promise<WorkspaceContentSearch>;
}

/**
 * Shape validation, `symbol` vs `file reference` dispatch, and result
 * assembly for workspace code navigation.
 *
 * Ownership: this entry owns no index. `WorkspaceFileService` owns the shared
 * file snapshot and `CtagsDeclarationIndex` owns the declaration lifecycle
 * (builds, generations, failures and invalidation). File references are
 * resolved without reading a tag generation, and a plain file is rejected for
 * symbol queries by the shared source policy, not by a local extension table.
 */
export class WorkspaceCodeNavigationService {
  constructor(private readonly options: WorkspaceCodeNavigationServiceOptions) {}

  async prepare(
    workspace: NodeWorkspace,
    input: Record<string, unknown>
  ): Promise<WorkspaceSymbolIndexPreparation> {
    const path = input.path;
    if (typeof path !== 'string' || path.length === 0 || path.length > 4096)
      throw new Error('SYMBOL_DEFINITION_INVALID');
    if (!navigationSourceForPath(path).symbol) return { state: 'READY' };
    const prepared = await this.options.declarations.prepare(workspace);
    return {
      state: prepared.state,
      ...(prepared.failure === undefined ? {} : { failureCode: prepared.failure })
    };
  }

  async definition(
    workspace: NodeWorkspace,
    input: Record<string, unknown>
  ): Promise<WorkspaceSymbolDefinition> {
    const path = input.path;
    const symbol = input.symbol;
    const includeReferences = input.includeReferences;
    const reference =
      input.reference === undefined
        ? undefined
        : workspaceFileReferenceSchema.safeParse(input.reference);
    if (
      typeof path !== 'string' ||
      path.length === 0 ||
      path.length > 4096 ||
      (typeof symbol === 'string' && reference !== undefined) ||
      (typeof symbol !== 'string' && reference === undefined) ||
      (typeof symbol === 'string' && !isNavigationSymbol(path, symbol)) ||
      (includeReferences !== undefined && typeof includeReferences !== 'boolean') ||
      (reference !== undefined && !reference.success) ||
      // `path: '.'` is the explicit workspace-wide symbol search. Every other
      // symbol query must come from a type that enables symbol navigation.
      (typeof symbol === 'string' && path !== '.' && !navigationSourceForPath(path).symbol)
    )
      throw new Error('SYMBOL_DEFINITION_INVALID');
    if (reference !== undefined) {
      const parsedReference = reparseFileReference(path, reference.data);
      if (parsedReference === undefined) return emptyDefinition('READY');
      return this.resolvePath(workspace, path, parsedReference);
    }
    const declared = await this.options.declarations.query(workspace, path, symbol as string);
    if (declared.state === 'UNAVAILABLE' || declared.state === 'BUILDING')
      return emptyDefinition(declared.state, declared.failure, declared.truncated);
    if (declared.state === 'FAILED')
      return emptyDefinition('FAILED', declared.failure, declared.truncated);
    const include = includeReferences !== false;
    // Filter against every verified definition, not just the visible page.
    // If lookup hit its own cap, do not present unverified definitions as uses.
    const references =
      include && declared.referenceLookup === 'READY'
        ? await this.findReferences(workspace, symbol as string, declared.verifiedTargets)
        : { matches: [], truncated: include && declared.referenceLookup === 'TRUNCATED' };
    return {
      state: declared.state,
      targets: declared.verifiedTargets.slice(0, MAX_DEFINITIONS),
      references: references.matches,
      referenceTruncated: references.truncated,
      paths: [],
      truncated: declared.truncated || declared.verifiedTargets.length > MAX_DEFINITIONS
    };
  }

  forget(workspaceId: string): void {
    this.options.declarations.forget(workspaceId);
  }

  invalidate(workspaceId: string): void {
    this.options.declarations.invalidate(workspaceId);
  }

  private async resolvePath(
    workspace: NodeWorkspace,
    currentPath: string,
    reference: Parameters<typeof resolveFileReference>[2]
  ): Promise<WorkspaceSymbolDefinition> {
    const root = await realpath(workspace.path);
    // A file reference only ever reads the shared file snapshot; the tags
    // manifest and symbol index are irrelevant to reaching a file.
    const resolved = await resolveFileReference(root, currentPath, reference, () =>
      this.options.files.index(workspace).contentCandidates()
    );
    return {
      state: 'READY',
      targets: [],
      references: [],
      referenceTruncated: false,
      paths: resolved.targets,
      truncated: resolved.truncated
    };
  }

  /** Text references remain a bounded supplement; they never gate the jump. */
  private async findReferences(
    workspace: NodeWorkspace,
    symbol: string,
    definitions: readonly WorkspaceSymbolDefinitionTarget[]
  ): Promise<{
    readonly matches: WorkspaceSymbolDefinition['references'];
    readonly truncated: boolean;
  }> {
    if (this.options.searchReferences === undefined) return { matches: [], truncated: false };
    try {
      const excludedLines = new Map<string, Set<number>>();
      for (const { path, line } of definitions) {
        let lines = excludedLines.get(path);
        if (lines === undefined) excludedLines.set(path, (lines = new Set()));
        lines.add(line);
      }
      const search = await this.options.searchReferences(workspace, symbol, {
        excludedLines,
        matcherForPath: navigationSymbolLineMatcher(symbol)
      });
      return {
        matches: search.matches.slice(0, MAX_REFERENCES),
        truncated: search.truncated || search.matches.length > MAX_REFERENCES
      };
    } catch {
      return { matches: [], truncated: true };
    }
  }
}

function emptyDefinition(
  state: WorkspaceSymbolIndexState,
  failureCode?: SymbolIndexFailure,
  truncated = false
): WorkspaceSymbolDefinition {
  return {
    state,
    targets: [],
    references: [],
    referenceTruncated: false,
    paths: [],
    truncated,
    ...(failureCode === undefined ? {} : { failureCode })
  };
}
