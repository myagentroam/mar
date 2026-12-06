import { createHmac, timingSafeEqual } from 'node:crypto';
import { directFileOpenSchema, type DirectFileOpen } from './direct-transfer.js';
import { NODE_STREAM_GRANT_MAX } from './node-stream-wire.js';

export const DIRECT_FILE_TICKET_TTL_MS = 5 * 60_000;
type FileStreamKind = 'file-upload' | 'file-download';

function signature(key: string, body: string): Buffer {
  return createHmac('sha256', Buffer.from(key, 'base64url'))
    .update('mar-direct-file/v1:')
    .update(body)
    .digest();
}

/** Server and Node only. The file ticket key belongs to one authenticated ICE carrier. */
export function signDirectFileTicket(
  key: string,
  kind: FileStreamKind,
  expiresAt: number,
  payload: DirectFileOpen
): string | undefined {
  const body = Buffer.from(JSON.stringify([kind, expiresAt, payload])).toString('base64url');
  const ticket = `${body}.${signature(key, body).toString('base64url')}`;
  return ticket.length <= NODE_STREAM_GRANT_MAX ? ticket : undefined;
}

export function verifyDirectFileTicket(
  key: string,
  kind: FileStreamKind,
  ticket: string,
  now: number
): DirectFileOpen | undefined {
  if (ticket.length > NODE_STREAM_GRANT_MAX) return undefined;
  const [body, mac, extra] = ticket.split('.');
  if (!body || !mac || extra !== undefined) return undefined;
  const expected = signature(key, body);
  const actual = Buffer.from(mac, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  // Only the authenticated issuer can produce a matching MAC; parse after verifying it.
  const [signedKind, expiresAt, payload] = JSON.parse(Buffer.from(body, 'base64url').toString());
  if (signedKind !== kind || !Number.isSafeInteger(expiresAt) || expiresAt <= now) return undefined;
  const result = directFileOpenSchema.safeParse(payload);
  if (
    result.success &&
    result.data.transfer.direction === (kind === 'file-upload' ? 'UPLOAD' : 'DOWNLOAD')
  )
    return result.data;
}
