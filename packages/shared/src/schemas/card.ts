import { z } from 'zod';
import { rejectConflictingChecklistMarks } from '../utils/checklistItem.js';
import {
  parseClockTimeString,
  parseMonthlyOrdinalInput,
  parseNthWeekdayPresetName,
  parsePresetString,
  parseWeekdayInput,
} from '../utils/recurrenceFormat.js';
import { deriveNextActionFromLegacy, parseLegacyWaitingOnString } from '../utils/schedule.js';
import {
  CardDueSchema,
  EntityIdSchema,
  IsoDateOnlySchema,
  HttpUrlSchema,
  IanaTimezoneSchema,
  IsoDateTimeSchema,
  cardDueSchema,
  dueInDaysInputSchema,
  dueInputSchema,
  isValidIanaTimezone,
  isoDateTimeSchema,
  nextActionAtInputSchema,
  nextActionInDaysInputSchema,
  MAX_ENTITY_LINKS,
  NormalizedTagsSchema,
  NoteSchema,
  TagSchema,
  normalizeTag,
} from './common.js';
import { ShipmentsSchema } from './shipment.js';

export const CardStatusSchema = z.enum(['todo', 'doing', 'blocked', 'done']);
export type CardStatus = z.infer<typeof CardStatusSchema>;

export const ChecklistItemSchema = z
  .object({
    id: EntityIdSchema,
    text: z.string().trim().min(1).max(500),
    checked: z.boolean().default(false),
    declined: z.boolean().default(false),
    due: IsoDateOnlySchema.nullable().default(null),
  })
  .superRefine(rejectConflictingChecklistMarks);
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const ChecklistSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(200),
  items: z.array(ChecklistItemSchema).default([]),
});
export type Checklist = z.infer<typeof ChecklistSchema>;

export const LinkAttachmentSchema = z.object({
  id: EntityIdSchema,
  url: HttpUrlSchema,
  label: z.string().trim().min(1).max(200).nullable().optional(),
  createdAt: IsoDateTimeSchema.optional(),
});
export type LinkAttachment = z.infer<typeof LinkAttachmentSchema>;

export const CreateLinkAttachmentInputSchema = z.object({
  url: HttpUrlSchema,
  label: z.string().trim().min(1).max(200).optional(),
});
export type CreateLinkAttachmentInput = z.infer<typeof CreateLinkAttachmentInputSchema>;

export const UpdateLinkAttachmentInputSchema = z
  .object({
    id: EntityIdSchema.optional(),
    url: HttpUrlSchema,
    label: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();
export type UpdateLinkAttachmentInput = z.infer<typeof UpdateLinkAttachmentInputSchema>;

const CRON_FIELD_REGEX = /^[A-Za-z0-9*,/?#-]+$/;

export function isValidFiveFieldCron(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return false;
  }
  return fields.every((field) => CRON_FIELD_REGEX.test(field));
}

export const CronExpressionSchema = z.string().trim().min(9).max(120).refine(isValidFiveFieldCron, {
  message: 'Cron expression must contain exactly 5 valid cron fields',
});

export const RecurrenceUnitSchema = z.enum(['days', 'weeks', 'months']);
export type RecurrenceUnit = z.infer<typeof RecurrenceUnitSchema>;

const RecurrenceLeadDaysSchema = z.number().int().min(0).max(365).optional();

export const CronRecurrenceSchema = z.object({
  type: z.literal('cron'),
  expression: CronExpressionSchema,
  timezone: IanaTimezoneSchema.optional(),
  autoDefer: z.boolean().optional(),
  leadDays: RecurrenceLeadDaysSchema,
});
export type CronRecurrence = z.infer<typeof CronRecurrenceSchema>;

export const IntervalRecurrenceSchema = z.object({
  type: z.literal('interval_after_completion'),
  every: z.number().int().min(1).max(3650),
  unit: RecurrenceUnitSchema,
  timezone: IanaTimezoneSchema.optional(),
  autoDefer: z.boolean().optional(),
  leadDays: RecurrenceLeadDaysSchema,
});
export type IntervalRecurrence = z.infer<typeof IntervalRecurrenceSchema>;

export const MonthlyWeekdayOrdinalSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(-1),
]);

export const MonthlyNthWeekdayRecurrenceSchema = z.object({
  type: z.literal('monthly_nth_weekday'),
  nth: MonthlyWeekdayOrdinalSchema,
  weekday: z.number().int().min(0).max(6),
  hour: z.number().int().min(0).max(23).default(9),
  minute: z.number().int().min(0).max(59).default(0),
  timezone: IanaTimezoneSchema.optional(),
  autoDefer: z.boolean().optional(),
  leadDays: RecurrenceLeadDaysSchema,
});
export type MonthlyNthWeekdayRecurrence = z.infer<typeof MonthlyNthWeekdayRecurrenceSchema>;

export const RecurrenceSchema = z.discriminatedUnion('type', [
  CronRecurrenceSchema,
  IntervalRecurrenceSchema,
  MonthlyNthWeekdayRecurrenceSchema,
]);
export type Recurrence = z.infer<typeof RecurrenceSchema>;

function pickRecurrenceOptions(value: {
  timezone?: string;
  autoDefer?: boolean;
  leadDays?: number;
}): { timezone?: string; autoDefer?: boolean; leadDays?: number } {
  return {
    ...(value.timezone !== undefined ? { timezone: value.timezone } : {}),
    ...(value.autoDefer !== undefined ? { autoDefer: value.autoDefer } : {}),
    ...(value.leadDays !== undefined ? { leadDays: value.leadDays } : {}),
  };
}

function resolveRecurrenceTime(
  value: { time?: string; hour?: number; minute?: number },
  ctx: z.RefinementCtx,
): { hour: number; minute: number } | null {
  if (value.time !== undefined && (value.hour !== undefined || value.minute !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Do not pass "time" together with "hour" or "minute"',
      path: ['time'],
    });
    return null;
  }
  if (value.time !== undefined) {
    const parsed = parseClockTimeString(value.time);
    if (!parsed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Expected 24-hour clock time HH:MM',
        path: ['time'],
      });
      return null;
    }
    return parsed;
  }
  return { hour: value.hour ?? 9, minute: value.minute ?? 0 };
}

/**
 * Fresh Zod instance per call so MCP JSON Schema does not alias recurrence sub-schemas via `$ref`.
 * Accepts canonical `cron`, `interval_after_completion`, `monthly_nth_weekday`, or plain-language presets.
 */
export function recurrenceInputSchema() {
  const freshCronExpression = () =>
    z.string().trim().min(9).max(120).refine(isValidFiveFieldCron, {
      message: 'Cron expression must contain exactly 5 valid cron fields',
    });
  const freshTimezone = () =>
    z.string().min(1).max(100).refine(isValidIanaTimezone, {
      message: 'Invalid IANA timezone',
    });
  const freshLeadDays = () => z.number().int().min(0).max(365);
  const freshClockTime = () =>
    z
      .string()
      .trim()
      .refine((v) => parseClockTimeString(v) !== null, {
        message: 'Expected 24-hour clock time HH:MM',
      });
  const freshHour = () => z.number().int().min(0).max(23);
  const freshMinute = () => z.number().int().min(0).max(59);
  const freshWeekdayInput = () =>
    z.union([
      z.number().int().min(0).max(6),
      z
        .string()
        .trim()
        .min(1)
        .max(16)
        .refine((v) => parseWeekdayInput(v) !== null, {
          message: 'Expected weekday name (sunday..saturday or sun..sat)',
        }),
    ]);
  const freshOrdinalInput = () =>
    z.union([
      z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(-1)]),
      z
        .string()
        .trim()
        .min(1)
        .max(16)
        .refine((v) => parseMonthlyOrdinalInput(v) !== null, {
          message: 'Expected ordinal (first, second, third, fourth, last, or 1st..4th)',
        }),
    ]);

  const cronBranch = z
    .object({
      type: z.literal('cron'),
      expression: freshCronExpression(),
      timezone: freshTimezone().optional(),
      autoDefer: z.boolean().optional(),
      leadDays: freshLeadDays().optional(),
    })
    .strict();

  const intervalBranch = z
    .object({
      type: z.literal('interval_after_completion'),
      every: z.number().int().min(1).max(3650),
      unit: z.enum(['days', 'weeks', 'months']),
      timezone: freshTimezone().optional(),
      autoDefer: z.boolean().optional(),
      leadDays: freshLeadDays().optional(),
    })
    .strict();

  const monthlyNthBranch = z
    .object({
      type: z.literal('monthly_nth_weekday'),
      nth: freshOrdinalInput(),
      weekday: freshWeekdayInput(),
      time: freshClockTime().optional(),
      hour: freshHour().optional(),
      minute: freshMinute().optional(),
      timezone: freshTimezone().optional(),
      autoDefer: z.boolean().optional(),
      leadDays: freshLeadDays().optional(),
    })
    .strict()
    .transform((value, ctx): Recurrence => {
      const nth = parseMonthlyOrdinalInput(value.nth);
      const weekday = parseWeekdayInput(value.weekday);
      const clock = resolveRecurrenceTime(value, ctx);
      if (nth === null || weekday === null || clock === null) {
        return z.NEVER;
      }
      return {
        type: 'monthly_nth_weekday',
        nth,
        weekday,
        hour: clock.hour,
        minute: clock.minute,
        ...pickRecurrenceOptions(value),
      };
    });

  const presetObjectBranch = z
    .object({
      preset: z.string().trim().min(1).max(80),
      dayOfMonth: z.number().int().min(1).max(31).optional(),
      weekday: freshWeekdayInput().optional(),
      weekdays: z.array(freshWeekdayInput()).min(1).max(7).optional(),
      every: z.number().int().min(1).max(3650).optional(),
      n: z.number().int().min(1).max(3650).optional(),
      time: freshClockTime().optional(),
      hour: freshHour().optional(),
      minute: freshMinute().optional(),
      timezone: freshTimezone().optional(),
      autoDefer: z.boolean().optional(),
      leadDays: freshLeadDays().optional(),
    })
    .strict()
    .transform((value, ctx): Recurrence => {
      const preset = value.preset.trim().toLowerCase();
      const opts = pickRecurrenceOptions(value);

      const hasDay = value.dayOfMonth !== undefined;
      const hasWeekday = value.weekday !== undefined;
      const hasWeekdays = value.weekdays !== undefined;
      const hasInterval = value.every !== undefined || value.n !== undefined;
      const hasTime =
        value.time !== undefined || value.hour !== undefined || value.minute !== undefined;

      const nthPreset = parseNthWeekdayPresetName(preset);
      if (nthPreset) {
        if (hasDay || hasWeekday || hasWeekdays || hasInterval) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Preset "${value.preset}" does not accept dayOfMonth, weekday, weekdays, every, or n`,
          });
          return z.NEVER;
        }
        const clock = resolveRecurrenceTime(value, ctx);
        if (clock === null) {
          return z.NEVER;
        }
        return {
          type: 'monthly_nth_weekday',
          nth: nthPreset.nth,
          weekday: nthPreset.weekday,
          hour: clock.hour,
          minute: clock.minute,
          ...opts,
        };
      }

      if (preset === 'daily') {
        if (hasDay || hasWeekday || hasWeekdays || hasInterval) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Preset "daily" does not accept dayOfMonth, weekday, weekdays, every, or n',
          });
          return z.NEVER;
        }
        const clock = resolveRecurrenceTime(value, ctx);
        if (clock === null) {
          return z.NEVER;
        }
        return { type: 'cron', expression: `${clock.minute} ${clock.hour} * * *`, ...opts };
      }

      if (preset === 'monthly_on_day') {
        if (value.dayOfMonth === undefined || hasWeekday || hasWeekdays || hasInterval) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Preset "monthly_on_day" requires dayOfMonth (1..31) only',
          });
          return z.NEVER;
        }
        const clock = resolveRecurrenceTime(value, ctx);
        if (clock === null) {
          return z.NEVER;
        }
        return {
          type: 'cron',
          expression: `${clock.minute} ${clock.hour} ${value.dayOfMonth} * *`,
          ...opts,
        };
      }

      if (preset === 'weekly_on_day') {
        if (hasDay || hasInterval || hasWeekday === hasWeekdays) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Preset "weekly_on_day" requires exactly one of weekday or weekdays',
          });
          return z.NEVER;
        }
        const clock = resolveRecurrenceTime(value, ctx);
        if (clock === null) {
          return z.NEVER;
        }
        const rawDays = hasWeekday ? [value.weekday!] : value.weekdays!;
        const parsedDays = rawDays.map((day) => parseWeekdayInput(day));
        if (parsedDays.some((day) => day === null)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Invalid weekday in "weekly_on_day" preset',
          });
          return z.NEVER;
        }
        const uniqueDays = Array.from(new Set(parsedDays as number[])).sort((a, b) => a - b);
        return {
          type: 'cron',
          expression: `${clock.minute} ${clock.hour} * * ${uniqueDays.join(',')}`,
          ...opts,
        };
      }

      const intervalMatch = /^every_n_(days|weeks|months)_after_completion$/.exec(preset);
      if (intervalMatch) {
        if (hasDay || hasWeekday || hasWeekdays || hasTime) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Preset "${value.preset}" does not accept dayOfMonth, weekday, weekdays, time, hour, or minute`,
          });
          return z.NEVER;
        }
        if (value.every === undefined && value.n === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Preset "${value.preset}" requires "every" or "n" (1..3650)`,
          });
          return z.NEVER;
        }
        if (value.every !== undefined && value.n !== undefined && value.every !== value.n) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: '"every" and "n" must match when both are provided',
          });
          return z.NEVER;
        }
        return {
          type: 'interval_after_completion',
          every: (value.every ?? value.n)!,
          unit: intervalMatch[1] as RecurrenceUnit,
          ...opts,
        };
      }

      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Unknown recurrence preset. Expected "<first|second|third|fourth|last>_<weekday>_monthly", "monthly_on_day", "weekly_on_day", "daily", "every_n_days_after_completion", "every_n_weeks_after_completion", or "every_n_months_after_completion".',
        path: ['preset'],
      });
      return z.NEVER;
    });

  const presetStringBranch = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .transform((value, ctx): Recurrence => {
      const parsed = parsePresetString(value);
      if (!parsed) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Unknown recurrence preset string. Examples: "last_saturday_monthly", "second_saturday_monthly", "daily", "every_saturday", "monthly_on_day_15", "every_2_weeks_after_completion".',
        });
        return z.NEVER;
      }
      return parsed;
    });

  return z
    .union([cronBranch, intervalBranch, monthlyNthBranch, presetObjectBranch, presetStringBranch])
    .describe(
      'Optional repeat rule. Accepts plain-language presets such as "last_saturday_monthly", "second_saturday_monthly", "daily", "every_saturday", "monthly_on_day_15", "every_2_weeks_after_completion", or objects { preset: "last_saturday_monthly" | "monthly_on_day" | "weekly_on_day" | "daily" | "every_n_days_after_completion" | "every_n_weeks_after_completion" | "every_n_months_after_completion", time?, dayOfMonth?, weekday?, weekdays?, every?, n?, timezone?, autoDefer?, leadDays? }, or canonical { type: "monthly_nth_weekday" | "cron" | "interval_after_completion", ... }. Prefer monthly_nth_weekday / presets over 5-field cron for Nth/last weekday of month (standard cron ORs day-of-month and day-of-week). Completing a recurring card resets it and schedules the next deferred resurface.',
    );
}

export const PriorityScoreSchema = z.number().min(0).max(100).nullable();
export type PriorityScore = z.infer<typeof PriorityScoreSchema>;

export const PriorityReasonSchema = z.string().trim().min(1).max(500).nullable();
export type PriorityReason = z.infer<typeof PriorityReasonSchema>;

/** Missing on old documents. Reads as `auto`. */
export const PriorityEscalationSchema = z.enum(['auto', 'locked']);
export type PriorityEscalation = z.infer<typeof PriorityEscalationSchema>;

export const PriorityCurveSchema = z.enum(['firm', 'soft']);
export type PriorityCurve = z.infer<typeof PriorityCurveSchema>;

export const PriorityBreakdownSchema = z.object({
  base: PriorityScoreSchema,
  effective: PriorityScoreSchema,
  dueDateBonus: z.number().min(0),
  rawDueDateBonus: z.number().min(0),
  overdueBonus: z.number().min(0),
  daysUntilDue: z.number().int().nullable(),
  curve: PriorityCurveSchema.nullable(),
  capped: z.boolean(),
  escalation: PriorityEscalationSchema,
});
export type PriorityBreakdown = z.infer<typeof PriorityBreakdownSchema>;

export const NextActionReasonSchema = z.enum([
  'waiting_on_person',
  'deferred',
  'not_yet_actionable',
  'follow_up',
]);
export type NextActionReason = z.infer<typeof NextActionReasonSchema>;

/** Fresh instance per call so MCP JSON Schema does not alias reason fields via `$ref`. */
export function nextActionReasonInputSchema() {
  return z
    .enum(['waiting_on_person', 'deferred', 'not_yet_actionable', 'follow_up'])
    .describe(
      'Why the card is scheduled to resurface at nextActionAt: "waiting_on_person" (check back on someone/vendor; keeps status unchanged and emits card.check_back_due), "deferred" (snoozes card off To-Do until wake time; emits card.unsnoozed), "not_yet_actionable" (keeps card visible on board; focus picks skip until that time), or "follow_up" (blocked cards only; auto-moves blocked -> todo and emits card.follow_up_due when elapsed). If omitted when setting nextActionAt/nextActionInDays, defaults to "waiting_on_person" when waitingOn is set, else "follow_up" on blocked cards, else "deferred".',
    );
}

export const WaitingOnSchema = z
  .object({
    person: z.string().trim().min(1).max(120),
    reason: z.string().trim().min(1).max(200).nullable().default(null),
    since: IsoDateTimeSchema.nullable().default(null),
  })
  .strict();
export type WaitingOn = z.infer<typeof WaitingOnSchema>;

export const StoredWaitingOnSchema = z.union([
  WaitingOnSchema,
  z
    .string()
    .trim()
    .max(200)
    .transform((value) => parseLegacyWaitingOnString(value)),
  z.null(),
]);

export const WaitingOnObjectInputSchema = z
  .object({
    person: z.string().trim().min(1).max(120),
    reason: z
      .union([z.string().trim().max(200), z.null()])
      .transform((value) => (value === null || value.length === 0 ? null : value))
      .optional(),
    since: IsoDateTimeSchema.nullable().optional(),
  })
  .strict();
export type WaitingOnObjectInput = z.infer<typeof WaitingOnObjectInputSchema>;

/** Fresh instance per call so MCP JSON Schema does not alias waitingOn fields via `$ref`. */
export function waitingOnInputSchema() {
  return z
    .union([
      z
        .string()
        .trim()
        .max(200)
        .transform((value) => {
          const parsed = parseLegacyWaitingOnString(value);
          return parsed ? { person: parsed.person, reason: parsed.reason } : null;
        }),
      z
        .object({
          person: z.string().trim().min(1).max(120),
          reason: z
            .union([z.string().trim().max(200), z.null()])
            .transform((value) => (value === null || value.length === 0 ? null : value))
            .optional(),
          since: isoDateTimeSchema().nullable().optional(),
        })
        .strict()
        .transform(({ person, reason, since }) => ({
          person,
          reason: reason ?? null,
          ...(since !== undefined ? { since } : {}),
        })),
      z.null(),
    ])
    .describe(
      'Who or what the card is waiting on. Accepts { person, reason?, since? }, a plain string (converted to { person, reason? }; empty string clears), or null to clear. When omitted, `since` defaults to the current time for a new wait and is preserved when updating the same person. Setting waitingOn without nextActionAt/nextActionInDays succeeds with a non-blocking warning.',
    );
}

export const WaitingOnInputSchema = waitingOnInputSchema();
export type WaitingOnInput = z.infer<typeof WaitingOnInputSchema>;

export const CardAttentionStateSchema = z.enum([
  'actionable',
  'waiting',
  'deferred',
  'not_yet_actionable',
  'resurfaced',
  'done',
  'archived',
]);
export type CardAttentionState = z.infer<typeof CardAttentionStateSchema>;

export const CardAttentionSchema = z.object({
  state: CardAttentionStateSchema,
  resurfaces: IsoDateTimeSchema.nullable(),
  overdue: z.boolean(),
  dueSoon: z.boolean(),
});
export type CardAttention = z.infer<typeof CardAttentionSchema>;

export const CardWriteWarningSchema = z.object({
  code: z.literal('WAITING_ON_MISSING_NEXT_ACTION'),
  field: z.literal('nextActionAt'),
  message: z.string(),
});
export type CardWriteWarning = z.infer<typeof CardWriteWarningSchema>;

export const CardObjectSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20000).default(''),
  status: CardStatusSchema,
  tags: z.array(TagSchema).default([]),
  assignedUserIds: z.array(EntityIdSchema).default([]),
  awareUserIds: z.array(EntityIdSchema).default([]),
  visibleToUserIds: z.array(EntityIdSchema).min(1),
  priorityScore: PriorityScoreSchema,
  priorityReason: PriorityReasonSchema,
  priorityEscalation: PriorityEscalationSchema.default('auto'),
  priorityEscalatedNotifiedAt: IsoDateTimeSchema.nullable().default(null),
  due: CardDueSchema.nullable(),
  dueFirm: z.boolean().default(false),
  dueHasTime: z.boolean().default(false),
  nextActionAt: IsoDateTimeSchema.nullable().optional(),
  nextActionReason: NextActionReasonSchema.nullable().optional(),
  actionableFrom: IsoDateTimeSchema.nullable().default(null),
  recurrence: RecurrenceSchema.nullable(),
  pinned: z.boolean().default(false),
  sortOrder: z.number().finite().nullable().default(null),
  deferUntil: IsoDateTimeSchema.nullable().default(null),
  followUpAt: IsoDateTimeSchema.nullable().default(null),
  waitingOn: StoredWaitingOnSchema.nullable().default(null),
  checkBackAt: IsoDateTimeSchema.nullable().default(null),
  checkBackNotifiedAt: IsoDateTimeSchema.nullable().default(null),
  lastCompletedAt: IsoDateTimeSchema.nullable().default(null),
  links: z.array(LinkAttachmentSchema).default([]),
  shipments: ShipmentsSchema,
  linkedNoteIds: z.array(EntityIdSchema).max(MAX_ENTITY_LINKS).default([]),
  checklists: z.array(ChecklistSchema).default([]),
  commentCount: z.number().int().min(0).default(0),
  archived: z.boolean().default(false),
  enteredStatusAt: IsoDateTimeSchema,
  lastTouchedAt: IsoDateTimeSchema,
  createdBy: EntityIdSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  searchTokens: z.array(z.string()).default([]),
  trelloUrl: HttpUrlSchema.nullable().default(null),
  trelloShortLink: z.string().trim().min(1).max(64).nullable().default(null),
  dueSoonNotifiedAt: IsoDateTimeSchema.nullable().default(null),
  overdueNotifiedAt: IsoDateTimeSchema.nullable().default(null),
});

export const CardSchema = CardObjectSchema.transform((card) => {
  if (card.nextActionAt === undefined) {
    const derived = deriveNextActionFromLegacy(card);
    return {
      ...card,
      nextActionAt: derived.nextActionAt,
      nextActionReason: derived.nextActionReason,
    };
  }
  return {
    ...card,
    nextActionAt: card.nextActionAt,
    nextActionReason: card.nextActionAt === null ? null : (card.nextActionReason ?? null),
  };
});
export type Card = z.infer<typeof CardSchema>;

export const PublicCardSchema = CardObjectSchema.omit({ searchTokens: true }).extend({
  nextActionAt: IsoDateTimeSchema.nullable(),
  nextActionReason: NextActionReasonSchema.nullable(),
  waitingOn: WaitingOnSchema.nullable(),
  /** Stored floor. The response `priorityScore` is the effective score. */
  priorityBaseScore: PriorityScoreSchema,
  /** Null when the time bonus is zero, the card is locked, done, archived, or unscored. */
  priorityEscalationReason: z.string().nullable(),
  priorityBreakdown: PriorityBreakdownSchema,
  cadence: z.string().nullable(),
  attention: CardAttentionSchema,
});
export type PublicCard = z.infer<typeof PublicCardSchema>;

export const CompactCardSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(300),
  status: CardStatusSchema,
  priorityScore: PriorityScoreSchema,
  priorityBaseScore: PriorityScoreSchema,
  priorityEscalation: PriorityEscalationSchema,
  priorityEscalationReason: z.string().nullable(),
  due: CardDueSchema.nullable(),
  dueHasTime: z.boolean(),
  dueFirm: z.boolean(),
  nextActionAt: IsoDateTimeSchema.nullable(),
  nextActionReason: NextActionReasonSchema.nullable(),
  pinned: z.boolean(),
  waitingOn: WaitingOnSchema.nullable(),
  attention: CardAttentionSchema,
  tags: z.array(TagSchema),
  assignedUserIds: z.array(EntityIdSchema),
  trelloShortLink: z.string().trim().min(1).max(64).nullable(),
  cadence: z.string().nullable().optional(),
  updatedAt: IsoDateTimeSchema,
});
export type CompactCard = z.infer<typeof CompactCardSchema>;

export const CompactSnapshotCardSchema = CompactCardSchema.extend({
  isOverdue: z.boolean(),
  isDueSoon: z.boolean(),
  checklistCounts: z.object({
    checked: z.number().int().min(0),
    total: z.number().int().min(0),
  }),
  linkCount: z.number().int().min(0),
});
export type CompactSnapshotCard = z.infer<typeof CompactSnapshotCardSchema>;

export const CreateChecklistInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  items: z
    .array(
      z
        .object({
          text: z.string().trim().min(1).max(500),
          checked: z.boolean().optional().default(false),
          declined: z.boolean().optional().default(false),
          due: IsoDateOnlySchema.nullable().optional().default(null),
        })
        .superRefine(rejectConflictingChecklistMarks),
    )
    .optional()
    .default([]),
});
export type CreateChecklistInput = z.infer<typeof CreateChecklistInputSchema>;

export const CreateCardChecklistInputSchema = CreateChecklistInputSchema.extend({
  ifUpdatedAt: IsoDateTimeSchema.optional(),
  note: NoteSchema.optional(),
});
export type CreateCardChecklistInput = z.infer<typeof CreateCardChecklistInputSchema>;

export const UpdateChecklistInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    items: z
      .array(
        z
          .object({
            id: EntityIdSchema.optional(),
            text: z.string().trim().min(1).max(500),
            checked: z.boolean().optional().default(false),
            declined: z.boolean().optional().default(false),
            due: IsoDateOnlySchema.nullable().optional(),
          })
          .superRefine(rejectConflictingChecklistMarks),
      )
      .optional(),
    ifUpdatedAt: IsoDateTimeSchema.optional(),
    note: NoteSchema.optional(),
  })
  .refine((v) => v.title !== undefined || v.items !== undefined, {
    message: 'At least one of "title" or "items" must be provided',
  });
export type UpdateChecklistInput = z.infer<typeof UpdateChecklistInputSchema>;

export const CreateChecklistItemInputSchema = z
  .object({
    text: z.string().trim().min(1).max(500),
    checked: z.boolean().optional().default(false),
    declined: z.boolean().optional().default(false),
    due: IsoDateOnlySchema.nullable().optional().default(null),
    position: z.number().int().min(0).optional(),
    afterItemId: EntityIdSchema.optional(),
    beforeItemId: EntityIdSchema.optional(),
    ifUpdatedAt: IsoDateTimeSchema.optional(),
    note: NoteSchema.optional(),
  })
  .superRefine((value, ctx) => {
    rejectConflictingChecklistMarks(value, ctx);
    const placementCount = [value.position, value.afterItemId, value.beforeItemId].filter(
      (entry) => entry !== undefined,
    ).length;
    if (placementCount > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide at most one of "position", "afterItemId", or "beforeItemId"',
      });
    }
  });
export type CreateChecklistItemInput = z.infer<typeof CreateChecklistItemInputSchema>;

export const ReorderChecklistItemsInputSchema = z
  .object({
    itemIds: z.array(EntityIdSchema).optional(),
    itemId: EntityIdSchema.optional(),
    position: z.number().int().min(0).optional(),
    afterItemId: EntityIdSchema.optional(),
    beforeItemId: EntityIdSchema.optional(),
    ifUpdatedAt: IsoDateTimeSchema.optional(),
    note: NoteSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const placementCount = [value.position, value.afterItemId, value.beforeItemId].filter(
      (entry) => entry !== undefined,
    ).length;
    if (value.itemIds !== undefined) {
      if (value.itemId !== undefined || placementCount > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Do not pass "itemIds" together with "itemId", "position", "afterItemId", or "beforeItemId"',
        });
      }
      return;
    }
    if (value.itemId === undefined || placementCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Provide either "itemIds" or "itemId" with exactly one of "position", "afterItemId", or "beforeItemId"',
      });
      return;
    }
    if (value.afterItemId === value.itemId || value.beforeItemId === value.itemId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot position a checklist item relative to itself',
      });
    }
  });
export type ReorderChecklistItemsInput = z.infer<typeof ReorderChecklistItemsInputSchema>;

export const UpdateChecklistItemInputSchema = z
  .object({
    text: z.string().trim().min(1).max(500).optional(),
    checked: z.boolean().optional(),
    declined: z.boolean().optional(),
    due: IsoDateOnlySchema.nullable().optional(),
    ifUpdatedAt: IsoDateTimeSchema.optional(),
    note: NoteSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.text === undefined &&
      value.checked === undefined &&
      value.declined === undefined &&
      value.due === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one of "text", "checked", "declined", or "due" must be provided',
      });
    }
    rejectConflictingChecklistMarks(value, ctx);
  });
export type UpdateChecklistItemInput = z.infer<typeof UpdateChecklistItemInputSchema>;

export const AddCardLinkInputSchema = CreateLinkAttachmentInputSchema.extend({
  ifUpdatedAt: IsoDateTimeSchema.optional(),
  note: NoteSchema.optional(),
});
export type AddCardLinkInput = z.infer<typeof AddCardLinkInputSchema>;

export const CardMutationMetaInputSchema = z.object({
  ifUpdatedAt: IsoDateTimeSchema.optional(),
  note: NoteSchema.optional(),
});
export type CardMutationMetaInput = z.infer<typeof CardMutationMetaInputSchema>;

export const SearchCardsQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(500).optional(),
    query: z.string().trim().min(1).max(500).optional(),
    archived: z.enum(['true', 'false', 'all']).optional().default('false'),
    cursor: z.string().trim().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.q === undefined && val.query === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either "q" or "query" search parameter is required',
        path: ['q'],
      });
    }
    if (val.q !== undefined && val.query !== undefined && val.q !== val.query) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"q" and "query" cannot have different values',
        path: ['query'],
      });
    }
  })
  .transform((val) => ({
    q: (val.q ?? val.query)!,
    archived: val.archived,
    ...(val.cursor !== undefined ? { cursor: val.cursor } : {}),
  }));
export type SearchCardsQuery = z.infer<typeof SearchCardsQuerySchema>;

/**
 * Fresh instance per call so MCP JSON Schema does not `$ref` `actionableFrom` to `due`.
 * `YYYY-MM-DD` is resolved to 09:00 in the household timezone on write.
 */
export function actionableFromInputSchema() {
  return cardDueSchema().describe(
    'YYYY-MM-DD (09:00 in the household timezone) or an ISO-8601 datetime with offset. Null means the card is actionable now.',
  );
}

export const CreateCardInputSchema = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20000).optional().default(''),
  status: CardStatusSchema.optional().default('todo'),
  tags: NormalizedTagsSchema.optional().default([]),
  assignedUserIds: z.array(EntityIdSchema).optional(),
  awareUserIds: z.array(EntityIdSchema).optional().default([]),
  priorityScore: PriorityScoreSchema.optional().default(null),
  priorityBaseScore: PriorityScoreSchema.optional(),
  priorityEscalation: PriorityEscalationSchema.optional(),
  priorityReason: PriorityReasonSchema.optional().default(null),
  due: dueInputSchema().nullable().optional().default(null),
  dueInDays: dueInDaysInputSchema().optional(),
  dueFirm: z
    .boolean()
    .optional()
    .default(false)
    .describe('True if missing the due date has real consequences (ramps priority faster).'),
  dueHasTime: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'True only when due includes an explicit clock time that should be enforced. Date-only YYYY-MM-DD dues always force dueHasTime=false.',
    ),
  nextActionAt: nextActionAtInputSchema().nullable().optional(),
  nextActionInDays: nextActionInDaysInputSchema().optional(),
  nextActionReason: nextActionReasonInputSchema().nullable().optional(),
  actionableFrom: actionableFromInputSchema()
    .describe('Deprecated alias for nextActionAt with nextActionReason="not_yet_actionable".')
    .nullable()
    .optional(),
  recurrence: recurrenceInputSchema().nullable().optional().default(null),
  pinned: z.boolean().optional().default(false),
  sortOrder: z.number().finite().nullable().optional(),
  deferUntil: isoDateTimeSchema()
    .describe('Deprecated alias for nextActionAt with nextActionReason="deferred".')
    .nullable()
    .optional(),
  followUpAt: isoDateTimeSchema()
    .describe(
      'Deprecated alias for nextActionAt with nextActionReason="follow_up" (blocked cards only).',
    )
    .nullable()
    .optional(),
  waitingOn: waitingOnInputSchema().optional().default(null),
  checkBackAt: cardDueSchema()
    .describe('Deprecated alias for nextActionAt with nextActionReason="waiting_on_person".')
    .nullable()
    .optional(),
  links: z.array(CreateLinkAttachmentInputSchema).optional().default([]),
  linkedNoteIds: z.array(EntityIdSchema).max(MAX_ENTITY_LINKS).optional().default([]),
  checklists: z.array(CreateChecklistInputSchema).optional().default([]),
  trelloUrl: HttpUrlSchema.nullable().optional().default(null),
  trelloShortLink: z.string().trim().min(1).max(64).nullable().optional().default(null),
  note: NoteSchema.optional(),
});
export type CreateCardInput = z.infer<typeof CreateCardInputSchema>;

export const UpdateCardInputSchema = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(20000).optional(),
    status: CardStatusSchema.optional(),
    tags: NormalizedTagsSchema.optional(),
    assignedUserIds: z.array(EntityIdSchema).optional(),
    awareUserIds: z.array(EntityIdSchema).optional(),
    priorityScore: PriorityScoreSchema.optional(),
    priorityBaseScore: PriorityScoreSchema.optional(),
    priorityEscalation: PriorityEscalationSchema.optional(),
    priorityReason: PriorityReasonSchema.optional(),
    due: dueInputSchema().nullable().optional(),
    dueInDays: dueInDaysInputSchema().optional(),
    dueFirm: z
      .boolean()
      .optional()
      .describe('True if missing the due date has real consequences (ramps priority faster).'),
    dueHasTime: z
      .boolean()
      .optional()
      .describe(
        'True only when due includes an explicit clock time that should be enforced. Date-only YYYY-MM-DD dues always force dueHasTime=false.',
      ),
    nextActionAt: nextActionAtInputSchema().nullable().optional(),
    nextActionInDays: nextActionInDaysInputSchema().optional(),
    nextActionReason: nextActionReasonInputSchema().nullable().optional(),
    actionableFrom: actionableFromInputSchema()
      .describe('Deprecated alias for nextActionAt with nextActionReason="not_yet_actionable".')
      .nullable()
      .optional(),
    recurrence: recurrenceInputSchema().nullable().optional(),
    pinned: z.boolean().optional(),
    sortOrder: z.number().finite().nullable().optional(),
    deferUntil: isoDateTimeSchema()
      .describe('Deprecated alias for nextActionAt with nextActionReason="deferred".')
      .nullable()
      .optional(),
    followUpAt: isoDateTimeSchema()
      .describe(
        'Deprecated alias for nextActionAt with nextActionReason="follow_up" (blocked cards only).',
      )
      .nullable()
      .optional(),
    waitingOn: waitingOnInputSchema().optional(),
    checkBackAt: cardDueSchema()
      .describe('Deprecated alias for nextActionAt with nextActionReason="waiting_on_person".')
      .nullable()
      .optional(),
    archived: z.boolean().optional(),
    links: z.array(UpdateLinkAttachmentInputSchema).optional(),
    linkedNoteIds: z.array(EntityIdSchema).max(MAX_ENTITY_LINKS).optional(),
    trelloUrl: HttpUrlSchema.nullable().optional(),
    trelloShortLink: z.string().trim().min(1).max(64).nullable().optional(),
    ifUpdatedAt: IsoDateTimeSchema.optional(),
    note: NoteSchema.optional(),
  })
  .strict();
export type UpdateCardInput = z.infer<typeof UpdateCardInputSchema>;

export const ChangeCardStatusInputSchema = z.object({
  status: CardStatusSchema,
  ifUpdatedAt: IsoDateTimeSchema.optional(),
  note: NoteSchema.optional(),
});
export type ChangeCardStatusInput = z.infer<typeof ChangeCardStatusInputSchema>;

export const ArchiveCardInputSchema = z.object({
  archived: z.boolean().optional().default(true),
  ifUpdatedAt: IsoDateTimeSchema.optional(),
  note: NoteSchema.optional(),
});
export type ArchiveCardInput = z.infer<typeof ArchiveCardInputSchema>;

export const CompleteCardInputSchema = z.object({
  ifUpdatedAt: IsoDateTimeSchema.optional(),
  note: NoteSchema.optional(),
});
export type CompleteCardInput = z.infer<typeof CompleteCardInputSchema>;

export const RescoreCardInputSchema = z.object({
  ifUpdatedAt: IsoDateTimeSchema.optional(),
  note: NoteSchema.optional(),
});
export type RescoreCardInput = z.infer<typeof RescoreCardInputSchema>;

export const BulkPriorityUpdateItemSchema = z.object({
  cardId: EntityIdSchema,
  priorityScore: PriorityScoreSchema,
  priorityBaseScore: PriorityScoreSchema.optional(),
  priorityEscalation: PriorityEscalationSchema.optional(),
  priorityReason: PriorityReasonSchema.optional(),
});
export type BulkPriorityUpdateItem = z.infer<typeof BulkPriorityUpdateItemSchema>;

export const BulkPriorityUpdateSchema = z.object({
  updates: z.array(BulkPriorityUpdateItemSchema).min(1).max(200),
  note: NoteSchema.optional(),
});
export type BulkPriorityUpdate = z.infer<typeof BulkPriorityUpdateSchema>;

export const BulkCardUpdateItemSchema = z.object({
  cardId: EntityIdSchema,
  status: CardStatusSchema.optional(),
  tags: NormalizedTagsSchema.optional(),
  addTags: NormalizedTagsSchema.optional(),
  removeTags: NormalizedTagsSchema.optional(),
  due: dueInputSchema().nullable().optional(),
  dueInDays: dueInDaysInputSchema().optional(),
  dueFirm: z
    .boolean()
    .optional()
    .describe('True if missing the due date has real consequences (ramps priority faster).'),
  dueHasTime: z
    .boolean()
    .optional()
    .describe('True only when due includes an explicit clock time that should be enforced.'),
  archived: z.boolean().optional(),
  assignedUserIds: z.array(EntityIdSchema).optional(),
  addAssignedUserIds: z.array(EntityIdSchema).optional(),
  removeAssignedUserIds: z.array(EntityIdSchema).optional(),
  awareUserIds: z.array(EntityIdSchema).optional(),
  addAwareUserIds: z.array(EntityIdSchema).optional(),
  removeAwareUserIds: z.array(EntityIdSchema).optional(),
  nextActionAt: nextActionAtInputSchema().nullable().optional(),
  nextActionInDays: nextActionInDaysInputSchema().optional(),
  nextActionReason: nextActionReasonInputSchema().nullable().optional(),
  waitingOn: waitingOnInputSchema().optional(),
  deferUntil: isoDateTimeSchema()
    .describe('Deprecated alias for nextActionAt with nextActionReason="deferred".')
    .nullable()
    .optional(),
  followUpAt: isoDateTimeSchema()
    .describe(
      'Deprecated alias for nextActionAt with nextActionReason="follow_up" (blocked cards only).',
    )
    .nullable()
    .optional(),
  pinned: z.boolean().optional(),
  sortOrder: z.number().finite().nullable().optional(),
  rescoreRequested: z.boolean().optional(),
  enteredStatusAt: isoDateTimeSchema()
    .describe('Optional ISO-8601 timestamp override when undoing a status move.')
    .optional(),
});
export type BulkCardUpdateItem = z.infer<typeof BulkCardUpdateItemSchema>;

export const McpBulkCardUpdateItemSchema = z
  .object({
    cardId: EntityIdSchema,
    status: CardStatusSchema.optional(),
    tags: NormalizedTagsSchema.optional(),
    addTags: NormalizedTagsSchema.optional(),
    removeTags: NormalizedTagsSchema.optional(),
    due: dueInputSchema().nullable().optional(),
    dueInDays: dueInDaysInputSchema().optional(),
    dueFirm: z
      .boolean()
      .optional()
      .describe('True if missing the due date has real consequences (ramps priority faster).'),
    dueHasTime: z
      .boolean()
      .optional()
      .describe('True only when due includes an explicit clock time that should be enforced.'),
    archived: z.boolean().optional(),
    assignedUserIds: z.array(EntityIdSchema).optional(),
    addAssignedUserIds: z.array(EntityIdSchema).optional(),
    removeAssignedUserIds: z.array(EntityIdSchema).optional(),
    awareUserIds: z.array(EntityIdSchema).optional(),
    addAwareUserIds: z.array(EntityIdSchema).optional(),
    removeAwareUserIds: z.array(EntityIdSchema).optional(),
    nextActionAt: nextActionAtInputSchema().nullable().optional(),
    nextActionInDays: nextActionInDaysInputSchema().optional(),
    nextActionReason: nextActionReasonInputSchema().nullable().optional(),
    waitingOn: waitingOnInputSchema().optional(),
    pinned: z.boolean().optional(),
    sortOrder: z.number().finite().nullable().optional(),
    rescoreRequested: z.boolean().optional(),
    enteredStatusAt: isoDateTimeSchema()
      .describe('Optional ISO-8601 timestamp override when undoing a status move.')
      .optional(),
  })
  .strict();
export type McpBulkCardUpdateItem = z.infer<typeof McpBulkCardUpdateItemSchema>;

export const BulkCardUpdateSchema = z.object({
  updates: z.array(BulkCardUpdateItemSchema).min(1).max(200),
  note: NoteSchema.optional(),
});
export type BulkCardUpdate = z.infer<typeof BulkCardUpdateSchema>;

export const BulkCompleteCardsSchema = z.object({
  cardIds: z.array(EntityIdSchema).min(1).max(200),
  note: NoteSchema.optional(),
});
export type BulkCompleteCards = z.infer<typeof BulkCompleteCardsSchema>;

export const SmartQueryTypeSchema = z.enum([
  'overdue_or_due_within_days',
  'stale_in_todo_days',
  'upcoming_recurring',
]);
export type SmartQueryType = z.infer<typeof SmartQueryTypeSchema>;

export const RenameTagInputSchema = z
  .object({
    fromTag: TagSchema,
    toTag: TagSchema.nullable(),
    note: NoteSchema.optional(),
  })
  .transform((value) => ({
    fromTag: normalizeTag(value.fromTag),
    toTag: value.toTag === null ? null : normalizeTag(value.toTag),
    note: value.note,
  }));
export type RenameTagInput = z.infer<typeof RenameTagInputSchema>;

export const SmartQueryInputSchema = z.object({
  query: SmartQueryTypeSchema,
  days: z.coerce.number().int().min(0).max(3650).optional(),
});
export type SmartQueryInput = z.infer<typeof SmartQueryInputSchema>;
