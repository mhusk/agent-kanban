import { z } from 'zod';

export const EntityIdSchema = z.string().trim().min(1).max(128);

const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const LEGACY_MIDNIGHT_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T00:00(?::00(?:\.000)?)?Z$/;

export function isValidIsoDateOnly(value: string): boolean {
  if (!ISO_DATE_ONLY_REGEX.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

export function isIsoDateOnly(value: string): boolean {
  return isValidIsoDateOnly(value.trim());
}

export function isLegacyMidnightUtcDateOnly(value: string): boolean {
  return LEGACY_MIDNIGHT_UTC_REGEX.test(value.trim());
}

/**
 * Each call returns a new Zod instance.
 * MCP JSON Schema emits `$ref` when two fields share one instance, which made
 * `checkBackAt` point at `#/properties/due`.
 */
export function calendarDateSchema() {
  return z
    .string()
    .trim()
    .refine(isValidIsoDateOnly, { message: 'Invalid calendar date (expected YYYY-MM-DD)' })
    .describe('Calendar date YYYY-MM-DD');
}

export function isoDateTimeSchema() {
  return z.string().datetime({ offset: true });
}

export function cardDueSchema() {
  return z
    .union([calendarDateSchema(), isoDateTimeSchema()])
    .describe(
      'Calendar date YYYY-MM-DD (preferred for date-only dues) or ISO-8601 datetime with offset',
    );
}

/**
 * Fresh instance per call so MCP JSON Schema does not `$ref` date fields to each other.
 */
export function dueInputSchema() {
  return z
    .union([calendarDateSchema(), isoDateTimeSchema()])
    .describe(
      'Real deadline for the card (YYYY-MM-DD preferred for date-only dues, or ISO-8601 datetime with offset). Separate from nextActionAt (when to resurface the card). Null clears the deadline. Do not pass together with dueInDays.',
    );
}

export function dueInDaysInputSchema() {
  return z
    .number()
    .int()
    .min(0)
    .max(3650)
    .describe(
      'Relative deadline in calendar days from today in the household timezone (0 = today, 1 = tomorrow). Resolves server-side to YYYY-MM-DD with dueHasTime=false. Do not pass together with due.',
    );
}

export function nextActionAtInputSchema() {
  return z
    .union([calendarDateSchema(), isoDateTimeSchema()])
    .describe(
      'Single resurface date/time for when the card should next come back for attention (YYYY-MM-DD resolves server-side to 09:00 in the household timezone, or ISO-8601 datetime with offset). Stored canonically as UTC ISO. Null clears the resurface date. Do not pass together with nextActionInDays.',
    );
}

export function nextActionInDaysInputSchema() {
  return z
    .number()
    .int()
    .min(0)
    .max(3650)
    .describe(
      'Relative resurface date in calendar days from today at 09:00 in the household timezone (e.g. 2 = 2 days out at 09:00 local). Resolved server-side into nextActionAt. Do not pass together with nextActionAt.',
    );
}

export const IsoDateOnlySchema = calendarDateSchema();

export const IsoDateTimeSchema = isoDateTimeSchema();

export const CardDueSchema = cardDueSchema();

export const TagSchema = z.string().trim().min(1).max(50);

/** Cap for note-to-note, note-to-card, and card-to-note id lists. */
export const MAX_ENTITY_LINKS = 50;

/**
 * Canonical tag form: trimmed and lowercased.
 * Matching and vocabulary aggregation use this so pre-v1.1 mixed-case tags still collide.
 */
export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

/**
 * Trims, lowercases, and dedupes tags, preserving the first occurrence's order.
 * Empty strings are dropped.
 */
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of tags) {
    const normalized = normalizeTag(tag);
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/** Write-path tag list. `CardSchema` keeps the plain `TagSchema` so stored mixed-case docs still parse. */
export const NormalizedTagsSchema = z.array(TagSchema).transform((tags) => normalizeTags(tags));

export const HandleSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Handle must start with a letter/digit and use a-z, 0-9, _, -');

export const NoteSchema = z.string().trim().min(1).max(1000);

const validIanaTimezones = new Set<string>();

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.trim() !== tz) {
    return false;
  }
  if (validIanaTimezones.has(tz)) {
    return true;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    validIanaTimezones.add(tz);
    return true;
  } catch {
    return false;
  }
}

export const IanaTimezoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine(isValidIanaTimezone, { message: 'Invalid IANA timezone' });

export const HttpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL must use http or https protocol' },
  );

export const HttpsUrlSchema = z
  .string()
  .trim()
  .url()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL must use https protocol' },
  );

export const DevWebhookUrlSchema = z
  .string()
  .trim()
  .url()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        if (parsed.protocol === 'https:') {
          return true;
        }
        return (
          parsed.protocol === 'http:' &&
          (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
        );
      } catch {
        return false;
      }
    },
    { message: 'Webhook URL must use https (or http://localhost / http://127.0.0.1 in emulator)' },
  );
