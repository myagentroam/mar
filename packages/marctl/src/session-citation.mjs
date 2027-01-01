import { sessionReference } from '@myagentroam/protocol/session-reference';
import { MarctlError } from './errors.mjs';

/** Preserve opaque anchors when available. Never copy message bodies or arbitrary result fields. */
export function citation(address, sessionId, title, hit, excerpt) {
  const anchor = !hit
    ? {}
    : hit.messageRef
      ? { messageRef: hit.messageRef }
      : { segmentId: hit.segmentId, itemId: hit.itemId };
  const reference =
    typeof title === 'string' &&
    (!hit || anchor.messageRef || anchor.segmentId) &&
    sessionReference({ ...address, sessionId, ...anchor }, title, hit?.timestamp, excerpt);
  if (!reference)
    throw new MarctlError('The authorized address or message anchor is invalid.', {
      code: 'MARCTL_RESPONSE_INVALID'
    });
  return reference;
}
