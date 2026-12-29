import type { Firestore } from 'firebase-admin/firestore';
import {
  IsoDateTimeSchema,
  ScheduleValidationError,
  isIsoDateOnly,
  resolveCardResurfaceWrite,
  resolveRelativeCalendarDate,
  type CardStatus,
  type ResolveResurfaceWriteInput,
  type ResolvedResurfaceWrite,
} from '@agent-kanban/shared';
import { AppError, parseWithSchema } from '../../lib/errors.js';

export interface HandlerDeps {
  db?: Firestore;
  now?: () => Date;
  householdTimezone?: string;
}

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const TRACKED_CARD_DIFF_FIELDS = [
  'title',
  'description',
  'status',
  'tags',
  'assignedUserIds',
  'awareUserIds',
  'visibleToUserIds',
  'priorityScore',
  'priorityReason',
  'priorityEscalation',
  'due',
  'dueFirm',
  'dueHasTime',
  'nextActionAt',
  'nextActionReason',
  'actionableFrom',
  'recurrence',
  'pinned',
  'sortOrder',
  'deferUntil',
  'followUpAt',
  'waitingOn',
  'checkBackAt',
  'archived',
  'links',
  'linkedNoteIds',
  'trelloUrl',
  'trelloShortLink',
] as const;

export function isLinkOnlyCardUpdate(input: {
  linkedNoteIds?: readonly string[];
  [key: string]: unknown;
}): boolean {
  if (input.linkedNoteIds === undefined) {
    return false;
  }
  return Object.entries(input).every(([key, value]) => {
    if (value === undefined) {
      return true;
    }
    return key === 'linkedNoteIds' || key === 'ifUpdatedAt' || key === 'note';
  });
}

export function dedupeStrings<T extends string>(values: readonly T[]): T[] {
  const seen = new Set<T>();
  const result: T[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/**
 * Guarantees strictly monotonic ISO timestamps across consecutive updates so
 * same-millisecond updates never collide on `ifUpdatedAt` preconditions.
 */
export function nextMonotonicIso(previousIso: string, now: Date): string {
  const prevMs = Date.parse(previousIso);
  const nowMs = now.getTime();
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return now.toISOString();
}

export const FOLLOW_UP_BLOCKED_ONLY_MESSAGE = 'A follow-up can only be set on a blocked card.';

/**
 * A follow-up datetime is stored only on a non-archived blocked card.
 * An omitted value clears the date when the result cannot keep one.
 * An explicit datetime on any other result is a 400.
 */
export function resolveFollowUpAt(input: {
  status: CardStatus;
  archived: boolean;
  followUpAt: string | null | undefined;
  existingFollowUpAt: string | null;
}): string | null {
  const storesFollowUp = input.status === 'blocked' && !input.archived;
  if (typeof input.followUpAt === 'string') {
    if (!storesFollowUp) {
      throw new AppError(400, 'VALIDATION_ERROR', FOLLOW_UP_BLOCKED_ONLY_MESSAGE);
    }
    return input.followUpAt;
  }
  if (input.followUpAt === null || !storesFollowUp) {
    return null;
  }
  return input.existingFollowUpAt;
}

export function resolveResurfaceWriteOrThrow(
  input: ResolveResurfaceWriteInput,
): ResolvedResurfaceWrite {
  try {
    return resolveCardResurfaceWrite(input);
  } catch (error) {
    if (error instanceof ScheduleValidationError) {
      throw new AppError(400, 'VALIDATION_ERROR', error.message);
    }
    throw error;
  }
}

export function normalizeDueWrite(
  due: string | null,
  dueHasTime: boolean,
): { due: string | null; dueHasTime: boolean } {
  if (due === null) {
    return { due: null, dueHasTime: false };
  }
  const trimmed = due.trim();
  if (isIsoDateOnly(trimmed)) {
    return { due: trimmed, dueHasTime: false };
  }
  return { due: trimmed, dueHasTime };
}

export function resolveDueWrite(input: {
  due?: string | null;
  dueInDays?: number;
  dueHasTime?: boolean;
  existingDue: string | null;
  existingDueHasTime: boolean;
  now: Date;
  timeZone: string;
}): { due: string | null; dueHasTime: boolean } {
  if (input.due !== undefined && input.dueInDays !== undefined) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Cannot specify both "due" and "dueInDays" in the same request.',
    );
  }
  if (input.dueInDays !== undefined) {
    return {
      due: resolveRelativeCalendarDate(input.dueInDays, input.now, input.timeZone),
      dueHasTime: false,
    };
  }
  const rawDue = input.due !== undefined ? input.due : input.existingDue;
  const rawDueHasTime =
    input.dueHasTime !== undefined ? input.dueHasTime : input.existingDueHasTime;
  return normalizeDueWrite(rawDue, rawDueHasTime);
}

export function buildCardUrl(cardId: string, publicOrigin?: string): string {
  const path = `/cards/${encodeURIComponent(cardId)}`;
  if (!publicOrigin) {
    return path;
  }
  return `${publicOrigin.replace(/\/+$/, '')}${path}`;
}

export function parseDateFilterMs(raw: string, boundary: 'start' | 'end'): number {
  const trimmed = raw.trim();
  if (DATE_ONLY_REGEX.test(trimmed)) {
    const suffix = boundary === 'end' ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
    const ms = Date.parse(`${trimmed}${suffix}`);
    if (!Number.isFinite(ms)) {
      throw new AppError(400, 'VALIDATION_ERROR', `Invalid date filter "${raw}"`);
    }
    const [yearStr, monthStr, dayStr] = trimmed.split('-');
    const parsedDate = new Date(ms);
    if (
      parsedDate.getUTCFullYear() !== Number(yearStr) ||
      parsedDate.getUTCMonth() + 1 !== Number(monthStr) ||
      parsedDate.getUTCDate() !== Number(dayStr)
    ) {
      throw new AppError(400, 'VALIDATION_ERROR', `Invalid calendar date "${raw}"`);
    }
    return ms;
  }

  const iso = parseWithSchema(IsoDateTimeSchema, trimmed, `Invalid ISO datetime filter "${raw}"`);
  return Date.parse(iso);
}

export interface IdempotentHandlerDeps extends HandlerDeps {
  idempotencyKey?: string;
}

export interface CreateCardHandlerOptions extends IdempotentHandlerDeps {
  publicOrigin?: string;
}

export interface ListCardsHandlerDeps extends HandlerDeps {
  maxDocsScanned?: number;
  defaultView?: 'compact' | 'full';
  defaultLimit?: number;
  maxPageBytes?: number;
}

export interface SearchCardsHandlerDeps extends HandlerDeps {
  maxDocsScanned?: number;
  defaultLimit?: number;
  maxPageBytes?: number;
}

export interface CompleteCardHandlerDeps extends IdempotentHandlerDeps {
  householdTimezone?: string;
}

export interface ActivityPageDeps extends HandlerDeps {
  defaultLimit?: number;
  maxPageBytes?: number;
}

export interface ListRecurringCardsDeps extends CompleteCardHandlerDeps {
  defaultLimit?: number;
  maxPageBytes?: number;
}
