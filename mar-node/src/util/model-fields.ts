import { isPlainRecord } from './records.js';

/** Select only named scalar facts. Nested records and lists require their own domain projection. */
export function modelFields(value: unknown, keys: readonly string[]) {
  const result: Record<string, unknown> = {};
  if (isPlainRecord(value))
    for (const key of keys) {
      const field = value[key];
      if (
        field === null ||
        typeof field === 'string' ||
        typeof field === 'number' ||
        typeof field === 'boolean'
      )
        result[key] = field;
    }
  return result;
}

export function modelRows(value: unknown, project: (row: Record<string, unknown>) => unknown) {
  return Array.isArray(value) ? value.filter(isPlainRecord).map(project) : undefined;
}
