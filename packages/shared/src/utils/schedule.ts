import { DateTime } from 'luxon';
import type {
  CardAttention,
  CardStatus,
  CardWriteWarning,
  NextActionReason,
  WaitingOn,
  WaitingOnObjectInput,
} from '../schemas/card.js';
import {
  isDueSoon,
  isOverdue,
  parseIsoInstantMs,
  resolveNextActionAtIso,
  resolveRelativeHouseholdMorningIso,
} from './dates.js';

export const FOLLOW_UP_BLOCKED_ONLY_MESSAGE = 'A follow-up can only be set on a blocked card.';

export const WAITING_ON_MISSING_NEXT_ACTION_MESSAGE =
  'waitingOn is set without a resurface date. Consider setting nextActionAt or nextActionInDays with nextActionReason="waiting_on_person" so the card comes back for review.';

/**
 * Parses a legacy string `waitingOn` value (e.g. `"Vendor — Quote"` or `"Vendor"`)
 * into a structured `{ person, reason, since: null }` object.
 */
export function parseLegacyWaitingOnString(raw: string): WaitingOn | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const separatorIndex = trimmed.indexOf(' — ');
  if (separatorIndex !== -1) {
    const person = trimmed.slice(0, separatorIndex).trim().slice(0, 120);
    const reason = trimmed
      .slice(separatorIndex + 3)
      .trim()
      .slice(0, 200);
    if (person.length === 0) {
      return reason.length > 0 ? { person: reason.slice(0, 120), reason: null, since: null } : null;
    }
    return {
      person,
      reason: reason.length > 0 ? reason : null,
      since: null,
    };
  }
  return {
    person: trimmed.slice(0, 120),
    reason: null,
    since: null,
  };
}

/**
 * Formats a structured `WaitingOn` (or legacy string) into a compact display label.
 */
export function formatWaitingOnSummary(
  waitingOn: WaitingOn | string | null | undefined,
): string | null {
  if (!waitingOn) {
    return null;
  }
  if (typeof waitingOn === 'string') {
    const trimmed = waitingOn.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const person = waitingOn.person.trim();
  if (person.length === 0) {
    return null;
  }
  const reason = waitingOn.reason?.trim() ?? '';
  return reason.length > 0 ? `${person} — ${reason}` : person;
}

export interface LegacyResurfaceFields {
  deferUntil: string | null;
  followUpAt: string | null;
  checkBackAt: string | null;
  actionableFrom: string | null;
}

export interface DeriveNextActionInput {
  status: CardStatus;
  archived: boolean;
  deferUntil: string | null;
  followUpAt: string | null;
  checkBackAt: string | null;
  checkBackNotifiedAt?: string | null;
  actionableFrom: string | null;
}

export interface DerivedNextAction {
  nextActionAt: string | null;
  nextActionReason: NextActionReason | null;
}

const REASON_TIE_ORDER: Record<NextActionReason, number> = {
  deferred: 0,
  follow_up: 1,
  waiting_on_person: 2,
  not_yet_actionable: 3,
};

/**
 * Deterministically derives canonical `(nextActionAt, nextActionReason)` from a legacy
 * Firestore document that does not yet store `nextActionAt`.
 * Un-notified candidates win over an already-notified `checkBackAt`, then tie-break
 * by `deferred` > `follow_up` > `waiting_on_person` > `not_yet_actionable`.
 */
export function deriveNextActionFromLegacy(card: DeriveNextActionInput): DerivedNextAction {
  if (card.archived || card.status === 'done') {
    return { nextActionAt: null, nextActionReason: null };
  }

  const candidates: Array<{
    reason: NextActionReason;
    at: string;
    notified: boolean;
  }> = [];

  if (card.deferUntil !== null) {
    candidates.push({ reason: 'deferred', at: card.deferUntil, notified: false });
  }
  if (card.followUpAt !== null && card.status === 'blocked') {
    candidates.push({ reason: 'follow_up', at: card.followUpAt, notified: false });
  }
  if (card.checkBackAt !== null) {
    candidates.push({
      reason: 'waiting_on_person',
      at: card.checkBackAt,
      notified: card.checkBackNotifiedAt != null,
    });
  }
  if (card.actionableFrom !== null) {
    candidates.push({ reason: 'not_yet_actionable', at: card.actionableFrom, notified: false });
  }

  if (candidates.length === 0) {
    return { nextActionAt: null, nextActionReason: null };
  }

  candidates.sort((left, right) => {
    if (left.notified !== right.notified) {
      return left.notified ? 1 : -1;
    }
    return REASON_TIE_ORDER[left.reason] - REASON_TIE_ORDER[right.reason];
  });

  const winner = candidates[0]!;
  return { nextActionAt: winner.at, nextActionReason: winner.reason };
}

/**
 * Produces the dual-synced legacy Firestore fields so existing composite indexes
 * and `scanDueCards` queries keep working with zero contradictions.
 * At most one legacy field is non-null.
 */
export function syncLegacyResurfaceFields(
  nextActionAt: string | null,
  nextActionReason: NextActionReason | null,
): LegacyResurfaceFields {
  if (nextActionAt === null || nextActionReason === null) {
    return {
      deferUntil: null,
      followUpAt: null,
      checkBackAt: null,
      actionableFrom: null,
    };
  }
  switch (nextActionReason) {
    case 'deferred':
      return {
        deferUntil: nextActionAt,
        followUpAt: null,
        checkBackAt: null,
        actionableFrom: null,
      };
    case 'follow_up':
      return {
        deferUntil: null,
        followUpAt: nextActionAt,
        checkBackAt: null,
        actionableFrom: null,
      };
    case 'waiting_on_person':
      return {
        deferUntil: null,
        followUpAt: null,
        checkBackAt: nextActionAt,
        actionableFrom: null,
      };
    case 'not_yet_actionable':
      return {
        deferUntil: null,
        followUpAt: null,
        checkBackAt: null,
        actionableFrom: nextActionAt,
      };
    default: {
      const exhaustive: never = nextActionReason;
      return exhaustive;
    }
  }
}

function parseInstantMsOrThrow(iso: string, fieldName: string): number {
  const fastMs = parseIsoInstantMs(iso);
  if (fastMs !== null) {
    return fastMs;
  }
  const parsed = DateTime.fromISO(iso, { setZone: true });
  if (!parsed.isValid) {
    throw new Error(`Invalid ${fieldName} ISO date/time: ${iso}`);
  }
  return parsed.toMillis();
}

export interface ComputeCardAttentionInput {
  status: CardStatus;
  archived: boolean;
  due: string | null;
  dueHasTime?: boolean;
  nextActionAt: string | null;
  nextActionReason: NextActionReason | null;
  waitingOn: WaitingOn | null;
}

/**
 * Derives a single attention summary on card reads so humans and agents do not
 * have to reconcile multiple date fields and flags themselves.
 */
export function computeCardAttention(
  card: ComputeCardAttentionInput,
  clock: { now: Date; timeZone: string },
): CardAttention {
  if (card.archived) {
    return { state: 'archived', resurfaces: null, overdue: false, dueSoon: false };
  }
  if (card.status === 'done') {
    return { state: 'done', resurfaces: null, overdue: false, dueSoon: false };
  }

  const overdue = isOverdue(card, clock.now, clock.timeZone);
  const dueSoon = !overdue && isDueSoon(card, clock.now, clock.timeZone, 2);
  const nowMs = clock.now.getTime();

  if (card.nextActionAt !== null && card.nextActionReason !== null) {
    const nextMs = parseInstantMsOrThrow(card.nextActionAt, 'nextActionAt');
    if (nextMs > nowMs) {
      switch (card.nextActionReason) {
        case 'deferred':
          return { state: 'deferred', resurfaces: card.nextActionAt, overdue, dueSoon };
        case 'not_yet_actionable':
          return { state: 'not_yet_actionable', resurfaces: card.nextActionAt, overdue, dueSoon };
        case 'waiting_on_person':
        case 'follow_up':
          return { state: 'waiting', resurfaces: card.nextActionAt, overdue, dueSoon };
        default: {
          const exhaustive: never = card.nextActionReason;
          return exhaustive;
        }
      }
    }

    if (card.nextActionReason === 'waiting_on_person' || card.nextActionReason === 'follow_up') {
      return { state: 'resurfaced', resurfaces: card.nextActionAt, overdue, dueSoon };
    }
  }

  if (card.waitingOn !== null || card.status === 'blocked') {
    return { state: 'waiting', resurfaces: null, overdue, dueSoon };
  }

  return { state: 'actionable', resurfaces: null, overdue, dueSoon };
}

export class ScheduleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleValidationError';
  }
}

export type WaitingOnNormalizedInput =
  WaitingOnObjectInput | { person: string; reason: string | null; since?: string | null } | null;

export interface ResolveWaitingOnWriteInput {
  input: WaitingOnNormalizedInput | undefined;
  existing: WaitingOn | null;
  status: CardStatus;
  archived: boolean;
  nowIso: string;
}

/**
 * Resolves `waitingOn` writes, auto-populating `since` when a wait starts and
 * preserving existing `since` when updating the same person without specifying one.
 */
export function resolveCardWaitingOnWrite(params: ResolveWaitingOnWriteInput): WaitingOn | null {
  const { input, existing, status, archived, nowIso } = params;
  if (input === undefined) {
    if (archived || status === 'done') {
      return null;
    }
    return existing;
  }
  if (input === null) {
    return null;
  }

  const person = input.person.trim();
  if (person.length === 0) {
    return null;
  }
  const rawReason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const reason = rawReason.length > 0 ? rawReason : null;
  const samePerson =
    existing !== null && existing.person.trim().toLowerCase() === person.toLowerCase();
  const since =
    input.since !== undefined
      ? (input.since ?? null)
      : samePerson
        ? (existing.since ?? nowIso)
        : nowIso;

  return { person, reason, since };
}

export interface ResolveResurfaceWriteInput {
  status: CardStatus;
  previousStatus?: CardStatus;
  archived: boolean;
  waitingOn: WaitingOn | null;
  waitingOnExplicitlyCleared?: boolean;
  existing: {
    nextActionAt: string | null;
    nextActionReason: NextActionReason | null;
    checkBackNotifiedAt: string | null;
  } | null;
  nextActionAt?: string | null;
  nextActionInDays?: number;
  nextActionReason?: NextActionReason | null;
  deferUntil?: string | null;
  followUpAt?: string | null;
  checkBackAt?: string | null;
  actionableFrom?: string | null;
  now: Date;
  timeZone: string;
}

export interface ResolvedResurfaceWrite extends LegacyResurfaceFields {
  nextActionAt: string | null;
  nextActionReason: NextActionReason | null;
  checkBackChanged: boolean;
  clearedExplicitly: boolean;
}

function assertBlockedForFollowUp(status: CardStatus, archived: boolean): void {
  if (status !== 'blocked' || archived) {
    throw new ScheduleValidationError(FOLLOW_UP_BLOCKED_ONLY_MESSAGE);
  }
}

function inferNextActionReason(params: {
  waitingOn: WaitingOn | null;
  status: CardStatus;
  existingReason: NextActionReason | null;
  statusChanged: boolean;
}): NextActionReason {
  if (params.waitingOn !== null) {
    return 'waiting_on_person';
  }
  if (params.status === 'blocked') {
    return 'follow_up';
  }
  if (params.existingReason === 'not_yet_actionable' && !params.statusChanged) {
    return 'not_yet_actionable';
  }
  return 'deferred';
}

function toResult(params: {
  nextActionAt: string | null;
  nextActionReason: NextActionReason | null;
  existing: ResolveResurfaceWriteInput['existing'];
  clearedExplicitly: boolean;
}): ResolvedResurfaceWrite {
  const legacy = syncLegacyResurfaceFields(params.nextActionAt, params.nextActionReason);
  const existingCheckBack =
    params.existing?.nextActionReason === 'waiting_on_person' ? params.existing.nextActionAt : null;
  return {
    nextActionAt: params.nextActionAt,
    nextActionReason: params.nextActionReason,
    ...legacy,
    checkBackChanged: legacy.checkBackAt !== existingCheckBack,
    clearedExplicitly: params.clearedExplicitly,
  };
}

/**
 * Single source of truth for resolving canonical `(nextActionAt, nextActionReason)`
 * alongside synced legacy Firestore fields (`deferUntil`, `followUpAt`, `checkBackAt`,
 * `actionableFrom`) across create, update, status, archive, and bulk write paths.
 */
export function resolveCardResurfaceWrite(
  input: ResolveResurfaceWriteInput,
): ResolvedResurfaceWrite {
  const statusChanged = input.previousStatus !== undefined && input.previousStatus !== input.status;
  const existingAt = input.existing?.nextActionAt ?? null;
  const existingReason = input.existing?.nextActionReason ?? null;
  const existingCheckBackNotified = input.existing?.checkBackNotifiedAt != null;

  if (input.nextActionAt !== undefined && input.nextActionInDays !== undefined) {
    throw new ScheduleValidationError(
      'Cannot specify both "nextActionAt" and "nextActionInDays" in the same request.',
    );
  }

  const hasCanonicalDate = input.nextActionAt !== undefined || input.nextActionInDays !== undefined;
  const hasAnyCanonical = hasCanonicalDate || input.nextActionReason !== undefined;

  const legacyEntries: Array<{
    key: keyof LegacyResurfaceFields;
    reason: NextActionReason;
    value: string | null;
  }> = [];
  if (input.deferUntil !== undefined) {
    legacyEntries.push({ key: 'deferUntil', reason: 'deferred', value: input.deferUntil });
  }
  if (input.followUpAt !== undefined) {
    legacyEntries.push({ key: 'followUpAt', reason: 'follow_up', value: input.followUpAt });
  }
  if (input.checkBackAt !== undefined) {
    legacyEntries.push({
      key: 'checkBackAt',
      reason: 'waiting_on_person',
      value: input.checkBackAt,
    });
  }
  if (input.actionableFrom !== undefined) {
    legacyEntries.push({
      key: 'actionableFrom',
      reason: 'not_yet_actionable',
      value: input.actionableFrom,
    });
  }

  const nonNullLegacy = legacyEntries.filter((entry) => entry.value !== null);
  const nullLegacy = legacyEntries.filter((entry) => entry.value === null);

  if (hasAnyCanonical && nonNullLegacy.length > 0) {
    throw new ScheduleValidationError(
      `Cannot combine canonical nextActionAt/nextActionReason with legacy field "${nonNullLegacy[0]!.key}".`,
    );
  }
  if (nonNullLegacy.length > 1) {
    const names = nonNullLegacy.map((entry) => entry.key).join(', ');
    throw new ScheduleValidationError(
      `Cannot set multiple resurface date fields at once (${names}). Use nextActionAt with nextActionReason.`,
    );
  }

  // Canonical date input (explicit date, relative days, or null clear)
  if (hasCanonicalDate) {
    const resolvedAt =
      input.nextActionInDays !== undefined
        ? resolveRelativeHouseholdMorningIso(input.nextActionInDays, input.now, input.timeZone)
        : input.nextActionAt === null
          ? null
          : resolveNextActionAtIso(input.nextActionAt ?? null, input.timeZone);

    if (resolvedAt === null) {
      if (input.nextActionReason !== undefined && input.nextActionReason !== null) {
        throw new ScheduleValidationError('Cannot set nextActionReason when nextActionAt is null.');
      }
      return toResult({
        nextActionAt: null,
        nextActionReason: null,
        existing: input.existing,
        clearedExplicitly: true,
      });
    }

    if (input.nextActionReason === null) {
      throw new ScheduleValidationError(
        'Cannot set nextActionReason to null while nextActionAt is non-null.',
      );
    }

    const reason =
      input.nextActionReason ??
      inferNextActionReason({
        waitingOn: input.waitingOn,
        status: input.status,
        existingReason,
        statusChanged,
      });

    if (reason === 'follow_up') {
      assertBlockedForFollowUp(input.status, input.archived);
    }
    if (input.archived || input.status === 'done') {
      return toResult({
        nextActionAt: null,
        nextActionReason: null,
        existing: input.existing,
        clearedExplicitly: false,
      });
    }
    return toResult({
      nextActionAt: resolvedAt,
      nextActionReason: reason,
      existing: input.existing,
      clearedExplicitly: false,
    });
  }

  // Canonical reason update without a new date
  if (input.nextActionReason !== undefined) {
    if (input.nextActionReason === null) {
      if (existingAt !== null) {
        return toResult({
          nextActionAt: null,
          nextActionReason: null,
          existing: input.existing,
          clearedExplicitly: true,
        });
      }
      return toResult({
        nextActionAt: null,
        nextActionReason: null,
        existing: input.existing,
        clearedExplicitly: false,
      });
    }
    if (existingAt === null) {
      throw new ScheduleValidationError(
        'Cannot set nextActionReason without nextActionAt or nextActionInDays.',
      );
    }
    if (input.nextActionReason === 'follow_up') {
      assertBlockedForFollowUp(input.status, input.archived);
    }
    if (input.archived || input.status === 'done') {
      return toResult({
        nextActionAt: null,
        nextActionReason: null,
        existing: input.existing,
        clearedExplicitly: false,
      });
    }
    return toResult({
      nextActionAt: existingAt,
      nextActionReason: input.nextActionReason,
      existing: input.existing,
      clearedExplicitly: false,
    });
  }

  // Legacy single non-null field write
  if (nonNullLegacy.length === 1) {
    const legacy = nonNullLegacy[0]!;
    if (legacy.reason === 'follow_up') {
      assertBlockedForFollowUp(input.status, input.archived);
    }
    const resolvedAt = resolveNextActionAtIso(legacy.value, input.timeZone);
    if (input.archived || input.status === 'done') {
      return toResult({
        nextActionAt: null,
        nextActionReason: null,
        existing: input.existing,
        clearedExplicitly: false,
      });
    }
    return toResult({
      nextActionAt: resolvedAt,
      nextActionReason: legacy.reason,
      existing: input.existing,
      clearedExplicitly: false,
    });
  }

  // Legacy null-clear writes: clear canonical only when matching current reason
  if (nullLegacy.length > 0) {
    if (existingReason !== null && nullLegacy.some((entry) => entry.reason === existingReason)) {
      return toResult({
        nextActionAt: null,
        nextActionReason: null,
        existing: input.existing,
        clearedExplicitly: true,
      });
    }
  }

  // Omitted date: apply auto-clearing rules for closed/superseded/stale states
  if (input.archived || input.status === 'done') {
    return toResult({
      nextActionAt: null,
      nextActionReason: null,
      existing: input.existing,
      clearedExplicitly: false,
    });
  }

  if (existingAt === null || existingReason === null) {
    return toResult({
      nextActionAt: null,
      nextActionReason: null,
      existing: input.existing,
      clearedExplicitly: false,
    });
  }

  const elapsed = parseInstantMsOrThrow(existingAt, 'nextActionAt') <= input.now.getTime();

  switch (existingReason) {
    case 'follow_up':
      if (input.status !== 'blocked') {
        return toResult({
          nextActionAt: null,
          nextActionReason: null,
          existing: input.existing,
          clearedExplicitly: false,
        });
      }
      break;
    case 'waiting_on_person':
      if (
        input.waitingOnExplicitlyCleared ||
        (statusChanged &&
          (input.status === 'doing' ||
            input.previousStatus === 'blocked' ||
            elapsed ||
            existingCheckBackNotified))
      ) {
        return toResult({
          nextActionAt: null,
          nextActionReason: null,
          existing: input.existing,
          clearedExplicitly: false,
        });
      }
      break;
    case 'deferred':
      if (statusChanged && (input.status === 'doing' || elapsed)) {
        return toResult({
          nextActionAt: null,
          nextActionReason: null,
          existing: input.existing,
          clearedExplicitly: false,
        });
      }
      break;
    case 'not_yet_actionable':
      if (statusChanged && elapsed) {
        return toResult({
          nextActionAt: null,
          nextActionReason: null,
          existing: input.existing,
          clearedExplicitly: false,
        });
      }
      break;
    default: {
      const exhaustive: never = existingReason;
      return exhaustive;
    }
  }

  return toResult({
    nextActionAt: existingAt,
    nextActionReason: existingReason,
    existing: input.existing,
    clearedExplicitly: false,
  });
}

/**
 * Emits a non-blocking warning when `waitingOn` is set on an open card with no
 * `nextActionAt` resurface date.
 */
export function collectWaitingOnWarnings(params: {
  waitingOn: WaitingOn | null;
  nextActionAt: string | null;
  status: CardStatus;
  archived: boolean;
  shouldWarn: boolean;
}): CardWriteWarning[] {
  if (
    !params.shouldWarn ||
    params.waitingOn === null ||
    params.nextActionAt !== null ||
    params.status === 'done' ||
    params.archived
  ) {
    return [];
  }
  return [
    {
      code: 'WAITING_ON_MISSING_NEXT_ACTION',
      field: 'nextActionAt',
      message: WAITING_ON_MISSING_NEXT_ACTION_MESSAGE,
    },
  ];
}
