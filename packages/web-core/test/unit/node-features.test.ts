import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FEATURE_DEMO,
  QUICK_OPEN_SESSION_SEARCH,
  SCOPED_SESSION_HISTORY_SEARCH,
  SESSION_ASIDE,
  SESSION_HISTORY_SEARCH,
  NODE_FEATURES,
  isNodeVersionInFeatureRange,
  supportsBrowserElementPick,
  supportsSessionAside,
  supportsNodeFeature
} from '../../src/util/node-features.js';

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory()
      ? sourceFiles(path)
      : /\.(?:ts|vue)$/u.test(entry.name)
        ? [path]
        : [];
  });
}

describe('Public Node Feature Gating', () => {
  it('keeps the reserved example separate from real features', () => {
    expect(NODE_FEATURES[FEATURE_DEMO]).toEqual({ introducedIn: '0.9.119' });
    expect(supportsNodeFeature('0.9.118', FEATURE_DEMO)).toBe(false);
    expect(supportsNodeFeature('0.9.119', FEATURE_DEMO)).toBe(true);
    expect(supportsNodeFeature('unknown', FEATURE_DEMO)).toBe(false);
    expect(supportsNodeFeature('0.9.120-beta.1', FEATURE_DEMO)).toBe(false);
    expect(supportsNodeFeature('0.9.119', 'unknown-feature')).toBe(false);
  });

  it('only sends Quick Open session requests to Nodes supporting the compact view', () => {
    expect(supportsNodeFeature('0.16.37', QUICK_OPEN_SESSION_SEARCH)).toBe(true);
    for (const version of ['0.16.36', '0.16.37-beta', 'unknown', 'invalid'])
      expect(supportsNodeFeature(version, QUICK_OPEN_SESSION_SEARCH)).toBe(false);
  });

  it('requires both a supported version and the complete session Aside capability', () => {
    expect(NODE_FEATURES[SESSION_ASIDE]).toEqual({ introducedIn: '0.11.69' });
    expect(supportsSessionAside('0.11.69', { apiVersion: 1 })).toBe(true);
    expect(supportsSessionAside('0.11.68', { apiVersion: 1 })).toBe(false);
    expect(supportsSessionAside('unknown', { apiVersion: 1 })).toBe(false);
    expect(supportsSessionAside('0.11.69-beta', { apiVersion: 1 })).toBe(false);
    expect(supportsSessionAside('0.11.69', undefined)).toBe(false);
  });

  it('only sends browser element queries to Nodes advertising the supported feature', () => {
    expect(supportsBrowserElementPick('0.15.36', true)).toBe(true);
    expect(supportsBrowserElementPick('0.15.36', undefined)).toBe(false);
    for (const version of [undefined, '0.15.35', '0.15.36-beta', 'unknown'])
      expect(supportsBrowserElementPick(version, true)).toBe(false);
  });

  it('gates Workspace session history search by the first Node package version that supports it', () => {
    expect(NODE_FEATURES[SESSION_HISTORY_SEARCH]).toEqual({ introducedIn: '0.16.25' });
    expect(supportsNodeFeature('0.16.24', SESSION_HISTORY_SEARCH)).toBe(false);
    expect(supportsNodeFeature('0.16.25', SESSION_HISTORY_SEARCH)).toBe(true);
    expect(supportsNodeFeature('unknown', SESSION_HISTORY_SEARCH)).toBe(false);
    expect(supportsNodeFeature('0.16.25-beta.1', SESSION_HISTORY_SEARCH)).toBe(false);
  });

  it('keeps current-session search off on Nodes supporting only Workspace search', () => {
    expect(supportsNodeFeature('0.16.27', SESSION_HISTORY_SEARCH)).toBe(true);
    expect(supportsNodeFeature('0.16.27', SCOPED_SESSION_HISTORY_SEARCH)).toBe(false);
    expect(supportsNodeFeature('0.16.28', SCOPED_SESSION_HISTORY_SEARCH)).toBe(true);
  });

  it('Rejects unknown, invalid, prerelease, and out-of-range versions conservatively', () => {
    const range = { introducedIn: '0.9.119', removedIn: '0.9.122' };
    for (const version of ['', 'unknown', '01.9.119', '0.9.119-beta', '0.9', '0.9.122']) {
      expect(isNodeVersionInFeatureRange(version, range)).toBe(false);
    }
    expect(isNodeVersionInFeatureRange('0.9.119', range)).toBe(true);
    expect(isNodeVersionInFeatureRange('0.9.121', range)).toBe(true);
    expect(isNodeVersionInFeatureRange('0.9.121', { introducedIn: 'broken' })).toBe(false);
    expect(
      isNodeVersionInFeatureRange('0.9.121', {
        introducedIn: '0.9.119',
        removedIn: 'broken'
      })
    ).toBe(false);
  });

  it('Never references the reserved example from business source', () => {
    const sourceDirectory = fileURLToPath(new URL('../../src', import.meta.url));
    const featureDefinition = fileURLToPath(
      new URL('../../src/util/node-features.ts', import.meta.url)
    );
    for (const path of sourceFiles(sourceDirectory)) {
      if (path === featureDefinition || basename(path) === 'node-features.ts') continue;
      const source = readFileSync(path, 'utf8');
      expect(source, path).not.toContain('FEATURE_DEMO');
      expect(source, path).not.toContain('__feature-demo__');
    }
  });
});
