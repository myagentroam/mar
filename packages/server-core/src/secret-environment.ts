export function secretEnvironment(
  values: Iterable<readonly [string, string]>
): Readonly<Record<string, string>> {
  const environment: Record<string, string> = Object.fromEntries(values);
  const entries = Object.entries(environment);
  const bytes = entries.reduce(
    (total, [name, value]) => total + Buffer.byteLength(name) + Buffer.byteLength(value),
    0
  );
  if (entries.length > 128 || bytes > 64 * 1024)
    throw new Error('SECRET_ENVIRONMENT_LIMIT_EXCEEDED');
  return environment;
}

export function supportsSecretEnvironment(metadata: string | undefined): boolean {
  if (!metadata) return false;
  try {
    const version = (JSON.parse(metadata) as { nodeAppVersion?: unknown }).nodeAppVersion;
    const match = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)$/u.exec(version) : null;
    if (!match) return false;
    const [major, minor, patch] = match.slice(1).map(Number);
    return major! > 0 || minor! > 1 || (minor === 1 && patch! >= 4);
  } catch {
    return false;
  }
}

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_VALUE_BYTES = 16 * 1024;
export function assertNameAndValue(name: string, value: string): void {
  if (!ENVIRONMENT_NAME.test(name)) throw new Error('SECRET_NAME_INVALID');
  assertValue(value);
}
export function assertValue(value: string): void {
  if (!value || value.includes('\0') || Buffer.byteLength(value) > MAX_VALUE_BYTES)
    throw new Error('SECRET_VALUE_INVALID');
}
