/** Node owns command selection and PATH precedence. Binary packages own platform
 * resolution; sandboxes receive only selected commands and their runtime assets. */
import { bundledFfmpegPath } from '@myagentroam/agent/host';
import { accessSync, constants, lstatSync } from 'node:fs';
import { delimiter, dirname } from 'node:path';
import { sandboxPlaywright } from './browser/sandbox-playwright.js';
import { BUNDLED_CTAGS_VERSION, bundledCtagsPath } from './ctags-binary.js';
import { appendSearchPath } from './node-execution-environment.js';
import { BUNDLED_RIPGREP_VERSION, bundledRipgrepPath } from './ripgrep-binary.js';

interface Command {
  name: string;
  source: string;
  version: string;
  priority?: boolean;
}

export function bundledCommands(): Command[] {
  const commands: Command[] = [];
  const register = (name: string, resolve: () => string, version: string, priority = false) => {
    try {
      const source = resolve();
      if (!lstatSync(source).isFile()) return;
      accessSync(source, constants.X_OK);
      commands.push({ name, source, version, priority });
    } catch {
      // A missing platform artifact must not disable unrelated commands or shells.
    }
  };
  register('rg', bundledRipgrepPath, BUNDLED_RIPGREP_VERSION);
  register('ctags', bundledCtagsPath, BUNDLED_CTAGS_VERSION);
  // The FFmpeg build varies by platform; do not advertise the npm package version.
  register('ffmpeg', bundledFfmpegPath, 'bundled', true);
  return commands;
}

/** Resolve the command metadata, mounts and environment once for the same Run. */
export function sandboxCommands(
  sourceWorkspacePath?: string,
  mode: 'none' | 'shared' | 'cli' = 'cli'
) {
  const browser =
    mode === 'none' ? undefined : sandboxPlaywright(sourceWorkspacePath, undefined, mode === 'cli');
  const commands = bundledCommands();
  if (browser && mode === 'cli') {
    const { name, source, version } = browser;
    commands.push({ name, source, version });
  }
  return {
    commands,
    mounts: browser?.mounts ?? [],
    environment: browser?.environment ?? {}
  };
}

// Host PATH cannot represent a directory containing its separator. Never promise
// a bundled command that would silently resolve to a different installation.
// Hosted conversations mount individual files at independent logical paths.
export function localPathCommands() {
  return bundledCommands().filter(({ source }) => !dirname(source).includes(delimiter));
}

export function commandVersions(commands: readonly Command[]): Record<string, string> {
  return Object.fromEntries(commands.map(({ name, version }) => [name, version]));
}

export function bundledCommandPath(
  current: string | undefined,
  commands: readonly Command[],
  platform: NodeJS.Platform = process.platform
) {
  const separator = platform === 'win32' ? ';' : ':';
  const priority = commands.filter((c) => c.priority).map((c) => dirname(c.source));
  const prefix = appendSearchPath('', priority, platform);
  const tail = appendSearchPath(
    current,
    commands.filter((c) => !c.priority).map((c) => dirname(c.source)),
    platform
  );
  if (!prefix || tail === prefix || tail.startsWith(prefix + separator))
    return { path: tail, prefix };
  return { path: tail ? prefix + separator + tail : prefix, prefix };
}
