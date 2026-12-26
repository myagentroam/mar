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
const field = {
  label: label.optional(),
  required: z.boolean().optional(),
  description: z.string().max(1024).optional()
};
const setting = z.discriminatedUnion('type', [
  z.strictObject({ ...field, type: z.literal('string'), default: z.string().max(4096).optional() }),
  z.strictObject({ ...field, type: z.literal('secret') }),
  z.strictObject({ ...field, type: z.literal('number'), default: z.number().finite().optional() }),
  z.strictObject({ ...field, type: z.literal('boolean'), default: z.boolean().optional() }),
  z.strictObject({
    ...field,
    type: z.literal('select'),
    options: z.array(label).min(1).max(128),
    default: label.optional()
  })
]);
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
  .strictObject({
    apiRevision: z.number().int().positive().safe().default(miniAppApiRevision),
    version: miniAppVersionSchema.optional(),
    ...displayFields,
    locales: z
      .strictObject({
        'zh-CN': z.strictObject(displayFields).optional(),
        'en-US': z.strictObject(displayFields).optional()
      })
      .optional(),
    entry: path.optional(),
    app: z.strictObject({ entry: path }).optional(),
    extension: z.strictObject({ entry: path }).optional(),
    icon: path.optional(),
    iconMode: z.enum(['original', 'template']).optional(),
    maskableIcon: path.optional(),
    themeColor: color.optional(),
    backgroundColor: color.optional(),
    widget: z
      .strictObject({
        entry: path.optional(),
        width: wireInteger.positive().optional(),
        height: wireInteger.positive().optional()
      })
      .optional(),
    chat: z.boolean().optional(),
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
    for (const item of settings)
      if (
        item.type === 'select' &&
        (new Set(item.options).size !== item.options.length ||
          (item.default !== undefined && !item.options.includes(item.default)))
      )
        ctx.addIssue({ code: 'custom', message: 'Invalid MAR Mini App selection' });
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
