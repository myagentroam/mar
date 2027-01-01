import { wireInteger } from './wire-values.js';
import { z } from 'zod';

/** A message carries design context, not the frame's theme or component state. */
export const miniAppUiColorNames = [
  'ui-bg-page',
  'ui-bg-panel',
  'ui-bg-subtle',
  'ui-text-primary',
  'ui-text-secondary',
  'ui-text-muted',
  'ui-border-default',
  'ui-border-subtle',
  'ui-color-accent',
  'ui-color-on-accent',
  'ui-fill-selection',
  'ui-fill-row-hover',
  'ui-color-success-text',
  'ui-color-success-bg',
  'ui-color-warning-text',
  'ui-color-warning-bg',
  'ui-color-danger-text',
  'ui-color-danger-bg'
] as const;
// Allow literal hex and numeric RGB only, never arbitrary CSS in the model prompt.
const decimal = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const channel = `${decimal}%?`;
// Comma syntax requires three numbers or three percentages. Alpha is independent.
const triplet = (unit: string) => [unit, unit, unit].join(' *, *');
const commaRgb = `(?:${triplet(decimal)}|${triplet(decimal + '%')})(?: *, *${channel})?`;
const spaceRgb = `${channel} +${channel} +${channel}(?: */ *${channel})?`;
const rgb = new RegExp(`^rgba?[(] *(?:${commaRgb}|${spaceRgb}) *[)]$`, 'iu');
export const miniAppColorSchema = z
  .string()
  .max(64)
  .refine((value) => /^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/iu.test(value) || rgb.test(value));
export const miniAppPaletteSchema = z
  .partialRecord(z.enum(miniAppUiColorNames), miniAppColorSchema)
  .refine((colors) => Object.keys(colors).length > 0);
export type MiniAppPalette = z.infer<typeof miniAppPaletteSchema>;

export const miniAppApiRevision = 1;
export const miniAppLimits = {
  compressed: 16 * 1024 * 1024,
  bytes: 32 * 1024 * 1024,
  fileBytes: 8 * 1024 * 1024,
  files: 1024,
  path: 512
} as const;
const label = z.string().trim().min(1).max(128);
const path = z.string().min(1).max(miniAppLimits.path);
const color = z.string().regex(/^#[a-fA-F0-9]{6}$/u);
// Manifest metadata is extensible. Strip unknown keys before storage, but reject
// known fields where accepting them would imply a binding or a behavior change.
const forbidden = z.never().optional();
const fieldText = {
  label: label.optional(),
  description: z.string().max(1024).optional()
};
// A record parser drops "__proto__", which is a valid string option. Validate
// entries before rebuilding a plain object with own data properties.
const optionLabels = z
  .preprocess(
    (value) =>
      value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : null,
    z
      .array(z.tuple([z.string().min(1).max(128), label]))
      .max(128)
      .transform((entries) => Object.fromEntries(entries))
  )
  .optional();
const selectText = { ...fieldText, optionLabels };
function translations<T extends z.ZodRawShape>(text: T) {
  // Reject attempts to change behavior in a translation, not future display metadata.
  const reserved = [
    'entry',
    'app',
    'widget',
    'extension',
    'chat',
    'chatId',
    'settings',
    'type',
    'default',
    'required',
    'options',
    'optionLabels'
  ].filter((key) => !Object.hasOwn(text, key));
  const locale = z
    .unknown()
    .refine((value) => !value || !reserved.some((key) => Object.hasOwn(value, key)))
    .pipe(z.object(text))
    .optional();
  return z.object({ 'zh-CN': locale, 'en-US': locale }).optional();
}
const field = {
  ...fieldText,
  required: z.boolean().optional(),
  options: forbidden,
  optionLabels: forbidden,
  locales: translations(fieldText)
};
const setting = z.discriminatedUnion('type', [
  z.object({ ...field, type: z.literal('string'), default: z.string().max(4096).optional() }),
  z.object({ ...field, type: z.literal('secret'), default: forbidden }),
  z.object({ ...field, type: z.literal('number'), default: z.number().finite().optional() }),
  z.object({ ...field, type: z.literal('boolean'), default: z.boolean().optional() }),
  z.object({
    ...field,
    type: z.literal('select'),
    optionLabels,
    locales: translations(selectText),
    options: z.array(label).min(1).max(128),
    default: label.optional()
  })
]);
type MiniAppSetting = z.infer<typeof setting>;
type SelectSetting = Extract<MiniAppSetting, { type: 'select' }>;

function validSelection(field: SelectSetting) {
  const values = new Set(field.options);
  if (
    values.size !== field.options.length ||
    (field.default !== undefined && !values.has(field.default))
  )
    return false;
  const maps = [
    field.optionLabels,
    field.locales?.['en-US']?.optionLabels,
    field.locales?.['zh-CN']?.optionLabels
  ];
  if (!maps.some(Boolean)) return true;
  if (maps.some((map) => Object.keys(map ?? {}).some((key) => !values.has(key)))) return false;
  // A translation can collide with another option's fallback even in a partial dictionary.
  return ['en-US', 'zh-CN'].every((locale) => {
    const localized = localizedMiniAppSetting(field, locale);
    const names = field.options.map((value) => miniAppOptionLabel(localized, value));
    return new Set(names).size === values.size;
  });
}

export function miniAppOptionLabel(field: SelectSetting, value: string): string {
  const labels = field.optionLabels;
  return labels && Object.hasOwn(labels, value) ? labels[value]! : value;
}

const displayFields = {
  name: label.optional(),
  shortName: label.optional(),
  description: z.string().max(2048).optional()
};
// One display version per package. Snapshot identity, not SemVer ordering, governs execution.
export const miniAppVersionSchema = z
  .string()
  .max(128)
  .regex(
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/u
  )
  .refine(
    (value) =>
      !value
        .split('+')[0]!
        .split('-')
        .slice(1)
        .join('-')
        .split('.')
        .some((part) => /^0\d+$/u.test(part))
  );
export const miniAppManifestSchema = z
  .object({
    apiRevision: z.number().int().positive().safe().default(miniAppApiRevision),
    version: miniAppVersionSchema.optional(),
    ...displayFields,
    locales: translations(displayFields),
    entry: path.optional(),
    app: z.object({ entry: path }).optional(),
    extension: z.object({ entry: path }).optional(),
    icon: path.optional(),
    iconMode: z.enum(['original', 'template']).optional(),
    maskableIcon: path.optional(),
    themeColor: color.optional(),
    backgroundColor: color.optional(),
    widget: z
      .object({
        entry: path.optional(),
        width: wireInteger.positive().optional(),
        height: wireInteger.positive().optional()
      })
      .optional(),
    chat: z.boolean().optional(),
    chatId: forbidden,
    settings: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u), setting).optional()
  })
  .superRefine((value, ctx) => {
    if (
      (value.entry && (value.app || value.extension)) ||
      (value.widget && !value.widget.entry && (value.app || value.extension))
    )
      ctx.addIssue({ code: 'custom', message: 'Ambiguous or missing MAR Mini App entry' });
    const settings = Object.values(value.settings ?? {});
    if (settings.length > 128)
      ctx.addIssue({ code: 'custom', message: 'Invalid MAR Mini App settings' });
    for (const item of settings) {
      if (item.type === 'select' && !validSelection(item))
        ctx.addIssue({ code: 'custom', message: 'Invalid MAR Mini App selection' });
    }
  })
  .transform(({ entry, app, widget, ...rest }) => {
    // Old stored snapshots always have top-level entry. A new explicit widget stands alone.
    const legacy = entry ?? 'index.html';
    const main =
      app ?? (entry || (!widget?.entry && !rest.extension) ? { entry: legacy } : undefined);
    return {
      ...rest,
      ...(main && { app: main }),
      ...(widget && { widget: { ...widget, entry: widget.entry ?? legacy } })
    };
  });
export type MiniAppManifest = z.infer<typeof miniAppManifestSchema>;

export type MiniAppSurface = 'standalone' | 'widget';

/** Explicit requests never silently open a different surface. */
export function miniAppSurface(
  m: Pick<MiniAppManifest, 'app' | 'widget'>,
  requested?: MiniAppSurface
): MiniAppSurface | undefined {
  const target = requested ?? (m.app ? 'standalone' : 'widget');
  return (target === 'widget' ? m.widget : m.app) ? target : undefined;
}

// Only presentation fields vary. Routes, permissions and settings always use the original manifest.
export function localizedMiniApp<T extends Pick<MiniAppManifest, 'locales'>>(
  app: T,
  locale: string
): T {
  if (!app.locales) return app;
  return {
    ...app,
    ...app.locales['en-US'],
    ...(/^zh(?:-|$)/i.test(locale) ? app.locales['zh-CN'] : undefined)
  };
}

/** Localize form text without changing the declared values, defaults or validation. */
export function localizedMiniAppSetting(field: SelectSetting, locale: string): SelectSetting;
export function localizedMiniAppSetting(field: MiniAppSetting, locale: string): MiniAppSetting;
export function localizedMiniAppSetting(field: MiniAppSetting, locale: string): MiniAppSetting {
  if (!field.locales) return field;
  const chinese = /^zh(?:-|$)/i.test(locale);
  if (field.type === 'select') {
    const en = field.locales['en-US'];
    const zh = chinese ? field.locales['zh-CN'] : undefined;
    return {
      ...field,
      ...en,
      ...zh,
      optionLabels: { ...field.optionLabels, ...en?.optionLabels, ...zh?.optionLabels }
    };
  }
  return { ...field, ...field.locales['en-US'], ...(chinese && field.locales['zh-CN']) };
}
