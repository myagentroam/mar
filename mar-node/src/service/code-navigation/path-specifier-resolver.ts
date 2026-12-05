/** Ranks one shared-snapshot path, or rejects it with `undefined`. */
export type CandidateRanking = (path: string) => number | undefined;

/**
 * A language's file-reference rules, owned here rather than in the navigation
 * service. Each resolver decides:
 * - which exact workspace paths to probe first (`directPaths`, no snapshot),
 * - whether a shared candidate snapshot may help at all (`candidateRanking`
 *   returning `undefined` for direct-only, rejected, or workspace-escaping
 *   specifiers), and
 * - how a document anchor maps to a line.
 *
 * The returned ranking is called once per candidate path, so scoring and
 * matching stay a single pass and no resolver re-derives path variants.
 */
export interface PathSpecifierResolver {
  readonly id: string;
  readonly accepts: (specifier: string) => boolean;
  readonly directPaths?: (currentPath: string, specifier: string) => readonly string[];
  readonly candidateRanking?: (
    currentPath: string,
    specifier: string
  ) => CandidateRanking | undefined;
  readonly anchorLine?: (source: string, anchor: string) => number | undefined;
}

export function matchesPathSuffix(path: string, suffix: string): boolean {
  return path === suffix || path.endsWith(`/${suffix}`);
}

export function shortestPathScore(path: string): number {
  return path.length;
}

export function trailingPathCandidateScore(
  path: string,
  candidates: readonly string[]
): number | undefined {
  let best: number | undefined;
  for (const [candidateIndex, candidate] of candidates.entries()) {
    const pathSegments = path.split('/');
    const candidateSegments = candidate.split('/');
    let matchedSegments = 0;
    while (
      matchedSegments < pathSegments.length &&
      matchedSegments < candidateSegments.length &&
      pathSegments[pathSegments.length - matchedSegments - 1] ===
        candidateSegments[candidateSegments.length - matchedSegments - 1]
    )
      matchedSegments += 1;
    if (matchedSegments === 0) continue;
    const unmatchedSegments = candidateSegments.length - matchedSegments;
    const leadingPathSegments = pathSegments.length - matchedSegments;
    const candidateScore = unmatchedSegments * 10_000 + candidateIndex * 100 + leadingPathSegments;
    best = best === undefined ? candidateScore : Math.min(best, candidateScore);
  }
  return best;
}
