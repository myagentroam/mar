import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { Minimatch } from 'minimatch';
import { readBoundedFileBytes } from '../util/bounded-file-read.js';
import { resolveWorkspaceEntryMetadata } from './path-access.js';

// Built-ins exclude whole path segments, including the adjacent test/runs pair.
// Compile them together. User patterns still use the full minimatch grammar.
const DEFAULT_EXCLUDES = [
  '.git',
  'node_modules',
  'bower_components',
  '.pnpm',
  '.yarn',
  '.cache',
  '.parcel-cache',
  '.turbo',
  'dist',
  'build',
  'out',
  'coverage',
  'test/runs',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.angular',
  'target',
  '.gradle',
  'bin',
  'obj',
  'vendor',
  '__pycache__',
  '.venv',
  'venv'
];

const OPTIONS = { dot: true, nocase: process.platform !== 'linux' };
const BUILT_INS = new RegExp(
  `(?:^|/)(?:${DEFAULT_EXCLUDES.map((name) => name.replaceAll('.', '\\.')).join('|')})(?:/|$)`,
  OPTIONS.nocase ? 'i' : ''
);
const CONFIG_BYTE_LIMIT = 1024 * 1024;

type Excluded = (path: string, directory: boolean) => boolean;

/**
 * One scan (or one bounded stale-tag lookup) owns these rules. Directory
 * matchers inherit only Git rules: negation cannot undo a fixed exclusion.
 * A new snapshot rereads the configuration without a watcher or global cache.
 */
export async function workspaceSearchExcludes(root: string) {
  const settings = parseSettings(await readConfig(root, '.vscode/settings.json'));
  const explicit: Minimatch[] = [];
  for (const key of ['files.exclude', 'search.exclude']) {
    const value = settings[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const [pattern, enabled] of Object.entries(value)) {
      if (enabled !== true) continue;
      try {
        explicit.push(new Minimatch(pattern, OPTIONS));
      } catch {
        // An invalid glob must not suppress the remaining settings.
      }
    }
  }
  const fixed = (path: string) =>
    BUILT_INS.test(path) || explicit.some((glob) => glob.match(path) || glob.match(`${path}/`));
  const scopes = new Map<string, Promise<Excluded>>();
  function scope(directory: string): Promise<Excluded> {
    let pending = scopes.get(directory);
    if (!pending) {
      pending = loadScope(directory);
      scopes.set(directory, pending);
    }
    return pending;
  }

  async function loadScope(directory: string): Promise<Excluded> {
    const parent = directory === '.' ? undefined : await scope(posix.dirname(directory));
    const prefix = directory === '.' ? '' : `${directory}/`;
    const rules = gitIgnoreRules(await readConfig(root, `${prefix}.gitignore`));
    if (!rules.length) return parent ?? (() => false);
    return (path, isDirectory) => {
      // Split once per scope, not once for every pattern in a large ignore file.
      let local: string[] | undefined;
      const name = [path.slice(path.lastIndexOf('/') + 1)];
      for (const rule of rules) {
        if (rule.directoryOnly && !isDirectory) continue;
        const parts = rule.anchored ? (local ??= path.slice(prefix.length).split('/')) : name;
        if (rule.glob.matchOne(parts, rule.parts)) return !rule.negated;
      }
      return parent?.(path, isDirectory) ?? false;
    };
  }

  async function forDirectory(directory: string): Promise<Excluded> {
    if (settings['search.useIgnoreFiles'] === false) return fixed;
    const ignored = await scope(directory);
    return (path, isDirectory) => fixed(path) || ignored(path, isDirectory);
  }

  // Aliases and persisted tags did not necessarily pass through the directory
  // walk. Replay its pruning decisions, without enumerating any siblings.
  async function excludesPath(path: string, isDirectory: boolean): Promise<boolean> {
    let directory = '.';
    for (const part of path.split('/')) {
      const entry = directory === '.' ? part : `${directory}/${part}`;
      const excluded = await forDirectory(directory);
      if (excluded(entry, entry !== path || isDirectory)) return true;
      directory = entry;
    }
    return false;
  }
  return { forDirectory, excludesPath };
}

function gitIgnoreRules(source: string) {
  const rules = [];
  for (let pattern of source.split(/\r?\n/u)) {
    if (!pattern || pattern.startsWith('#')) continue;
    // Unescaped trailing spaces are padding, not part of the filename.
    let end = pattern.length;
    while (end && pattern[end - 1] === ' ' && pattern[end - 2] !== '\\') end--;
    const negated = pattern.startsWith('!');
    const directoryOnly = pattern[end - 1] === '/';
    pattern = pattern.slice(negated ? 1 : 0, directoryOnly ? end - 1 : end);
    const anchored = pattern.includes('/');
    if (pattern.startsWith('/')) pattern = pattern.slice(1);
    if (!pattern) continue;
    // Git matches path components, not resolved filesystem paths. In particular,
    // never simplify a rule like "unused/../**" into a workspace-wide exclusion.
    pattern = pattern.replaceAll('\\/', '/').replace(/(^|\/)\*{3,}(?=\/|$)/gu, '$1**');
    try {
      const glob = new Minimatch(pattern, {
        ...OPTIONS,
        platform: 'linux', // Git patterns always use slash separators and backslash escapes.
        optimizationLevel: 0,
        preserveMultipleSlashes: true,
        nobrace: true,
        noext: true,
        nonegate: true,
        nocomment: true
      });
      // With brace expansion disabled each line compiles to one alternative.
      const [parts] = glob.set;
      if (parts) rules.push({ glob, parts, directoryOnly, anchored, negated });
    } catch {
      // Ignore malformed or overlong rules independently.
    }
  }
  return rules.reverse(); // The last match at the closest level wins.
}

async function readConfig(root: string, path: string): Promise<string> {
  try {
    const entry = await resolveWorkspaceEntryMetadata(root, path);
    if (
      entry.path !== resolve(root, path) ||
      !entry.metadata.isFile() ||
      entry.metadata.size > CONFIG_BYTE_LIMIT
    )
      return '';
    const handle = await open(
      entry.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const bytes = await readBoundedFileBytes(handle, CONFIG_BYTE_LIMIT, 'FILE_TOO_LARGE');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}

function parseSettings(text: string): Record<string, unknown> {
  if (!text) return {};
  try {
    // VS Code settings are JSON with comments and trailing commas. Keep quoted
    // strings intact in both passes, especially globs containing /**/.
    const json = text
      .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (token) =>
        token.startsWith('/') ? ' ' : token
      )
      .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/gu, (token) => (token === ',' ? '' : token));
    const value = JSON.parse(json) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // Bad settings do not disable the default ignore policy.
  }
  return {};
}
