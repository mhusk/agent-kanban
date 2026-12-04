import { DateTime } from 'luxon';
import { z } from 'zod';
import { EntityIdSchema, IsoDateOnlySchema, IsoDateTimeSchema, TagSchema } from './common.js';
import { CardStatusSchema } from './card.js';

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function firstQueryValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return firstQueryValue(value[0]);
  }
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
}

function blankToUndefined(input: unknown): unknown {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return input;
  }
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    next[key] = firstQueryValue(value);
  }
  return next;
}

export function isMondayCalendarDate(value: string): boolean {
  const [yearStr, monthStr, dayStr] = value.split('-');
  const parsed = DateTime.fromObject(
    { year: Number(yearStr), month: Number(monthStr), day: Number(dayStr) },
    { zone: 'utc' },
  );
  return parsed.isValid && parsed.weekday === 1;
}

const boundedDays = (fallback: number) =>
  z.coerce.number().int().min(1).max(365).optional().default(fallback);

export const WeeklyAnalyticsQuerySchema = z.preprocess(
  blankToUndefined,
  z.object({
    weeks: z.coerce.number().int().min(1).max(26).optional().default(8),
    weekStart: IsoDateOnlySchema.refine(isMondayCalendarDate, {
      message: 'weekStart must be a Monday (YYYY-MM-DD)',
    }).optional(),
    assignedTo: z.union([z.literal('me'), EntityIdSchema]).optional(),
    tag: TagSchema.optional(),
    doingStaleDays: boundedDays(3),
    blockedNoFollowUpStaleDays: boundedDays(3),
    blockedStaleDays: boundedDays(5),
    todoStaleDays: boundedDays(14),
  }),
);
export type WeeklyAnalyticsQuery = z.infer<typeof WeeklyAnalyticsQuerySchema>;

export const StaleReasonSchema = z.enum([
  'doing_aged',
  'blocked_no_follow_up',
  'blocked_aged',
  'todo_untouched',
]);
export type StaleReason = z.infer<typeof StaleReasonSchema>;

export const WeeklyTrendBucketSchema = z.object({
  weekStart: IsoDateOnlySchema,
  weekEnd: IsoDateOnlySchema,
  label: z.string().min(1),
  created: z.number().int().min(0),
  oneOffCompleted: z.number().int().min(0),
  recurringCompleted: z.number().int().min(0),
  totalCompleted: z.number().int().min(0),
  netDelta: z.number().int(),
});
export type WeeklyTrendBucket = z.infer<typeof WeeklyTrendBucketSchema>;

export const WipColumnSummarySchema = z.object({
  count: z.number().int().min(0),
  avgAgeDays: z.number().min(0).nullable(),
  oldestAgeDays: z.number().min(0).nullable(),
});
export type WipColumnSummary = z.infer<typeof WipColumnSummarySchema>;

export const WipSummarySchema = z.object({
  todo: WipColumnSummarySchema,
  doing: WipColumnSummarySchema,
  blocked: WipColumnSummarySchema,
  snoozed: z.number().int().min(0),
  overdue: z.number().int().min(0),
  dueSoon: z.number().int().min(0),
});
export type WipSummary = z.infer<typeof WipSummarySchema>;

export const StaleCardSummarySchema = z.object({
  id: EntityIdSchema,
  title: z.string().min(1),
  status: CardStatusSchema,
  staleReason: StaleReasonSchema,
  enteredStatusAt: IsoDateTimeSchema,
  lastTouchedAt: IsoDateTimeSchema,
  ageDays: z.number().min(0),
  tags: z.array(z.string()),
  assignedUserIds: z.array(EntityIdSchema),
});
export type StaleCardSummary = z.infer<typeof StaleCardSummarySchema>;

export const CompletedCardSummarySchema = z.object({
  id: EntityIdSchema,
  title: z.string().min(1),
  status: CardStatusSchema,
  recurring: z.boolean(),
  occurrenceCount: z.number().int().min(1),
  completedAt: IsoDateTimeSchema,
  tags: z.array(z.string()),
  assignedUserIds: z.array(EntityIdSchema),
});
export type CompletedCardSummary = z.infer<typeof CompletedCardSummarySchema>;

export const StaleThresholdsSchema = z.object({
  doingStaleDays: z.number().int().min(1).max(365),
  blockedNoFollowUpStaleDays: z.number().int().min(1).max(365),
  blockedStaleDays: z.number().int().min(1).max(365),
  todoStaleDays: z.number().int().min(1).max(365),
});
export type StaleThresholds = z.infer<typeof StaleThresholdsSchema>;

export const WeeklyAnalyticsResponseSchema = z.object({
  timezone: z.string().min(1),
  generatedAt: IsoDateTimeSchema,
  weeks: z.number().int().min(1).max(26),
  selectedWeekStart: IsoDateOnlySchema,
  thresholds: StaleThresholdsSchema,
  filters: z.object({
    assignedTo: EntityIdSchema.nullable(),
    tag: z.string().nullable(),
  }),
  trend: z.array(WeeklyTrendBucketSchema),
  wip: WipSummarySchema,
  staleCards: z.array(StaleCardSummarySchema),
  completedCards: z.array(CompletedCardSummarySchema),
});
export type WeeklyAnalyticsResponse = z.infer<typeof WeeklyAnalyticsResponseSchema>;

export function formatWeekLabel(weekStart: string): string {
  const [yearStr, monthStr, dayStr] = weekStart.split('-');
  const month = Number(monthStr);
  const day = Number(dayStr);
  const name = MONTHS[month - 1];
  if (!yearStr || !name || !Number.isInteger(day)) {
    return weekStart;
  }
  return `${name} ${day}`;
}
