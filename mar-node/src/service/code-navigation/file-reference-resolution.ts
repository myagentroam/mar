import type { FileReference } from '@myagentroam/code-navigation';
import type { WorkspaceFileEntry } from '../../workspace/contracts.js';
import { compareWorkspacePaths } from '../../workspace/path-order.js';
import { targetPreview, validatePathTarget } from './navigation-target-validator.js';
import { pathSpecifierResolver } from './navigation-resolution-registry.js';
import type { PathSpecifierResolver } from './path-specifier-resolver.js';

const MAX_RESULTS = 20;
const MAX_RANKED_VALIDATIONS = 100;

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
  // Resolvers generate a finite list of exact paths. Missing variants must not
  // consume the result limit before we probe later variants (e.g. .jsx).
  const direct = await validateAll(
    root,
    reference,
    resolver.directPaths?.(currentPath, reference.value) ?? [],
    resolver.anchorLine
  );
  if (direct.length > 0)
    return { targets: direct.slice(0, MAX_RESULTS), truncated: direct.length > MAX_RESULTS };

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
  // Stale entries cannot consume result slots. Probe one extra valid target
  // to distinguish a full page from truncation, without unbounded disk probes.
  const targets: FileNavigationTarget[] = [];
  const limit = Math.min(ranked.length, MAX_RANKED_VALIDATIONS);
  for (let offset = 0; offset < limit; offset += MAX_RESULTS) {
    targets.push(
      ...(await validateAll(
        root,
        reference,
        ranked.slice(offset, Math.min(offset + MAX_RESULTS, limit)).map(({ path }) => path),
        resolver.anchorLine
      ))
    );
    if (targets.length > MAX_RESULTS)
      return { targets: targets.slice(0, MAX_RESULTS), truncated: true };
  }
  return { targets, truncated: ranked.length > limit || snapshot.truncated };
}

async function validateAll(
  root: string,
  reference: FileReference,
  paths: readonly string[],
  anchorLine: PathSpecifierResolver['anchorLine']
): Promise<readonly FileNavigationTarget[]> {
  const targets = await Promise.all(
    paths.map(async (path) => {
      const target = await validatePathTarget(root, path, reference.anchor, anchorLine);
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
