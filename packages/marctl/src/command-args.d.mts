export function parseArgs(
  argv: string[],
  translate?: (key: string) => string,
  options?: { currentWorkspace?: boolean }
): Record<string, unknown>;
