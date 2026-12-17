export const RETENTION_DAYS = 90;

/** Status dates follow the Server process calendar. Durations use elapsed milliseconds. */
export function statusTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
export function dayOf(at: number): string {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-');
}
// A date without an offset is local only when it includes the time. Advance the
// civil date, not a fixed number of hours (DST and midnight transitions).
export function dayStart(day: string, offset = 0): number {
  const date = new Date(day + 'T00:00:00');
  if (!offset) return date.getTime();
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}
export function dayAtOffset(day: string, offset: number): string {
  return dayOf(dayStart(day, offset));
}

export function retainedStartDay(today: string): string {
  return dayAtOffset(today, 1 - RETENTION_DAYS);
}
