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
const catalog = z.object({ engines: z.array(z.unknown()).max(2000) });
const entry = z.object({ name: engine, languages: z.array(z.unknown()).catch([]) });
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
      for (const raw of result.engines) {
        const item = entry.safeParse(raw);
        if (!item.success) continue;
        engines.add(item.data.name);
        for (const value of item.data.languages)
          if (typeof value === 'string' && language.test(value)) languages.add(value);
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
    if (!rows.length) return {};
    // An incompatible stored value must not block other settings or silently enable default engines.
    const raw: unknown = rows[0]?.setting_value;
    const value = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    try {
      return schema.safeParse(typeof value === 'string' ? JSON.parse(value) : value).data ?? null;
    } catch {
      return null;
    }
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
    if (settings === null) throw new SearchCatalogUnavailable();
    if (settings.engines?.length) {
      // SearXNG silently falls back to its default providers if no supplied name resolves.
      // Validate the default selection without rewriting native query syntax.
      const catalog = await this.options();
      const active = settings.engines.filter((name) => catalog.engines.includes(name));
      if (!active.length) throw new SearchCatalogUnavailable();
      params.set('engines', active.join(','));
    }
    if (settings.language) params.set('language', settings.language);
    if (settings.safesearch !== undefined) params.set('safesearch', String(settings.safesearch));
  }
}
