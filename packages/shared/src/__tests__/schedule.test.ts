import { describe, expect, it } from 'vitest';
import {
  FOLLOW_UP_BLOCKED_ONLY_MESSAGE,
  WAITING_ON_MISSING_NEXT_ACTION_MESSAGE,
  ScheduleValidationError,
  collectWaitingOnWarnings,
  computeCardAttention,
  deriveNextActionFromLegacy,
  formatWaitingOnSummary,
  parseLegacyWaitingOnString,
  resolveCardResurfaceWrite,
  resolveCardWaitingOnWrite,
  resolveNextActionAtIso,
  resolveRelativeCalendarDate,
  resolveRelativeHouseholdMorningIso,
  syncLegacyResurfaceFields,
} from '../index.js';

const NY = 'America/New_York';

describe('relative date and canonical nextActionAt helpers', () => {
  it('resolves relative calendar dates and 09:00 local morning instants across DST transitions', () => {
    // Spring-forward: 2026-03-07 15:00Z = 10:00 EST. +2 days = 2026-03-09 09:00 EDT (13:00Z)
    const springNow = new Date('2026-03-07T15:00:00.000Z');
    expect(resolveRelativeCalendarDate(2, springNow, NY)).toBe('2026-03-09');
    expect(resolveRelativeHouseholdMorningIso(2, springNow, NY)).toBe('2026-03-09T13:00:00.000Z');
    // Fall-back: 2026-10-31 15:00Z = 11:00 EDT. +2 days = 2026-11-02 09:00 EST (14:00Z)
    const fallNow = new Date('2026-10-31T15:00:00.000Z');
    expect(resolveRelativeCalendarDate(2, fallNow, NY)).toBe('2026-11-02');
    expect(resolveRelativeHouseholdMorningIso(2, fallNow, NY)).toBe('2026-11-02T14:00:00.000Z');
    expect(resolveNextActionAtIso('2026-12-15', NY)).toBe('2026-12-15T14:00:00.000Z');
    expect(resolveNextActionAtIso('2026-12-15T16:45:00-05:00', NY)).toBe(
      '2026-12-15T21:45:00.000Z',
    );
    expect(resolveNextActionAtIso(null, NY)).toBeNull();
  });
});

describe('waitingOn parsing, formatting, and write resolution', () => {
  it('parses legacy strings cleanly and formats structured objects', () => {
    expect(parseLegacyWaitingOnString('  Clinic callback  ')).toEqual({
      person: 'Clinic callback',
      reason: null,
      since: null,
    });
    expect(parseLegacyWaitingOnString('External vendor — Quote confirmation')).toEqual({
      person: 'External vendor',
      reason: 'Quote confirmation',
      since: null,
    });
    expect(parseLegacyWaitingOnString('   ')).toBeNull();
    expect(
      formatWaitingOnSummary({ person: 'External vendor', reason: 'Quote', since: null }),
    ).toBe('External vendor — Quote');
    expect(formatWaitingOnSummary({ person: 'Clinic', reason: null, since: null })).toBe('Clinic');
  });

  it('populates since for a new wait, preserves it for same person, and clears on done/archive', () => {
    const nowIso = '2026-06-02T12:00:00.000Z';
    const created = resolveCardWaitingOnWrite({
      input: { person: 'Clinic', reason: 'Lab results' },
      existing: null,
      status: 'blocked',
      archived: false,
      nowIso,
    });
    expect(created).toEqual({ person: 'Clinic', reason: 'Lab results', since: nowIso });

    const updatedSame = resolveCardWaitingOnWrite({
      input: { person: 'clinic', reason: 'Callback' },
      existing: created,
      status: 'blocked',
      archived: false,
      nowIso: '2026-06-04T12:00:00.000Z',
    });
    expect(updatedSame).toEqual({ person: 'clinic', reason: 'Callback', since: nowIso });

    const updatedOther = resolveCardWaitingOnWrite({
      input: { person: 'External vendor', reason: 'Quote' },
      existing: created,
      status: 'blocked',
      archived: false,
      nowIso: '2026-06-05T12:00:00.000Z',
    });
    expect(updatedOther).toEqual({
      person: 'External vendor',
      reason: 'Quote',
      since: '2026-06-05T12:00:00.000Z',
    });

    expect(
      resolveCardWaitingOnWrite({
        input: undefined,
        existing: created,
        status: 'done',
        archived: false,
        nowIso,
      }),
    ).toBeNull();
  });

  it('collects non-blocking warnings when waitingOn has no nextActionAt on an open card', () => {
    expect(
      collectWaitingOnWarnings({
        waitingOn: { person: 'Clinic', reason: 'Callback', since: '2026-06-01T12:00:00.000Z' },
        nextActionAt: null,
        status: 'blocked',
        archived: false,
        shouldWarn: true,
      }),
    ).toEqual([
      {
        code: 'WAITING_ON_MISSING_NEXT_ACTION',
        field: 'nextActionAt',
        message: WAITING_ON_MISSING_NEXT_ACTION_MESSAGE,
      },
    ]);
    expect(
      collectWaitingOnWarnings({
        waitingOn: { person: 'Clinic', reason: 'Callback', since: '2026-06-01T12:00:00.000Z' },
        nextActionAt: '2026-06-03T13:00:00.000Z',
        status: 'blocked',
        archived: false,
        shouldWarn: true,
      }),
    ).toEqual([]);
    expect(
      collectWaitingOnWarnings({
        waitingOn: { person: 'Clinic', reason: 'Callback', since: '2026-06-01T12:00:00.000Z' },
        nextActionAt: null,
        status: 'blocked',
        archived: false,
        shouldWarn: false,
      }),
    ).toEqual([]);
  });
});

describe('dual-sync and legacy derivation', () => {
  it('syncs exactly one legacy field and clears the other three', () => {
    const at = '2026-06-10T13:00:00.000Z';
    expect(syncLegacyResurfaceFields(at, 'deferred')).toEqual({
      deferUntil: at,
      followUpAt: null,
      checkBackAt: null,
      actionableFrom: null,
    });
    expect(syncLegacyResurfaceFields(at, 'follow_up')).toEqual({
      deferUntil: null,
      followUpAt: at,
      checkBackAt: null,
      actionableFrom: null,
    });
    expect(syncLegacyResurfaceFields(at, 'waiting_on_person')).toEqual({
      deferUntil: null,
      followUpAt: null,
      checkBackAt: at,
      actionableFrom: null,
    });
    expect(syncLegacyResurfaceFields(at, 'not_yet_actionable')).toEqual({
      deferUntil: null,
      followUpAt: null,
      checkBackAt: null,
      actionableFrom: at,
    });
    expect(syncLegacyResurfaceFields(null, null)).toEqual({
      deferUntil: null,
      followUpAt: null,
      checkBackAt: null,
      actionableFrom: null,
    });
  });

  it('prefers un-notified candidates over already-notified checkBackAt then tie-breaks deterministically', () => {
    expect(
      deriveNextActionFromLegacy({
        status: 'blocked',
        archived: false,
        deferUntil: null,
        followUpAt: '2026-06-12T13:00:00.000Z',
        checkBackAt: '2026-06-01T13:00:00.000Z',
        checkBackNotifiedAt: '2026-06-01T13:15:00.000Z',
        actionableFrom: null,
      }),
    ).toEqual({
      nextActionAt: '2026-06-12T13:00:00.000Z',
      nextActionReason: 'follow_up',
    });
    expect(
      deriveNextActionFromLegacy({
        status: 'todo',
        archived: false,
        deferUntil: '2026-06-15T13:00:00.000Z',
        followUpAt: null,
        checkBackAt: '2026-06-10T13:00:00.000Z',
        actionableFrom: '2026-06-08T13:00:00.000Z',
      }),
    ).toEqual({
      nextActionAt: '2026-06-15T13:00:00.000Z',
      nextActionReason: 'deferred',
    });
  });
});

describe('computeCardAttention covers all 7 states', () => {
  const clock = { now: new Date('2026-06-10T12:00:00.000Z'), timeZone: NY };
  const base = {
    status: 'todo' as const,
    archived: false,
    due: null,
    dueHasTime: false,
    nextActionAt: null,
    nextActionReason: null,
    waitingOn: null,
  };

  it('returns archived, done, deferred, not_yet_actionable, waiting, resurfaced, and actionable', () => {
    expect(computeCardAttention({ ...base, archived: true }, clock).state).toBe('archived');
    expect(computeCardAttention({ ...base, status: 'done' }, clock).state).toBe('done');
    expect(
      computeCardAttention(
        { ...base, nextActionAt: '2026-06-15T13:00:00.000Z', nextActionReason: 'deferred' },
        clock,
      ),
    ).toEqual({
      state: 'deferred',
      resurfaces: '2026-06-15T13:00:00.000Z',
      overdue: false,
      dueSoon: false,
    });
    expect(
      computeCardAttention(
        {
          ...base,
          nextActionAt: '2026-06-15T13:00:00.000Z',
          nextActionReason: 'not_yet_actionable',
        },
        clock,
      ).state,
    ).toBe('not_yet_actionable');
    expect(
      computeCardAttention(
        {
          ...base,
          nextActionAt: '2026-06-15T13:00:00.000Z',
          nextActionReason: 'waiting_on_person',
        },
        clock,
      ).state,
    ).toBe('waiting');
    expect(
      computeCardAttention(
        {
          ...base,
          nextActionAt: '2026-06-09T13:00:00.000Z',
          nextActionReason: 'waiting_on_person',
          due: '2026-06-08',
        },
        clock,
      ),
    ).toEqual({
      state: 'resurfaced',
      resurfaces: '2026-06-09T13:00:00.000Z',
      overdue: true,
      dueSoon: false,
    });
    expect(computeCardAttention({ ...base, due: '2026-06-11' }, clock)).toEqual({
      state: 'actionable',
      resurfaces: null,
      overdue: false,
      dueSoon: true,
    });
  });
});

describe('resolveCardResurfaceWrite rules', () => {
  const now = new Date('2026-06-10T12:00:00.000Z');
  const existingEmpty = {
    nextActionAt: null,
    nextActionReason: null,
    checkBackNotifiedAt: null,
  };

  it('defaults nextActionReason based on waitingOn, blocked status, or fallback deferred', () => {
    expect(
      resolveCardResurfaceWrite({
        nextActionInDays: 3,
        existing: existingEmpty,
        status: 'todo',
        archived: false,
        waitingOn: { person: 'Clinic', reason: null, since: null },
        now,
        timeZone: NY,
      }).nextActionReason,
    ).toBe('waiting_on_person');

    expect(
      resolveCardResurfaceWrite({
        nextActionInDays: 3,
        existing: existingEmpty,
        status: 'blocked',
        archived: false,
        waitingOn: null,
        now,
        timeZone: NY,
      }).nextActionReason,
    ).toBe('follow_up');

    expect(
      resolveCardResurfaceWrite({
        nextActionInDays: 3,
        existing: existingEmpty,
        status: 'todo',
        archived: false,
        waitingOn: null,
        now,
        timeZone: NY,
      }).nextActionReason,
    ).toBe('deferred');
  });

  it('rejects follow_up on non-blocked cards and conflicting inputs', () => {
    expect(() =>
      resolveCardResurfaceWrite({
        nextActionInDays: 2,
        nextActionReason: 'follow_up',
        existing: existingEmpty,
        status: 'todo',
        archived: false,
        waitingOn: null,
        now,
        timeZone: NY,
      }),
    ).toThrow(new ScheduleValidationError(FOLLOW_UP_BLOCKED_ONLY_MESSAGE));

    expect(() =>
      resolveCardResurfaceWrite({
        nextActionAt: '2026-06-12T13:00:00.000Z',
        nextActionInDays: 2,
        existing: existingEmpty,
        status: 'todo',
        archived: false,
        waitingOn: null,
        now,
        timeZone: NY,
      }),
    ).toThrow(ScheduleValidationError);

    expect(() =>
      resolveCardResurfaceWrite({
        deferUntil: '2026-06-12T13:00:00.000Z',
        followUpAt: '2026-06-13T13:00:00.000Z',
        existing: existingEmpty,
        status: 'blocked',
        archived: false,
        waitingOn: null,
        now,
        timeZone: NY,
      }),
    ).toThrow(ScheduleValidationError);
  });

  it('auto-clears follow_up when leaving blocked and clears all on done/archive', () => {
    const blockedFollowUp = {
      nextActionAt: '2026-06-12T13:00:00.000Z',
      nextActionReason: 'follow_up' as const,
      checkBackNotifiedAt: null,
    };
    const leftBlocked = resolveCardResurfaceWrite({
      existing: blockedFollowUp,
      status: 'todo',
      previousStatus: 'blocked',
      archived: false,
      waitingOn: null,
      now,
      timeZone: NY,
    });
    expect(leftBlocked.nextActionAt).toBeNull();
    expect(leftBlocked.followUpAt).toBeNull();

    const archived = resolveCardResurfaceWrite({
      existing: {
        nextActionAt: '2026-06-12T13:00:00.000Z',
        nextActionReason: 'waiting_on_person',
        checkBackNotifiedAt: null,
      },
      status: 'todo',
      archived: true,
      waitingOn: null,
      now,
      timeZone: NY,
    });
    expect(archived.nextActionAt).toBeNull();
    expect(archived.checkBackAt).toBeNull();
  });
});
