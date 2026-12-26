import { afterEach } from 'vitest';
import type { ConversationItem } from '../../../src/model/workbench';
import { localePreferenceService } from '../../../src/service/locale-preference-service';

export function item(
  id: string,
  kind: string,
  payload: unknown = {},
  status: ConversationItem['status'] = 'COMPLETED',
  processGroup?: ConversationItem['processGroup']
): ConversationItem {
  const itemPayload =
    kind === 'reasoning' &&
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload)
      ? { representation: 'unspecified', ...payload }
      : payload;
  return {
    id,
    kind,
    status,
    payload: itemPayload,
    ...(processGroup === undefined ? {} : { processGroup })
  };
}
const originalLocale = localePreferenceService().locale.value;
afterEach(() => localePreferenceService().setLocale(originalLocale));
