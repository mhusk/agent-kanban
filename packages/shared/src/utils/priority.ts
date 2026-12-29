import { DateTime } from 'luxon';
import type { CardStatus, PriorityBreakdown } from '../schemas/card.js';
import { isValidIanaTimezone, isValidIsoDateOnly } from '../schemas/common.js';
import { extractDueCalendarDate, formatCalendarDateInZone, parseIsoInstantMs } from './dates.js';

/**
 * Effective scores at or above this value are the escalation line.
 * A later phase notifies once when a floor below this value first reaches it.
 * This helper does not emit that event.
 */
export const PRIORITY_ESCALATION_THRESHOLD = 60;

/** Effective scores stop here. The stored floor is not lowered to fit. */
export const PRIORITY_SCORE_CAP = 100;

/**
 * Points added, for both firm and soft dues, for each calendar day past the due date.
 * This is on top of the bonus the due date itself already has.
 *
 * 5 is one step on the 0–100 scale per day. A soft floor of 30 is 65 on the due
 * date (bonus 35) and reaches the cap after 7 overdue days (65 + 5 × 7 = 100).
 * Firm floors of 30 or more are already at the cap by the day before the due
 * date, so this slope lifts lower firm floors and every soft floor. Firm dues
 * already climb faster before the due date, so both curves share one rate.
 */
export const OVERDUE_PRIORITY_BONUS_PER_DAY = 5;

export interface PriorityKnot {
  /** Whole calendar days until the due date. Tomorrow is 1. Today is 0. */
  readonly daysUntil: number;
  /** Points added to the stored floor before the cap. Never negative. */
  readonly bonus: number;
}

/**
 * Firm curve (`dueFirm: true`). Days before the first knot, and the first knot
 * itself, add nothing. From the last knot through the due date the bonus stays
 * at that knot. Overdue days are not in this table.
 */
export const FIRM_PRIORITY_KNOTS: readonly PriorityKnot[] = [
  { daysUntil: 56, bonus: 0 },
  { daysUntil: 28, bonus: 20 },
  { daysUntil: 14, bonus: 40 },
  { daysUntil: 2, bonus: 60 },
  { daysUntil: 1, bonus: 70 },
];

/**
 * Soft curve. The last knot is the due date. Overdue days are not in this table.
 */
export const SOFT_PRIORITY_KNOTS: readonly PriorityKnot[] = [
  { daysUntil: 28, bonus: 0 },
  { daysUntil: 7, bonus: 15 },
  { daysUntil: 1, bonus: 25 },
  { daysUntil: 0, bonus: 35 },
];

export type PriorityEscalationMode = 'auto' | 'locked';

export interface ComputeEffectivePriorityInput {
  /** Stored floor, 0–100, or null when the card is unscored. */
  priorityScore: number | null;
  due: string | null;
  dueFirm: boolean;
  dueHasTime: boolean;
  /** Omitted means `auto`, the same as a stored document that has no mode yet. */
  priorityEscalation?: PriorityEscalationMode;
  /** Omitted means the card is open. `done` does not ramp. */
  status?: CardStatus;
  /** Omitted means the card is not archived. Archived cards do not ramp. */
  archived?: boolean;
  now: Date | string;
  /** Household IANA timezone. The recurrence timezone is not used. */
  timeZone: string;
}

export interface EffectivePriority {
  /** Floor plus the time bonus, capped at {@link PRIORITY_SCORE_CAP}. */
  priorityScore: number | null;
  /** Echo of the stored floor. */
  priorityBaseScore: number | null;
  priorityEscalation: PriorityEscalationMode;
  /**
   * Null when no bonus was applied. Otherwise a short sentence whose
   * parenthetical is the applied bonus (`effective - floor`), not the raw
   * knot bonus. A raw bonus that would pass the cap appends ` · capped at 100`.
   */
  priorityEscalationReason: string | null;
  /** Structured explanation of how the effective priority score was composed. */
  priorityBreakdown: PriorityBreakdown;
}

const CAPPED_SUFFIX = ' · capped at 100';

type DueDistance =
  | { kind: 'upcoming'; days: number }
  | { kind: 'tomorrow' }
  | { kind: 'today' }
  | { kind: 'overdue'; days: number };

function assertKnotTable(name: string, knots: readonly PriorityKnot[]): void {
  if (knots.length < 2) {
    throw new Error(`${name} needs at least two knots`);
  }
  for (let index = 0; index < knots.length; index += 1) {
    const knot = knots[index];
    const previous = index > 0 ? knots[index - 1] : undefined;
    if (
      !knot ||
      !Number.isFinite(knot.daysUntil) ||
      !Number.isFinite(knot.bonus) ||
      knot.bonus < 0
    ) {
      throw new Error(`${name} has an invalid knot at index ${index}`);
    }
    if (previous && knot.daysUntil >= previous.daysUntil) {
      throw new Error(`${name} must list daysUntil from farther to nearer`);
    }
  }
}

assertKnotTable('FIRM_PRIORITY_KNOTS', FIRM_PRIORITY_KNOTS);
assertKnotTable('SOFT_PRIORITY_KNOTS', SOFT_PRIORITY_KNOTS);

if (!Number.isFinite(OVERDUE_PRIORITY_BONUS_PER_DAY) || OVERDUE_PRIORITY_BONUS_PER_DAY < 0) {
  throw new Error('OVERDUE_PRIORITY_BONUS_PER_DAY must be a non-negative finite number');
}

function resolveMode(mode: PriorityEscalationMode | undefined): PriorityEscalationMode {
  const resolved = mode ?? 'auto';
  switch (resolved) {
    case 'auto':
    case 'locked':
      return resolved;
    default: {
      const exhaustive: never = resolved;
      return exhaustive;
    }
  }
}

function floorResult(floor: number | null, mode: PriorityEscalationMode): EffectivePriority {
  return {
    priorityScore: floor,
    priorityBaseScore: floor,
    priorityEscalation: mode,
    priorityEscalationReason: null,
    priorityBreakdown: {
      base: floor,
      effective: floor,
      dueDateBonus: 0,
      rawDueDateBonus: 0,
      overdueBonus: 0,
      daysUntilDue: null,
      curve: null,
      capped: false,
      escalation: mode,
    },
  };
}

const MS_PER_DAY = 86_400_000;

function householdCalendarDate(now: Date | string, timeZone: string): string {
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) {
      throw new Error(`Invalid date/time input: ${String(now)}`);
    }
    return formatCalendarDateInZone(ms, timeZone);
  }
  const trimmed = now.trim();
  if (isValidIsoDateOnly(trimmed)) {
    return trimmed;
  }
  const fastMs = parseIsoInstantMs(trimmed);
  if (fastMs !== null) {
    return formatCalendarDateInZone(fastMs, timeZone);
  }
  const parsed = DateTime.fromISO(now, { zone: timeZone });
  if (!parsed.isValid) {
    throw new Error(`Invalid date/time input: ${String(now)}`);
  }
  const isoDate = parsed.toISODate();
  if (!isoDate) {
    throw new Error(`Unable to resolve today's date in timezone ${timeZone}`);
  }
  return isoDate;
}

function calendarDateToUtcDay(isoDate: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match || !isValidIsoDateOnly(isoDate)) {
    throw new Error(`Invalid calendar date: ${isoDate}`);
  }
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / MS_PER_DAY;
}

/**
 * Whole calendar-day gap from today to the due date in `timeZone`.
 * Tomorrow is 1, today is 0, yesterday is -1. A DST shift cannot move this
 * by a day, because both sides are local calendar dates.
 */
function calendarDaysUntil(
  due: string,
  dueHasTime: boolean,
  now: Date | string,
  timeZone: string,
): number {
  if (!isValidIanaTimezone(timeZone)) {
    throw new Error(`Invalid IANA timezone: ${timeZone}`);
  }
  const dueDate = extractDueCalendarDate(due, dueHasTime, timeZone);
  const today = householdCalendarDate(now, timeZone);
  return calendarDateToUtcDay(dueDate) - calendarDateToUtcDay(today);
}

function bonusForDaysUntil(daysUntil: number, knots: readonly PriorityKnot[]): number {
  const farther = knots[0];
  const nearest = knots[knots.length - 1];
  if (!farther || !nearest) {
    return 0;
  }
  if (daysUntil >= farther.daysUntil) {
    return farther.bonus;
  }
  if (daysUntil < 0) {
    return nearest.bonus + -daysUntil * OVERDUE_PRIORITY_BONUS_PER_DAY;
  }
  if (daysUntil <= nearest.daysUntil) {
    return nearest.bonus;
  }

  for (let index = 0; index < knots.length - 1; index += 1) {
    const high = knots[index];
    const low = knots[index + 1];
    if (!high || !low) {
      continue;
    }
    if (daysUntil <= high.daysUntil && daysUntil >= low.daysUntil) {
      const span = high.daysUntil - low.daysUntil;
      if (span === 0) {
        return low.bonus;
      }
      const progress = high.daysUntil - daysUntil;
      return high.bonus + (progress / span) * (low.bonus - high.bonus);
    }
  }

  return nearest.bonus;
}

function dueDistance(daysUntil: number): DueDistance {
  if (daysUntil > 1) {
    return { kind: 'upcoming', days: daysUntil };
  }
  if (daysUntil === 1) {
    return { kind: 'tomorrow' };
  }
  if (daysUntil === 0) {
    return { kind: 'today' };
  }
  return { kind: 'overdue', days: -daysUntil };
}

function formatDuePhrase(distance: DueDistance): string {
  switch (distance.kind) {
    case 'upcoming':
      return `due in ${distance.days} days`;
    case 'tomorrow':
      return 'due tomorrow';
    case 'today':
      return 'due today';
    case 'overdue':
      return distance.days === 1 ? 'overdue by 1 day' : `overdue by ${distance.days} days`;
    default: {
      const exhaustive: never = distance;
      return exhaustive;
    }
  }
}

function formatReason(
  dueFirm: boolean,
  daysUntil: number,
  appliedBonus: number,
  capped: boolean,
): string {
  const kind = dueFirm ? 'Firm' : 'Soft';
  const reason = `${kind} ${formatDuePhrase(dueDistance(daysUntil))} (+${appliedBonus})`;
  return capped ? `${reason}${CAPPED_SUFFIX}` : reason;
}

function hasDue(due: string | null): due is string {
  return due !== null && due.trim().length > 0;
}

/**
 * Effective priority for one card at `now`.
 *
 * The stored `priorityScore` is a floor. Before and on the due date the bonus
 * comes from {@link FIRM_PRIORITY_KNOTS} or {@link SOFT_PRIORITY_KNOTS},
 * interpolated linearly and rounded. After the due date the bonus keeps
 * rising by {@link OVERDUE_PRIORITY_BONUS_PER_DAY} until {@link PRIORITY_SCORE_CAP}.
 * Nothing here reads or writes a card.
 */
export function computeEffectivePriority(input: ComputeEffectivePriorityInput): EffectivePriority {
  if (input.priorityScore !== null && !Number.isFinite(input.priorityScore)) {
    throw new Error('priorityScore must be a finite number or null');
  }

  const mode = resolveMode(input.priorityEscalation);
  const floor = input.priorityScore;
  const open = input.status !== 'done' && input.archived !== true;
  if (floor === null || !hasDue(input.due) || !open || mode === 'locked') {
    return floorResult(floor, mode);
  }

  const daysUntil = calendarDaysUntil(input.due, input.dueHasTime, input.now, input.timeZone);
  const knots = input.dueFirm ? FIRM_PRIORITY_KNOTS : SOFT_PRIORITY_KNOTS;
  const rawBonus = Math.max(0, Math.round(bonusForDaysUntil(daysUntil, knots)));
  const sum = floor + rawBonus;
  const priorityScore = Math.min(PRIORITY_SCORE_CAP, Math.max(floor, sum));
  const appliedBonus = priorityScore - floor;
  const capped = sum > PRIORITY_SCORE_CAP;
  const overdueBonus = daysUntil < 0 ? Math.round(-daysUntil * OVERDUE_PRIORITY_BONUS_PER_DAY) : 0;

  return {
    priorityScore,
    priorityBaseScore: floor,
    priorityEscalation: mode,
    priorityEscalationReason:
      appliedBonus > 0 ? formatReason(input.dueFirm, daysUntil, appliedBonus, capped) : null,
    priorityBreakdown: {
      base: floor,
      effective: priorityScore,
      dueDateBonus: appliedBonus,
      rawDueDateBonus: rawBonus,
      overdueBonus,
      daysUntilDue: daysUntil,
      curve: input.dueFirm ? 'firm' : 'soft',
      capped,
      escalation: mode,
    },
  };
}

export interface CreatePriorityFloorInput {
  /** Parsed create body. The schema default is `null` when the client omits it. */
  priorityScore: number | null;
  /** Wins over `priorityScore` when the client sends it, including `null`. */
  priorityBaseScore?: number | null;
  priorityEscalation?: PriorityEscalationMode;
}

export interface StoredPriorityFloor {
  priorityScore: number | null;
  priorityEscalation: PriorityEscalationMode;
}

/**
 * Floor stored on create. There is no previous score to echo.
 * `priorityBaseScore` wins when both fields are present.
 */
export function resolveCreatePriorityFloor(input: CreatePriorityFloorInput): StoredPriorityFloor {
  return {
    priorityScore:
      input.priorityBaseScore !== undefined ? input.priorityBaseScore : input.priorityScore,
    priorityEscalation: resolveMode(input.priorityEscalation),
  };
}

export interface PriorityFloorWriteInput {
  storedFloor: number | null;
  /** Omitted on a document that has not stored a mode yet. Reads as `auto`. */
  storedMode?: PriorityEscalationMode;
  storedNotifiedAt: string | null;
  /** Omitted when the client did not send `priorityScore`. */
  sentPriorityScore?: number | null;
  /**
   * Omitted when the client did not send `priorityBaseScore`.
   * When present, including `null`, this is the floor and `sentPriorityScore` is ignored.
   */
  sentPriorityBaseScore?: number | null;
  sentPriorityEscalation?: PriorityEscalationMode;
  /** Card state the client read. Echo detection uses this, not the post-write due. */
  due: string | null;
  dueFirm: boolean;
  dueHasTime: boolean;
  status?: CardStatus;
  archived?: boolean;
  now: Date | string;
  timeZone: string;
  /** True when `due` or `dueHasTime` changes. A `dueFirm` flip alone does not. */
  dueChanged: boolean;
}

export interface PriorityFloorWrite extends StoredPriorityFloor {
  priorityEscalatedNotifiedAt: string | null;
}

/**
 * True when `sentPriorityScore` is the effective score from a read of the stored
 * card and is not the stored floor. Writing that number back must not raise the floor.
 */
function isEchoedEffectiveScore(input: PriorityFloorWriteInput): boolean {
  if (input.sentPriorityScore === undefined || input.sentPriorityScore === input.storedFloor) {
    return false;
  }
  const effective = computeEffectivePriority({
    priorityScore: input.storedFloor,
    due: input.due,
    dueFirm: input.dueFirm,
    dueHasTime: input.dueHasTime,
    priorityEscalation: input.storedMode,
    status: input.status,
    archived: input.archived,
    now: input.now,
    timeZone: input.timeZone,
  });
  return input.sentPriorityScore === effective.priorityScore;
}

/**
 * Floor stored on update.
 *
 * `priorityBaseScore` wins when it is sent, so a client holding a read model can
 * set the floor without touching the effective score. A `priorityScore` that
 * equals the current effective score and differs from the stored floor is an
 * echo: the floor stays, and the write still succeeds. Any other `priorityScore`
 * is a new floor. The same floor, the same mode, and an unchanged due leave
 * `priorityEscalatedNotifiedAt` in place. A different floor, a mode flip, or a
 * due change clears it.
 */
export function resolvePriorityFloorWrite(input: PriorityFloorWriteInput): PriorityFloorWrite {
  const storedMode = resolveMode(input.storedMode);
  const nextMode = input.sentPriorityEscalation ?? storedMode;

  let nextFloor = input.storedFloor;
  if (input.sentPriorityBaseScore !== undefined) {
    nextFloor = input.sentPriorityBaseScore;
  } else if (input.sentPriorityScore !== undefined && !isEchoedEffectiveScore(input)) {
    nextFloor = input.sentPriorityScore;
  }

  const floorChanged = nextFloor !== input.storedFloor;
  const modeChanged = nextMode !== storedMode;
  const clearFlag = floorChanged || modeChanged || input.dueChanged;

  return {
    priorityScore: nextFloor,
    priorityEscalation: nextMode,
    priorityEscalatedNotifiedAt: clearFlag ? null : input.storedNotifiedAt,
  };
}
