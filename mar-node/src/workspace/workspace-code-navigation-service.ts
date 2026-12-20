import { realpath } from 'node:fs/promises';
import { isNavigationSymbol, navigationSourceForPath } from '@myagentroam/code-navigation';
import { workspaceFileReferenceSchema, type WorkspaceSymbolReference } from '@myagentroam/protocol';
import type { NodeWorkspace } from './contracts.js';
import type { WorkspaceFileService } from './workspace-file-service.js';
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

export type { WorkspaceSymbolIndexState };

export interface WorkspaceSymbolDefinition {
  readonly state: WorkspaceSymbolIndexState;
  readonly targets: readonly DeclarationTarget[];
  readonly references: readonly WorkspaceSymbolReference[];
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
      (input.indexedReferences !== undefined && typeof input.indexedReferences !== 'boolean') ||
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
    const withReferences = input.indexedReferences === true || includeReferences !== false;
    const tags = await this.options.declarations.query(
      workspace,
      path,
      symbol as string,
      withReferences
    );
    return {
      state: tags.state,
      targets: tags.verifiedTargets.slice(0, MAX_DEFINITIONS),
      references: tags.references,
      referenceTruncated: withReferences && tags.truncated,
      paths: [],
      truncated: tags.truncated || tags.verifiedTargets.length > MAX_DEFINITIONS,
      ...(tags.failure === undefined ? {} : { failureCode: tags.failure })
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
