import path from 'node:path';
import { MarctlError } from './errors.mjs';

export function parseScpEndpoint(value) {
  if (typeof value !== 'string' || !value || value.includes('\0'))
    throw new MarctlError('Invalid copy endpoint.');
  const separator = value.indexOf(':');
  const host = value.slice(0, separator);
  const explicit = value.startsWith('://', separator);
  // A drive prefix is local. The explicit URI spelling disambiguates one-letter Nodes.
  if (separator < 0 || /[\\/]/u.test(host) || (!explicit && /^[A-Za-z]:[\\/]/u.test(value))) {
    return { path: path.isAbsolute(value) ? value : `${process.cwd()}${path.sep}${value}` };
  }
  const file = value.slice(separator + (explicit ? 3 : 1)) || (explicit ? '' : '.');
  if (!host || (explicit && !file.startsWith('/') && !/^[A-Za-z]:[\\/]/u.test(file)))
    throw new MarctlError('Invalid Node file path.');
  return { host, path: file };
}

export function hasScpPattern(value) {
  return /[*?[]/u.test(value);
}

function windowsPlatform(platform) {
  return platform === 'windows' || platform === 'win32';
}

export function matchesScpName(name, expected, { pattern, platform }) {
  if (!pattern) return name === expected;
  // matchesGlob inherits the CLI host's case rules even via path.win32.
  // A Windows sender can return APP.LOG for *.log to a Linux caller.
  return windowsPlatform(platform)
    ? path.matchesGlob(name.toLowerCase(), expected.toLowerCase())
    : path.matchesGlob(name, expected);
}

export function scpSourceSelection(value, tree = false, platform) {
  // Relative paths have no drive prefix. Keep POSIX backslashes literal.
  const windowsPath =
    windowsPlatform(platform) || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\');
  const sourcePath = windowsPath ? path.win32 : path.posix;
  const directoryOnly =
    value.endsWith('/') ||
    (windowsPath && value.endsWith('\\')) ||
    sourcePath.basename(value) === '.';
  if (directoryOnly && !tree) throw new MarctlError('Invalid source filename.');
  // Preserve the last named component when the worker removes trailing /.
  // Don't normalize internal .. segments: those depend on the source filesystem.
  if (tree) value = value.replace(windowsPath ? /[\\/]+$/u : /\/+$/u, '');
  while (tree && value !== '.' && sourcePath.basename(value) === '.')
    value = sourcePath.dirname(value);
  if (tree && (value === '.' || value === '~')) return { directoryOnly: true };
  const basename = sourcePath.basename(value);
  if (!basename || basename === '.' || basename === '..')
    throw new MarctlError('Invalid source filename.');
  return { basename, directoryOnly };
}
