/** Read submitted JavaScript without rewriting the original call or parsing its source. */
export function codeInputSource(input: unknown): string | undefined {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const keys = Object.keys(input);
  if (keys.length !== 1) return;
  const key = keys[0];
  // Some models send code_exec.command instead of code_exec.code.
  // The alias still carries JavaScript and is not part of the advertised schema.
  if (key !== 'code' && key !== 'command') return;
  const source = (input as Record<string, unknown>)[key];
  return typeof source === 'string' ? source : undefined;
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
