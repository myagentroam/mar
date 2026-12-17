export type NodeFeature = string;

export interface NodeFeatureVersionRange {
  readonly introducedIn: string;
  readonly removedIn?: string;
}

/** Reserved example only; business code must register and query real post-baseline features. */
export const FEATURE_DEMO = '__feature-demo__';
export const QUICK_OPEN_SESSION_SEARCH = 'quickOpenSessionSearch';
export const SESSION_HISTORY_SEARCH = 'sessionHistorySearch';
export const SCOPED_SESSION_HISTORY_SEARCH = 'scopedSessionHistorySearch';

export const NODE_FEATURES: Readonly<Record<string, NodeFeatureVersionRange>> = {
  [FEATURE_DEMO]: { introducedIn: '0.9.119' },
  [QUICK_OPEN_SESSION_SEARCH]: { introducedIn: '0.16.37' },
  [SESSION_HISTORY_SEARCH]: { introducedIn: '0.16.25' },
  [SCOPED_SESSION_HISTORY_SEARCH]: { introducedIn: '0.16.28' }
};

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

function parseVersion(value: string): readonly [number, number, number] | undefined {
  const match = SEMVER_PATTERN.exec(value);
  if (match === null) return undefined;
  const version = match.slice(1).map(Number);
  if (!version.every(Number.isSafeInteger)) return undefined;
  return version as [number, number, number];
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
}

export function isNodeVersionInFeatureRange(
  nodeAppVersion: string,
  range: NodeFeatureVersionRange
): boolean {
  const version = parseVersion(nodeAppVersion);
  const introducedIn = parseVersion(range.introducedIn);
  const removedIn = range.removedIn === undefined ? undefined : parseVersion(range.removedIn);
  if (
    version === undefined ||
    introducedIn === undefined ||
    (range.removedIn !== undefined && removedIn === undefined)
  )
    return false;
  if (compareVersions(version, introducedIn) < 0) return false;
  return removedIn === undefined || compareVersions(version, removedIn) < 0;
}

export function supportsNodeFeature(nodeAppVersion: string, feature: string): boolean {
  const range = NODE_FEATURES[feature as NodeFeature];
  return range !== undefined && isNodeVersionInFeatureRange(nodeAppVersion, range);
}
