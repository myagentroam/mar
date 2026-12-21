import type { TemporaryEnvironmentRequest } from '@myagentroam/protocol';

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function parseSecretEnvironment(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('SECRET_ENVIRONMENT_INVALID');
  for (const [name, secret] of Object.entries(value)) {
    if (!ENVIRONMENT_NAME.test(name) || typeof secret !== 'string' || secret.includes('\0'))
      throw new Error('SECRET_ENVIRONMENT_INVALID');
  }
  return value as Readonly<Record<string, string>>;
}

export type TemporaryEnvironmentReader = (
  request: TemporaryEnvironmentRequest
) => Promise<Readonly<Record<string, string>> | undefined>;

/** Configured names take precedence over the temporary snapshot at launch. */
export function executionEnvironment(
  base: Readonly<Record<string, string>>,
  temporary?: Readonly<Record<string, string>>
) {
  return temporary ? { ...parseSecretEnvironment(temporary), ...base } : base;
}
