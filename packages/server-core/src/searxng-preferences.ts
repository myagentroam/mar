import type { Pool, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';

const key = 'searxng';
const language = /^(?:auto|[a-z]{2,3}(?:-[a-zA-Z]{2})?)$/u;
const engine = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => value.trim() === value && !/[,\p{Cc}]/u.test(value));
const schema = z
  .object({
    engines: z.array(engine).max(100).optional(),
    language: z.string().regex(language).optional(),
    safesearch: z.number().int().min(0).max(2).optional()
  })
  .strict();
const catalog = z.object({
  engines: z
    .array(z.object({ name: z.string(), languages: z.array(z.string()).optional() }))
    .max(2000)
});
export class SearchCatalogUnavailable extends Error {}

/** The settings table owns global defaults. The upstream only supplies available choices. */
export class SearxngPreferences {
  constructor(
    private readonly database: { raw: Pick<Pool, 'execute'> },
    private readonly search: {
      endpoint: string | null;
      canRequest?: () => boolean;
      request?: typeof fetch;
    }
  ) {}
  async options() {
    const { endpoint, request, canRequest } = this.search;
    if (!endpoint || canRequest?.() === false) throw new SearchCatalogUnavailable();
    try {
      const response = await (request ?? fetch)(new URL('/config', endpoint), {
        redirect: 'error',
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new SearchCatalogUnavailable();
      const result = catalog.parse(await response.json());
      const engines = new Set<string>(),
        languages = new Set(['all', 'auto']);
      for (const item of result.engines) {
        if (!engine.safeParse(item.name).success) continue;
        engines.add(item.name);
        for (const value of item.languages ?? []) if (language.test(value)) languages.add(value);
      }
      if (!engines.size) throw new SearchCatalogUnavailable();
      return { engines: [...engines].sort(), languages: [...languages].sort() };
    } catch {
      throw new SearchCatalogUnavailable();
    }
  }
  async read() {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT setting_value FROM system_settings WHERE setting_key=?',
      [key]
    );
    const value: unknown = rows[0]?.setting_value ?? {};
    if (Buffer.isBuffer(value)) return schema.parse(JSON.parse(value.toString('utf8')));
    return schema.parse(typeof value === 'string' ? JSON.parse(value) : value);
  }
  async write(body: unknown) {
    const envelope = z
      .object({ config: z.string().max(4096) })
      .strict()
      .safeParse(body);
    if (!envelope.success) throw new Error('SYSTEM_SETTING_INPUT_INVALID');
    let settings: z.infer<typeof schema>;
    try {
      settings = schema.parse(JSON.parse(envelope.data.config));
    } catch {
      throw new Error('SYSTEM_SETTING_INPUT_INVALID');
    }
    const { engines = [], language: lang } = settings;
    if (engines.length || lang) {
      const choices = await this.options();
      if (
        new Set(engines).size !== engines.length ||
        engines.some((name) => !choices.engines.includes(name)) ||
        (lang && !choices.languages.includes(lang))
      )
        throw new Error('SYSTEM_SETTING_INPUT_INVALID');
    }
    await this.database.raw.execute(
      'INSERT INTO system_settings (setting_key,setting_value,updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_at=VALUES(updated_at)',
      [key, JSON.stringify(settings), Date.now()]
    );
  }
  async apply(params: URLSearchParams) {
    const settings = await this.read();
    if (settings.engines?.length) {
      // SearXNG silently falls back to its default providers if no supplied name resolves.
      // Check the current catalog without sending the query; never widen a stale selection.
      const catalog = await this.options();
      const active = settings.engines.filter((name) => catalog.engines.includes(name));
      if (!active.length) throw new SearchCatalogUnavailable();
      params.set('engines', active.join(','));
    }
    if (settings.language) params.set('language', settings.language);
    if (settings.safesearch !== undefined) params.set('safesearch', String(settings.safesearch));
  }
}
