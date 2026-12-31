export function workHelp(args: string[]): string | undefined;
export function parseWorkArgs(args: string[]): Record<string, unknown>;
export function prepareWorkCommand(
  args: Record<string, unknown>,
  stdin: NodeJS.ReadableStream
): Promise<unknown>;
