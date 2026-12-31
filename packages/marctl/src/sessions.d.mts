export function runRelaySession(options: {
  args: Record<string, unknown>;
  stdin: NodeJS.ReadableStream;
  call: (command: unknown) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<unknown>;
