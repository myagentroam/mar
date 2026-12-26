import { wireInteger } from './wire-values.js';
import { z } from 'zod';
import { resourceOwnershipSchema } from './enterprise.js';

/** Management projections never contain resolved connection data. */
export const networkProxyIdSchema = z.string().trim().min(1).max(128);
/** A model proxy is sensitive connection data, never part of a model summary. */
export const modelSocks5UrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      const port = Number(url.port || 1080);
      const username = decodeURIComponent(url.username);
      const password = decodeURIComponent(url.password);
      return (
        url.protocol === 'socks5:' &&
        url.hostname.length > 0 &&
        Number.isInteger(port) &&
        port > 0 &&
        port <= 65_535 &&
        (url.pathname === '' || url.pathname === '/') &&
        !url.search &&
        !url.hash &&
        (!password || Boolean(username)) &&
        new TextEncoder().encode(username).length <= 255 &&
        new TextEncoder().encode(password).length <= 255
      );
    } catch {
      return false;
    }
  }, 'A valid SOCKS5 proxy URL is required');

const name = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => value.normalize('NFKC').toLocaleLowerCase('en-US').length <= 128);

export const networkProxyReferenceSchema = z
  .object({
    id: networkProxyIdSchema,
    name: name.optional(),
    status: z.enum(['AVAILABLE', 'DELETED', 'DISABLED', 'ACCESS_DENIED'])
  })
  .strict();
export type NetworkProxyReference = z.infer<typeof networkProxyReferenceSchema>;
export const networkProxyOptionSchema = z
  .object({ id: networkProxyIdSchema, name, ownership: resourceOwnershipSchema })
  .strict();
export type NetworkProxyOption = z.infer<typeof networkProxyOptionSchema>;
const referenceCount = wireInteger.nonnegative();
export const networkProxySummarySchema = networkProxyOptionSchema.extend({
  enabled: z.boolean(),
  revision: wireInteger.positive(),
  createdAt: wireInteger,
  updatedAt: wireInteger
});
export type NetworkProxySummary = z.infer<typeof networkProxySummarySchema>;
export const networkProxyImpactSchema = z
  .object({
    referenceCount,
    items: z.array(
      z
        .object({
          type: z.enum(['MODEL', 'CREDENTIAL', 'CONNECTOR']),
          id: z.string().optional(),
          name: z.string().optional(),
          ownership: resourceOwnershipSchema.optional()
        })
        .strict()
    )
  })
  .strict();
export type NetworkProxyImpact = z.infer<typeof networkProxyImpactSchema>;
const revision = wireInteger.positive();
export const networkProxyCreateSchema = z
  .object({
    name,
    ownership: resourceOwnershipSchema,
    enabled: z.boolean(),
    socks5Url: modelSocks5UrlSchema
  })
  .strict();
export const networkProxyUpdateSchema = z
  .object({ name, enabled: z.boolean(), revision, socks5Url: modelSocks5UrlSchema.optional() })
  .strict();
export const networkProxyDeleteSchema = z
  .object({ revision, referenceCount: wireInteger.nonnegative() })
  .strict();
export const networkProxyTestSchema = z.union([
  z.object({ id: networkProxyIdSchema }).strict(),
  z.object({ socks5Url: modelSocks5UrlSchema }).strict()
]);
export type NetworkProxyCreateInput = z.infer<typeof networkProxyCreateSchema>;
export type NetworkProxyUpdateInput = z.infer<typeof networkProxyUpdateSchema>;
export type NetworkProxyDeleteInput = z.infer<typeof networkProxyDeleteSchema>;
export type NetworkProxyTestInput = z.infer<typeof networkProxyTestSchema>;
export const networkProxyListSchema = z
  .object({ items: z.array(networkProxySummarySchema) })
  .strict();
export const networkProxyOptionsSchema = z
  .object({ items: z.array(networkProxyOptionSchema) })
  .strict();
export const networkProxyTestResultSchema = z
  .object({ durationMs: wireInteger.nonnegative() })
  .strict();
