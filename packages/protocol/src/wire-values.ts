import { z } from 'zod';

// Only fields with an explicit safe-integer bound require Number.isSafeInteger.
export const wireInteger = z.number().refine(Number.isInteger);

// Validate without normalizing whitespace in a URL supplied by the peer.
export const wireUrl = z.string().refine((value) => URL.canParse(value), { abort: true });

// Existing timestamps allow minute precision and offsets with or without a colon.
// Validate the calendar and clock separately without rewriting the wire value.
const date = z.iso.date();
const time = z.iso.time();
function validTimestamp(value: string, zone: RegExp): boolean {
  const suffix = zone.exec(value);
  return (
    suffix !== null &&
    value[10] === 'T' &&
    date.safeParse(value.slice(0, 10)).success &&
    time.safeParse(value.slice(11, suffix.index)).success
  );
}
export const utcTimestamp = z.string().refine((value) => validTimestamp(value, /Z$/u));
export const offsetTimestamp = z
  .string()
  .refine((value) => validTimestamp(value, /(?:Z|[+-]\d{2}:?\d{2})$/u));
