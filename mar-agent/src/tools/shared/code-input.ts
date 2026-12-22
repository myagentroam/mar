/** Retain only the short public label with a cell, not the original arguments. */
export function codeActivity(input: unknown): string | undefined {
  if (
    !input ||
    typeof input !== 'object' ||
    !('activity' in input) ||
    typeof input.activity !== 'string'
  )
    return;
  const text = input.activity.replace(/\s+/gu, ' ').trim();
  return (text.length > 240 ? `${text.slice(0, 239)}…` : text).toWellFormed() || undefined;
}

/** Keep display metadata in the original call, never in approvals or executable input. */
export function executableCodeInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('activity' in input))
    return input;
  const { activity: _activity, ...business } = input;
  return business;
}

/** Read submitted JavaScript without rewriting the original call or parsing its source. */
export function codeInputSource(value: unknown): string | undefined {
  const input = executableCodeInput(value);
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
