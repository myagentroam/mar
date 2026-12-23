import type { MiniAppManifest } from '@myagentroam/protocol';
type Fields = NonNullable<MiniAppManifest['settings']>;
type Value = string | number | boolean;
type Settings = Record<string, { type: Fields[string]['type']; value: Value }>;
function valid(field: Fields[string], value: unknown): value is Value {
  switch (field.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'select':
      return typeof value === 'string' && field.options.includes(value);
    case 'string':
    case 'secret':
      return typeof value === 'string' && value.length > 0 && value.length <= 4096;
  }
}
function effective(fields: Fields, key: string, personal: Settings, defaults: Settings) {
  const field = fields[key];
  if (!Object.hasOwn(fields, key) || !field) throw Error('CONFIG_UNDECLARED');
  for (const [source, values] of [
    ['personal', personal],
    ['organization', defaults]
  ] as const) {
    const candidate = values[key];
    if (candidate?.type === field.type && valid(field, candidate.value))
      return { source, value: candidate.value };
  }
  if (field.type !== 'secret' && field.default !== undefined)
    return { source: 'manifest', value: field.default };
  return { source: 'missing', value: null };
}
export function readMiniAppSetting(
  fields: Fields,
  key: string,
  personal: Settings,
  defaults: Settings = {}
) {
  const { value } = effective(fields, key, personal, defaults);
  if (value === null && fields[key]?.required) throw Error('CONFIG_REQUIRED');
  return value;
}
/** Redact before a value leaves the settings owner. A retained secret never
 * becomes display text when a later snapshot reuses its name. */
export function describeMiniAppSettings(
  fields: Fields,
  personal: Settings,
  defaults: Settings = {}
) {
  const items = Object.entries(fields).map(([key, field]) => {
    const { value, source } = effective(fields, key, personal, defaults);
    return {
      key,
      field,
      source,
      configured: value !== null,
      overridden: Object.hasOwn(personal, key),
      ...(field.type === 'secret' ? {} : { value })
    };
  });
  const retained = Object.entries(personal)
    .filter(([key, item]) => fields[key]?.type !== item.type)
    .map(([key, item]) => ({ key, type: item.type }));
  return { items, retained };
}
export function applyMiniAppSettings(
  personal: Settings,
  fields: Fields,
  changes: Record<string, unknown>,
  published?: Fields
) {
  const next = { ...personal };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) {
      delete next[key];
      continue;
    }
    const field = fields[key];
    if (!Object.hasOwn(fields, key) || !field) throw Error('CONFIG_UNDECLARED');
    if (!valid(field, value)) throw Error('CONFIG_INVALID');
    const active = published?.[key];
    if (active && (active.type !== field.type || !valid(active, value)))
      throw Error('CONFIG_INCOMPATIBLE');
    next[key] = { type: field.type, value };
  }
  if (Buffer.byteLength(JSON.stringify(next)) > 512 * 1024) throw Error('APP_DATA_LIMIT');
  return next;
}
