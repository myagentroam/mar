import { z } from 'zod';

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
