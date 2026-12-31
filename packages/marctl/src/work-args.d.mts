export function workHelp(args: string[], currentWorkspace?: boolean): string | undefined;
export function parseDirectoryArgs(args: string[]): Record<string, unknown> | undefined;
export function prepareWorkCommand(
  args: Record<string, unknown>,
  stdin: NodeJS.ReadableStream
): Promise<unknown>;
