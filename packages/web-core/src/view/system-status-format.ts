import type { Health } from '@myagentroam/protocol';
import { translate } from '../service/locale-preference-service.js';
export function msg(key: string, parameters?: Record<string, string | number>): string {
  return translate(`systemInformation.status.${key}`, parameters);
}
export function healthLabel(state: string): string {
  return msg(`state.${state}`);
}
export function healthTag(state: Health) {
  if (state === 'normal') return 'success';
  if (state === 'degraded' || state === 'partial') return 'warning';
  if (state === 'failed') return 'danger';
  return 'info';
}
export function elapsed(ms: number) {
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  return hours >= 24
    ? msg('elapsedDays', { days: Math.floor(hours / 24), hours: hours % 24 })
    : hours
      ? msg('elapsedHours', { hours, minutes: minutes % 60 })
      : minutes
        ? msg('elapsedMinutes', { minutes })
        : msg('underMinute');
}
export function statusDate(startDay: string, index: number): string {
  // Plain date labels have no instant; calendar arithmetic must not apply the browser offset.
  const date = new Date(startDay);
  date.setUTCDate(date.getUTCDate() + index);
  return date.toISOString().slice(0, 10);
}
