/** Preserve locale ordering, but distinguish every path for ranking and cursors. */
export function compareWorkspacePaths(left: string, right: string): number {
  return left.localeCompare(right) || (left < right ? -1 : left > right ? 1 : 0);
}
