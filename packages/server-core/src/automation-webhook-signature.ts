import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { AutomationWebhookChannel } from '@myagentroam/protocol';

const deliveryPattern = /^[A-Za-z0-9_-]{1,128}$/;
const CLOCK_WINDOW_SECONDS = 300;

interface WebhookSignature {
  matches(secret: string): boolean;
  /** Read only after matches has authenticated the payload. */
  delivery(): { id: string; ping: boolean } | undefined;
}

/** Selects exactly the verification format named by the URL. Signatures use the original bytes. */
export function automationWebhookSignature(
  channel: AutomationWebhookChannel,
  headers: IncomingHttpHeaders,
  body: Buffer,
  now: number
): WebhookSignature | undefined {
  if (channel === 'github') {
    const id = headers['x-github-delivery'];
    const signature = headers['x-hub-signature-256'];
    const event = headers['x-github-event'];
    if (
      typeof id !== 'string' ||
      !deliveryPattern.test(id) ||
      typeof event !== 'string' ||
      typeof signature !== 'string' ||
      !/^sha256=[a-f0-9]{64}$/.test(signature)
    )
      return undefined;
    const mac = Buffer.from(signature.slice(7), 'hex');
    return {
      matches: (secret: string) =>
        timingSafeEqual(mac, createHmac('sha256', secret).update(body).digest()),
      delivery: () => {
        const payload = githubPayload(body);
        if (payload === undefined) return undefined;
        // GitHub authenticates the body, not the event or delivery-ID headers.
        return {
          id: createHash('sha256').update(body).digest('hex'),
          ping:
            typeof payload.zen === 'string' &&
            Number.isSafeInteger(payload.hook_id) &&
            isRecord(payload.hook)
        };
      }
    };
  }
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signature = headers['webhook-signature'];
  if (
    typeof id !== 'string' ||
    !deliveryPattern.test(id) ||
    typeof timestamp !== 'string' ||
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > CLOCK_WINDOW_SECONDS ||
    typeof signature !== 'string'
  )
    return undefined;
  const signatures = signature
    .split(' ')
    .filter((value) => /^v1,[A-Za-z0-9+/]{43}=$/.test(value))
    .map((value) => Buffer.from(value.slice(3), 'base64'));
  if (signatures.length === 0) return undefined;
  return {
    delivery: () => ({ id, ping: false }),
    matches: (secret: string) => {
      const mac = createHmac('sha256', Buffer.from(secret.slice('whsec_'.length), 'base64'))
        .update(`${id}.${timestamp}.`)
        .update(body)
        .digest();
      return signatures.some((value) => timingSafeEqual(mac, value));
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function githubPayload(body: Buffer): Record<string, unknown> | undefined {
  try {
    const payload: unknown = JSON.parse(body.toString('utf8'));
    return isRecord(payload) ? payload : undefined;
  } catch {
    return undefined;
  }
}
