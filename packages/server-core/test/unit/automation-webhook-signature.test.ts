// @test-covers packages/server-core/src/automation-webhook-signature.ts
import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { automationWebhookSignature } from '../../src/automation-webhook-signature.js';

const key = Buffer.alloc(32, 5);
const secret = `whsec_${key.toString('base64')}`;
const now = Date.parse('2026-12-11T00:00:00Z');
const body = Buffer.from('{ "message": "hello" }');
const changed = Buffer.from('{"message":"hello"}');

it('verifies GitHub raw bytes with the literal Secret', () => {
  const headers = {
    'x-github-delivery': 'github-1',
    'x-github-event': 'push',
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
  };
  const signature = automationWebhookSignature('github', headers, body, now);
  expect(signature?.matches(secret)).toBe(true);
  expect(signature?.delivery()).toEqual({
    id: expect.stringMatching(/^[a-f0-9]{64}$/),
    ping: false
  });
  expect(signature?.matches(`${secret}x`)).toBe(false);
  expect(automationWebhookSignature('github', headers, changed, now)?.matches(secret)).toBe(false);
  expect(automationWebhookSignature('gitlab', headers, body, now)).toBeUndefined();
});

it('derives the identity and ping status only from the verified GitHub body', () => {
  const ping = Buffer.from(JSON.stringify({ zen: 'Keep it simple.', hook_id: 42, hook: {} }));
  const verify = (payload: Buffer, id: string, event: string) => {
    const signature = automationWebhookSignature(
      'github',
      {
        'x-github-delivery': id,
        'x-github-event': event,
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`
      },
      payload,
      now
    );
    expect(signature?.matches(secret)).toBe(true);
    return signature!.delivery();
  };
  const verification = verify(ping, 'delivery-1', 'ping');
  expect(verification?.ping).toBe(true);
  expect(verify(ping, 'delivery-2', 'push')).toEqual(verification);
  const event = verify(body, 'delivery-3', 'push');
  expect(event?.ping).toBe(false);
  expect(verify(body, 'delivery-4', 'push')).toEqual(event);
  expect(event?.id).not.toBe(verification?.id);
  expect(verify(Buffer.from('[]'), 'delivery-5', 'push')).toBeUndefined();
});

it('verifies GitLab delivery ID, timestamp and raw body and rejects stale or unsigned requests', () => {
  const timestamp = String(now / 1000);
  const signed = createHmac('sha256', key)
    .update(`gitlab-1.${timestamp}.`)
    .update(body)
    .digest('base64');
  const headers = {
    'webhook-id': 'gitlab-1',
    'webhook-timestamp': timestamp,
    'webhook-signature': `v2,ignored v1,${signed}`
  };
  const signature = automationWebhookSignature('gitlab', headers, body, now);
  expect(signature?.delivery()).toEqual({ id: 'gitlab-1', ping: false });
  expect(signature?.matches(secret)).toBe(true);
  expect(automationWebhookSignature('gitlab', headers, changed, now)?.matches(secret)).toBe(false);
  expect(
    automationWebhookSignature(
      'gitlab',
      { ...headers, 'webhook-id': 'gitlab-2' },
      body,
      now
    )?.matches(secret)
  ).toBe(false);
  expect(automationWebhookSignature('gitlab', headers, body, now + 301_000)).toBeUndefined();
  expect(
    automationWebhookSignature('gitlab', { 'x-gitlab-token': secret }, body, now)
  ).toBeUndefined();
});
