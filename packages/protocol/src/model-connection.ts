import { z } from 'zod';
import { networkProxyReferenceSchema, modelSocks5UrlSchema } from './network-proxy.js';

export const marAgentModelConnectionDetailsSchema = z
  .object({
    socks5Url: modelSocks5UrlSchema.nullable(),
    networkProxy: networkProxyReferenceSchema.optional()
  })
  .strict()
  .superRefine((details, context) => {
    if (details.networkProxy !== undefined && details.socks5Url !== null)
      context.addIssue({
        code: 'custom',
        path: ['networkProxy'],
        message: 'A network proxy reference cannot be combined with an inline proxy URL'
      });
  });
