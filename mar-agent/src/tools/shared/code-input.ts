/** Read submitted JavaScript without rewriting the original call or parsing its source. */
export function codeInputSource(input: unknown): string | undefined {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  if (Object.keys(input).length !== 1 || !Object.hasOwn(input, 'code')) return;
  const { code } = input as Record<string, unknown>;
  return typeof code === 'string' ? code : undefined;
}

/** Auto records permission alongside the source before stripping it for execution. */
export function recordedCodeInput(input: unknown) {
  if (input && typeof input === 'object' && !Array.isArray(input) && 'permission' in input) {
    const { permission, ...args } = input;
    const code = codeInputSource(args);
    return code === undefined ? undefined : { code, permission };
  }
  const code = codeInputSource(input);
  return code === undefined ? undefined : { code };
}
