import type { FileReference } from '@myagentroam/code-navigation';
import type { WorkspaceFileEntry } from '../../workspace/contracts.js';
import { compareWorkspacePaths } from '../../workspace/path-order.js';
import { targetPreview, validatePathTarget } from './navigation-target-validator.js';
import { pathSpecifierResolver } from './navigation-resolution-registry.js';

const MAX_RESULTS = 20;

export interface FileNavigationTarget {
  readonly path: string;
  readonly line: number;
  readonly kind: 'file';
  readonly preview?: string | undefined;
  readonly scope: undefined;
}

export interface FileReferenceResolution {
  readonly targets: readonly FileNavigationTarget[];
  readonly truncated: boolean;
}

/**
 * Resolves one already-reparsed file reference to workspace files.
 *
 * Ownership: each language's `PathSpecifierResolver` owns its exact-path rules
 * and its candidate ranking. This module owns only the shared mechanics: probe
 * direct paths, and only when that misses and the resolver declares a candidate
 * ranking, rank the single shared snapshot once. It never reads the Ctags
 * manifest, waits for a generation, or filters candidates by index language.
 */
export async function resolveFileReference(
  root: string,
  currentPath: string,
  reference: FileReference,
  candidates: () => Promise<{
    readonly entries: readonly WorkspaceFileEntry[];
    readonly truncated: boolean;
  }>
): Promise<FileReferenceResolution> {
  const resolver = pathSpecifierResolver(reference.languageId, reference.value);
  if (resolver === undefined) return { targets: [], truncated: false };
  const direct = await resolveDirect(root, currentPath, reference, resolver);
  if (direct.length > 0) return { targets: direct, truncated: false };

  const rank = resolver.candidateRanking?.(currentPath, reference.value);
  if (rank === undefined) return { targets: [], truncated: false };

  const snapshot = await candidates();
  const ranked: { readonly path: string; readonly score: number }[] = [];
  for (const entry of snapshot.entries) {
    // File-reference reachability is independent of the Ctags source maps: an
    // image, notes file, or `.tsx` may be a perfectly valid target.
    if (entry.kind !== 'FILE') continue;
    const score = rank(entry.path);
    if (score !== undefined) ranked.push({ path: entry.path, score });
  }
  // Break score ties by path so a cold directory-scan order cannot change the
  // result set that the shared scan happens to hand over first.
  ranked.sort(
    (left, right) => left.score - right.score || compareWorkspacePaths(left.path, right.path)
  );
  const page = ranked.slice(0, MAX_RESULTS);
  return {
    targets: await validateAll(
      root,
      reference,
      page.map((candidate) => candidate.path),
      resolver
    ),
    truncated: ranked.length > MAX_RESULTS || snapshot.truncated
  };
}

async function resolveDirect(
  root: string,
  currentPath: string,
  reference: FileReference,
  resolver: ReturnType<typeof pathSpecifierResolver>
): Promise<readonly FileNavigationTarget[]> {
  const candidates = resolver?.directPaths?.(currentPath, reference.value) ?? [];
  return validateAll(root, reference, candidates.slice(0, MAX_RESULTS), resolver);
}

async function validateAll(
  root: string,
  reference: FileReference,
  paths: readonly string[],
  resolver: ReturnType<typeof pathSpecifierResolver>
): Promise<readonly FileNavigationTarget[]> {
  const targets = await Promise.all(
    paths.map(async (path) => {
      const target = await validatePathTarget(root, path, reference.anchor, resolver?.anchorLine);
      return target === undefined
        ? undefined
        : {
            path,
            line: target.line,
            kind: 'file' as const,
            scope: undefined,
            ...(target.preview.length === 0 ? {} : { preview: targetPreview(target.preview) })
          };
    })
  );
  return targets.flatMap((target) => (target === undefined ? [] : [target]));
}
