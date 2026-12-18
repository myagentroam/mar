export function resolveMarkdownWorkspacePath(
  currentPath: string,
  target: string
): string | undefined {
  // Host-absolute documents have no workspace-relative base for embedded resources.
  if (/^(?:[\\/]|[a-z]:[\\/])/iu.test(currentPath)) return undefined;
  if (target.includes('?') || target.includes('#')) return undefined;
  // Markdown links are URLs. Decode only the reference, never the host's actual file path.
  let relative: string;
  try {
    relative = decodeURIComponent(target).replaceAll('\\', '/');
  } catch {
    return undefined;
  }
  if (
    !relative ||
    relative.startsWith('/') ||
    relative.includes('\0') ||
    /^[a-z][a-z\d+.-]*:/i.test(relative)
  )
    return undefined;
  const parts: string[] = [];
  const base = currentPath.replaceAll('\\', '/').split('/').slice(0, -1);
  for (const part of [...base, ...relative.split('/')]) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  const path = parts.join('/');
  return !path || /^[a-z][a-z\d+.-]*:/i.test(path) ? undefined : path;
}

export function isExternalMarkdownImageUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}
