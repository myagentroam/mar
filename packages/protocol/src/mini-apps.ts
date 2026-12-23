import { z } from 'zod';

/** Only palette values may enter the developer guide; no CSS expressions or arbitrary text. */
export const miniAppColorNames = [
  'bg',
  'surface',
  'fill-selection',
  'fill-row-hover',
  'text',
  'muted',
  'border',
  'accent',
  'on-accent',
  'danger',
  'focus'
] as const;

/** Inheritable MAR UI colors, excluding dimensions, shadows and component-private state. */
export const miniAppUiColorNames = [
  'ui-action-hover-overlay',
  'ui-bg-panel',
  'ui-bg-subtle',
  'ui-border-default',
  'ui-border-medium',
  'ui-border-subtle',
  'ui-color-danger-bg',
  'ui-color-danger-text',
  'ui-color-success-bg',
  'ui-color-success-text',
  'ui-color-warning-bg',
  'ui-color-warning-text',
  'ui-control-color-danger',
  'ui-control-color-warning',
  'ui-control-focus',
  'ui-control-intent-fg',
  'ui-control-intent-fill-base',
  'ui-control-link-hover',
  'ui-control-link-text',
  'ui-control-primary-active',
  'ui-control-primary-bg',
  'ui-control-primary-fg',
  'ui-control-primary-hover',
  'ui-dialog-scrim',
  'ui-dialog-surface',
  'ui-fill-row-hover',
  'ui-fill-selection',
  'ui-fill-soft',
  'ui-fill-subtle',
  'ui-form-border',
  'ui-form-border-focus',
  'ui-form-border-hover',
  'ui-input-border',
  'ui-input-border-focus',
  'ui-input-border-hover',
  'ui-link-hover-text-color',
  'ui-link-text-color',
  'ui-loading-mask',
  'ui-message-error-color',
  'ui-message-success-color',
  'ui-message-surface',
  'ui-message-warning-color',
  'ui-overlay-border',
  'ui-overlay-row-hover',
  'ui-overlay-surface',
  'ui-primary-button-active',
  'ui-primary-button-bg',
  'ui-primary-button-border',
  'ui-primary-button-fg',
  'ui-primary-button-hover',
  'ui-scrollbar-thumb',
  'ui-table-bg',
  'ui-table-header-bg',
  'ui-table-row-hover-bg',
  'ui-text-disabled',
  'ui-text-muted',
  'ui-text-primary',
  'ui-text-secondary'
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
  .record(z.enum([...miniAppColorNames, ...miniAppUiColorNames]), miniAppColorSchema)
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
export const miniAppManifestSchema = z
  .strictObject({
    apiRevision: z.number().int().positive().safe().nullable().optional(),
    ...displayFields,
    locales: z
      .strictObject({
        'zh-CN': z.strictObject(displayFields).optional(),
        'en-US': z.strictObject(displayFields).optional()
      })
      .optional(),
    entry: path.default('index.html'),
    icon: path.optional(),
    maskableIcon: path.optional(),
    themeColor: color.optional(),
    backgroundColor: color.optional(),
    widget: z
      .strictObject({
        entry: path.optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional()
      })
      .optional(),
    chat: z.boolean().optional(),
    settings: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u), setting).optional()
  })
  .superRefine((value, ctx) => {
    const settings = Object.values(value.settings ?? {});
    if (
      settings.length > 128 ||
      (value.apiRevision === null && (value.chat || settings.length > 0))
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid Mini App settings' });
    for (const item of settings)
      if (
        item.type === 'select' &&
        (new Set(item.options).size !== item.options.length ||
          (item.default !== undefined && !item.options.includes(item.default)))
      )
        ctx.addIssue({ code: 'custom', message: 'Invalid Mini App selection' });
  });
export type MiniAppManifest = z.infer<typeof miniAppManifestSchema> & {
  apiRevision: number | null;
};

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
