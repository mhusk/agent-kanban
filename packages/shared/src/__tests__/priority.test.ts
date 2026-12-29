import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import {
  FIRM_PRIORITY_KNOTS,
  OVERDUE_PRIORITY_BONUS_PER_DAY,
  PRIORITY_ESCALATION_THRESHOLD,
  PRIORITY_SCORE_CAP,
  SOFT_PRIORITY_KNOTS,
  computeEffectivePriority,
  resolveCreatePriorityFloor,
  resolvePriorityFloorWrite,
  type ComputeEffectivePriorityInput,
  type EffectivePriority,
  type PriorityFloorWriteInput,
} from '../index.js';

const NY = 'America/New_York';
const TODAY = '2026-06-15';
/** Noon Eastern on a date that is not a DST boundary. */
const NOW = '2026-06-15T16:00:00.000Z';

function dueOnDayOffset(daysUntil: number): string {
  const iso = DateTime.fromISO(TODAY, { zone: NY }).plus({ days: daysUntil }).toISODate();
  if (!iso) {
    throw new Error(`failed to build a due date for offset ${daysUntil}`);
  }
  return iso;
}

function effective(
  daysUntil: number,
  overrides: Partial<ComputeEffectivePriorityInput> = {},
): EffectivePriority {
  return computeEffectivePriority({
    priorityScore: 30,
    due: dueOnDayOffset(daysUntil),
    dueFirm: true,
    dueHasTime: false,
    now: NOW,
    timeZone: NY,
    ...overrides,
  });
}

describe('priority escalation constants', () => {
  it('keeps the threshold, the cap, the overdue slope, and both knot tables', () => {
    expect(PRIORITY_ESCALATION_THRESHOLD).toBe(60);
    expect(PRIORITY_SCORE_CAP).toBe(100);
    expect(OVERDUE_PRIORITY_BONUS_PER_DAY).toBe(5);
    expect(FIRM_PRIORITY_KNOTS).toEqual([
      { daysUntil: 56, bonus: 0 },
      { daysUntil: 28, bonus: 20 },
      { daysUntil: 14, bonus: 40 },
      { daysUntil: 2, bonus: 60 },
      { daysUntil: 1, bonus: 70 },
    ]);
    expect(SOFT_PRIORITY_KNOTS).toEqual([
      { daysUntil: 28, bonus: 0 },
      { daysUntil: 7, bonus: 15 },
      { daysUntil: 1, bonus: 25 },
      { daysUntil: 0, bonus: 35 },
    ]);
  });
});

describe('computeEffectivePriority firm and soft ramps', () => {
  it('matches the firm worked example for floor 30', () => {
    const firm: Array<[number, number, string | null]> = [
      [86, 30, null],
      [56, 30, null],
      [42, 40, 'Firm due in 42 days (+10)'],
      [28, 50, 'Firm due in 28 days (+20)'],
      [23, 57, 'Firm due in 23 days (+27)'],
      [22, 59, 'Firm due in 22 days (+29)'],
      [21, 60, 'Firm due in 21 days (+30)'],
      [14, 70, 'Firm due in 14 days (+40)'],
      [7, 82, 'Firm due in 7 days (+52)'],
      [2, 90, 'Firm due in 2 days (+60)'],
      [1, 100, 'Firm due tomorrow (+70)'],
      [0, 100, 'Firm due today (+70)'],
    ];

    for (const [daysUntil, score, reason] of firm) {
      const result = effective(daysUntil, { dueFirm: true });
      expect(result.priorityScore, `firm daysUntil ${daysUntil}`).toBe(score);
      expect(result.priorityBaseScore).toBe(30);
      expect(result.priorityEscalation).toBe('auto');
      expect(result.priorityEscalationReason, `firm daysUntil ${daysUntil}`).toBe(reason);
    }
  });

  it('matches the soft worked example for floor 30, then keeps climbing overdue', () => {
    const soft: Array<[number, number, string | null]> = [
      [86, 30, null],
      [56, 30, null],
      [28, 30, null],
      [21, 35, 'Soft due in 21 days (+5)'],
      [14, 40, 'Soft due in 14 days (+10)'],
      [7, 45, 'Soft due in 7 days (+15)'],
      [1, 55, 'Soft due tomorrow (+25)'],
      [0, 65, 'Soft due today (+35)'],
      [-1, 70, 'Soft overdue by 1 day (+40)'],
      [-3, 80, 'Soft overdue by 3 days (+50)'],
      [-7, 100, 'Soft overdue by 7 days (+70)'],
      [-8, 100, 'Soft overdue by 8 days (+70) · capped at 100'],
      [-30, 100, 'Soft overdue by 30 days (+70) · capped at 100'],
    ];

    for (const [daysUntil, score, reason] of soft) {
      const result = effective(daysUntil, { dueFirm: false });
      expect(result.priorityScore, `soft daysUntil ${daysUntil}`).toBe(score);
      expect(result.priorityBaseScore).toBe(30);
      expect(result.priorityEscalationReason, `soft daysUntil ${daysUntil}`).toBe(reason);
    }
  });

  it('reports floor 30 at the sample day offsets', () => {
    const samples = [56, 21, 7, 1, 0, -1, -7, -30] as const;
    const firm = samples.map((daysUntil) => effective(daysUntil, { dueFirm: true }));
    const soft = samples.map((daysUntil) => effective(daysUntil, { dueFirm: false }));

    expect(firm.map((result) => result.priorityScore)).toEqual([
      30, 60, 82, 100, 100, 100, 100, 100,
    ]);
    expect(soft.map((result) => result.priorityScore)).toEqual([30, 35, 45, 55, 65, 70, 100, 100]);
    expect(firm.map((result) => result.priorityEscalationReason)).toEqual([
      null,
      'Firm due in 21 days (+30)',
      'Firm due in 7 days (+52)',
      'Firm due tomorrow (+70)',
      'Firm due today (+70)',
      'Firm overdue by 1 day (+70) · capped at 100',
      'Firm overdue by 7 days (+70) · capped at 100',
      'Firm overdue by 30 days (+70) · capped at 100',
    ]);
    expect(soft.map((result) => result.priorityEscalationReason)).toEqual([
      null,
      'Soft due in 21 days (+5)',
      'Soft due in 7 days (+15)',
      'Soft due tomorrow (+25)',
      'Soft due today (+35)',
      'Soft overdue by 1 day (+40)',
      'Soft overdue by 7 days (+70)',
      'Soft overdue by 30 days (+70) · capped at 100',
    ]);
  });

  it('caps a firm floor of 50 due tomorrow and reports the applied bonus', () => {
    const result = effective(1, { priorityScore: 50 });
    expect(result.priorityScore).toBe(100);
    expect(result.priorityBaseScore).toBe(50);
    expect(result.priorityEscalationReason).toBe('Firm due tomorrow (+50) · capped at 100');
  });

  it('omits the cap suffix when the bonus lands on 100 exactly', () => {
    expect(effective(1, { priorityScore: 30 }).priorityEscalationReason).toBe(
      'Firm due tomorrow (+70)',
    );
    expect(effective(-2, { priorityScore: 20 }).priorityEscalationReason).toBe(
      'Firm overdue by 2 days (+80)',
    );
    expect(effective(-2, { priorityScore: 20 }).priorityScore).toBe(100);
  });

  it('keeps a lower firm floor climbing after the due date', () => {
    const overdue: Array<[number, number, string]> = [
      [0, 80, 'Firm due today (+70)'],
      [-1, 85, 'Firm overdue by 1 day (+75)'],
      [-3, 95, 'Firm overdue by 3 days (+85)'],
      [-4, 100, 'Firm overdue by 4 days (+90)'],
      [-5, 100, 'Firm overdue by 5 days (+90) · capped at 100'],
      [-30, 100, 'Firm overdue by 30 days (+90) · capped at 100'],
    ];

    for (const [daysUntil, score, reason] of overdue) {
      const result = effective(daysUntil, { priorityScore: 10 });
      expect(result.priorityScore, `firm floor 10 at ${daysUntil}`).toBe(score);
      expect(result.priorityEscalationReason, `firm floor 10 at ${daysUntil}`).toBe(reason);
    }
  });

  it('uses singular overdue wording for one day and plural afterward', () => {
    expect(effective(-1, { priorityScore: 10 }).priorityEscalationReason).toBe(
      'Firm overdue by 1 day (+75)',
    );
    expect(effective(-7, { dueFirm: false }).priorityEscalationReason).toContain(
      'Soft overdue by 7 days',
    );
  });

  it('rounds the interpolated bonus to the nearest integer', () => {
    expect(effective(22).priorityScore).toBe(59);
    expect(effective(23).priorityScore).toBe(57);
  });

  it('does not drop the score under the floor or past the cap as the due approaches', () => {
    for (const dueFirm of [true, false]) {
      for (const floor of [0, 30, 50, 100]) {
        let previousOverdue =
          effective(0, { dueFirm, priorityScore: floor }).priorityScore ?? floor;
        for (let daysUntil = 120; daysUntil >= -40; daysUntil -= 1) {
          const result = effective(daysUntil, { dueFirm, priorityScore: floor });
          expect(
            result.priorityScore,
            `${dueFirm ? 'firm' : 'soft'} floor ${floor} at ${daysUntil}`,
          ).toBeGreaterThanOrEqual(floor);
          expect(result.priorityScore).toBeLessThanOrEqual(PRIORITY_SCORE_CAP);
          expect(result.priorityBaseScore).toBe(floor);
          expect(result.priorityEscalationReason === null).toBe(result.priorityScore === floor);
          if (daysUntil < 0) {
            if (previousOverdue < PRIORITY_SCORE_CAP) {
              expect(result.priorityScore).toBeGreaterThan(previousOverdue);
            } else {
              expect(result.priorityScore).toBe(PRIORITY_SCORE_CAP);
            }
            previousOverdue = result.priorityScore ?? floor;
          }
        }
      }
    }
  });
});

describe('computeEffectivePriority leaves the floor alone', () => {
  it('returns a null floor with a null reason', () => {
    const result = effective(1, { priorityScore: null });
    expect(result).toEqual({
      priorityScore: null,
      priorityBaseScore: null,
      priorityEscalation: 'auto',
      priorityEscalationReason: null,
      priorityBreakdown: {
        base: null,
        effective: null,
        dueDateBonus: 0,
        rawDueDateBonus: 0,
        overdueBonus: 0,
        daysUntilDue: null,
        curve: null,
        capped: false,
        escalation: 'auto',
      },
    });
  });

  it('returns the floor when there is no due', () => {
    expect(effective(1, { due: null }).priorityScore).toBe(30);
    expect(effective(1, { due: null }).priorityEscalationReason).toBeNull();
    expect(effective(1, { due: '   ' }).priorityScore).toBe(30);
    expect(effective(1, { due: '' }).priorityEscalationReason).toBeNull();
  });

  it('keeps a locked card on the floor on a day that would otherwise add a bonus', () => {
    const result = effective(1, { priorityEscalation: 'locked' });
    expect(result.priorityScore).toBe(30);
    expect(result.priorityBaseScore).toBe(30);
    expect(result.priorityEscalation).toBe('locked');
    expect(result.priorityEscalationReason).toBeNull();
  });

  it('does not ramp done or archived cards, and still ramps doing, blocked, and todo', () => {
    expect(effective(1, { status: 'done' }).priorityScore).toBe(30);
    expect(effective(1, { status: 'done' }).priorityEscalationReason).toBeNull();
    expect(effective(-3, { archived: true, dueFirm: false }).priorityScore).toBe(30);
    expect(effective(-3, { archived: true }).priorityEscalation).toBe('auto');

    expect(effective(21, { status: 'doing' }).priorityScore).toBe(60);
    expect(effective(21, { status: 'blocked' }).priorityScore).toBe(60);
    expect(effective(21, { status: 'todo' }).priorityScore).toBe(60);
    expect(effective(21).priorityEscalation).toBe('auto');
  });

  it('does not invent a reason when the floor is already 100', () => {
    const result = effective(-10, { priorityScore: 100, dueFirm: false });
    expect(result.priorityScore).toBe(100);
    expect(result.priorityEscalationReason).toBeNull();
  });

  it('does not parse the due when the card cannot ramp', () => {
    const broken = {
      priorityScore: 30,
      due: 'not-a-due',
      dueFirm: true,
      dueHasTime: false,
      now: NOW,
      timeZone: NY,
    } as const;
    expect(
      computeEffectivePriority({ ...broken, priorityEscalation: 'locked' }).priorityScore,
    ).toBe(30);
    expect(computeEffectivePriority({ ...broken, status: 'done' }).priorityScore).toBe(30);
    expect(computeEffectivePriority({ ...broken, archived: true }).priorityScore).toBe(30);
    expect(computeEffectivePriority({ ...broken, priorityScore: null }).priorityScore).toBeNull();
  });
});

describe('computeEffectivePriority calendar days', () => {
  it('gives a date-only due and a timed due on the same New York date the same bonus', () => {
    const now = '2026-03-01T15:00:00.000Z';
    const shared = {
      priorityScore: 30,
      dueFirm: true,
      now,
      timeZone: NY,
    } as const;
    const dateOnly = computeEffectivePriority({
      ...shared,
      due: '2026-03-08',
      dueHasTime: false,
    });
    const timed = computeEffectivePriority({
      ...shared,
      due: '2026-03-08T15:00:00.000Z',
      dueHasTime: true,
    });
    const legacyMidnight = computeEffectivePriority({
      ...shared,
      due: '2026-03-08T00:00:00.000Z',
      dueHasTime: false,
    });

    expect(dateOnly.priorityScore).toBe(82);
    expect(timed).toEqual(dateOnly);
    expect(legacyMidnight).toEqual(dateOnly);
  });

  it('keeps the same score across the spring-forward jump and steps when the calendar day changes', () => {
    const due = '2026-03-15';
    const beforeJump = computeEffectivePriority({
      priorityScore: 30,
      due,
      dueFirm: true,
      dueHasTime: false,
      now: '2026-03-08T06:30:00.000Z',
      timeZone: NY,
    });
    const afterJump = computeEffectivePriority({
      priorityScore: 30,
      due,
      dueFirm: true,
      dueHasTime: false,
      now: '2026-03-08T07:30:00.000Z',
      timeZone: NY,
    });
    expect(beforeJump.priorityScore).toBe(82);
    expect(afterJump).toEqual(beforeJump);

    const march7Evening = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-03-09',
      dueFirm: true,
      dueHasTime: false,
      now: '2026-03-08T04:30:00.000Z',
      timeZone: NY,
    });
    const march8Early = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-03-09',
      dueFirm: true,
      dueHasTime: false,
      now: '2026-03-08T07:30:00.000Z',
      timeZone: NY,
    });
    expect(march7Evening.priorityScore).toBe(90);
    expect(march7Evening.priorityEscalationReason).toBe('Firm due in 2 days (+60)');
    expect(march8Early.priorityScore).toBe(100);
    expect(march8Early.priorityEscalationReason).toBe('Firm due tomorrow (+70)');
  });

  it('keeps the same score across the fall-back hour and matches date-only with timed', () => {
    const first = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-11-08',
      dueFirm: true,
      dueHasTime: false,
      now: '2026-11-01T05:30:00.000Z',
      timeZone: NY,
    });
    const second = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-11-08',
      dueFirm: true,
      dueHasTime: false,
      now: '2026-11-01T06:30:00.000Z',
      timeZone: NY,
    });
    expect(first.priorityScore).toBe(82);
    expect(second).toEqual(first);

    const now = '2026-10-25T15:00:00.000Z';
    const dateOnly = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-11-01',
      dueFirm: false,
      dueHasTime: false,
      now,
      timeZone: NY,
    });
    const timed = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-11-01T15:00:00.000Z',
      dueFirm: false,
      dueHasTime: true,
      now,
      timeZone: NY,
    });
    expect(dateOnly.priorityScore).toBe(45);
    expect(timed).toEqual(dateOnly);
  });

  it('uses the zoned calendar date for a timed due, including in UTC', () => {
    const eveningBefore = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-03-09T03:00:00.000Z',
      dueFirm: true,
      dueHasTime: true,
      now: '2026-03-08T07:30:00.000Z',
      timeZone: NY,
    });
    expect(eveningBefore.priorityEscalationReason).toBe('Firm due today (+70)');

    const utc = computeEffectivePriority({
      priorityScore: 30,
      due: '2026-07-06',
      dueFirm: true,
      dueHasTime: false,
      now: '2026-06-15T00:30:00.000Z',
      timeZone: 'UTC',
    });
    expect(utc.priorityScore).toBe(60);
    expect(utc.priorityEscalationReason).toBe('Firm due in 21 days (+30)');
  });

  it('rejects an invalid timezone, clock, due, or floor when the ramp applies', () => {
    const base = {
      priorityScore: 30,
      due: '2026-06-16',
      dueFirm: true,
      dueHasTime: false,
      now: NOW,
      timeZone: NY,
    };
    expect(() => computeEffectivePriority({ ...base, timeZone: 'Not/AZone' })).toThrow(
      /Invalid IANA timezone/,
    );
    expect(() => computeEffectivePriority({ ...base, now: 'not-a-date' })).toThrow(/Invalid date/);
    expect(() => computeEffectivePriority({ ...base, due: 'nope' })).toThrow(/Invalid/);
    expect(() => computeEffectivePriority({ ...base, priorityScore: Number.NaN })).toThrow(
      /finite number/,
    );
    expect(() => computeEffectivePriority({ ...base, now: '2026-02-30T12:00:00Z' })).toThrow();
    expect(() => computeEffectivePriority({ ...base, now: new Date(Number.NaN) })).toThrow(
      /Invalid date/,
    );
  });

  it('returns consistent results with cached timezone validation and date-only now strings', () => {
    for (let i = 0; i < 3; i += 1) {
      expect(
        computeEffectivePriority({
          priorityScore: 30,
          due: '2026-06-22',
          dueFirm: true,
          dueHasTime: false,
          now: '2026-06-15',
          timeZone: NY,
        }).priorityScore,
      ).toBe(82);
      expect(
        computeEffectivePriority({
          priorityScore: 30,
          due: '2026-06-22',
          dueFirm: true,
          dueHasTime: false,
          now: new Date(NOW),
          timeZone: NY,
        }).priorityScore,
      ).toBe(82);
    }
    expect(() =>
      computeEffectivePriority({
        priorityScore: 30,
        due: '2026-06-22',
        dueFirm: true,
        dueHasTime: false,
        now: NOW,
        timeZone: ' America/New_York ',
      }),
    ).toThrow(/Invalid IANA timezone/);
  });
});

describe('priority floor writes', () => {
  const notifiedAt = '2026-06-01T12:00:00.000Z';

  function write(
    overrides: Partial<PriorityFloorWriteInput> = {},
  ): ReturnType<typeof resolvePriorityFloorWrite> {
    return resolvePriorityFloorWrite({
      storedFloor: 30,
      storedMode: 'auto',
      storedNotifiedAt: notifiedAt,
      due: dueOnDayOffset(1),
      dueFirm: true,
      dueHasTime: false,
      status: 'todo',
      archived: false,
      now: NOW,
      timeZone: NY,
      dueChanged: false,
      ...overrides,
    });
  }

  it('lets priorityBaseScore win and keeps the flag when the floor does not change', () => {
    const same = write({ sentPriorityScore: 100, sentPriorityBaseScore: 30 });
    expect(same.priorityScore).toBe(30);
    expect(same.priorityEscalatedNotifiedAt).toBe(notifiedAt);

    const raised = write({ sentPriorityScore: 100, sentPriorityBaseScore: 45 });
    expect(raised.priorityScore).toBe(45);
    expect(raised.priorityEscalatedNotifiedAt).toBeNull();
  });

  it('does not store an echoed effective score as the new floor', () => {
    const echoed = write({ sentPriorityScore: 100 });
    expect(echoed.priorityScore).toBe(30);
    expect(echoed.priorityEscalation).toBe('auto');
    expect(echoed.priorityEscalatedNotifiedAt).toBe(notifiedAt);

    const explicit = write({ sentPriorityScore: 55 });
    expect(explicit.priorityScore).toBe(55);
    expect(explicit.priorityEscalatedNotifiedAt).toBeNull();

    const sameFloor = write({ sentPriorityScore: 30 });
    expect(sameFloor.priorityScore).toBe(30);
    expect(sameFloor.priorityEscalatedNotifiedAt).toBe(notifiedAt);
  });

  it('clears the flag when the mode flips or the due changes, and not when the same mode is sent', () => {
    const locked = write({ sentPriorityEscalation: 'locked' });
    expect(locked.priorityScore).toBe(30);
    expect(locked.priorityEscalation).toBe('locked');
    expect(locked.priorityEscalatedNotifiedAt).toBeNull();

    const sameMode = write({ sentPriorityScore: 30, sentPriorityEscalation: 'auto' });
    expect(sameMode.priorityEscalatedNotifiedAt).toBe(notifiedAt);

    const dueMoved = write({ dueChanged: true });
    expect(dueMoved.priorityScore).toBe(30);
    expect(dueMoved.priorityEscalatedNotifiedAt).toBeNull();
  });

  it('stores the base on create and defaults the mode to auto', () => {
    expect(
      resolveCreatePriorityFloor({
        priorityScore: 70,
        priorityBaseScore: 30,
        priorityEscalation: 'locked',
      }),
    ).toEqual({ priorityScore: 30, priorityEscalation: 'locked' });
    expect(resolveCreatePriorityFloor({ priorityScore: null })).toEqual({
      priorityScore: null,
      priorityEscalation: 'auto',
    });
  });
});

describe('computeEffectivePriority priorityBreakdown', () => {
  it('explains firm upcoming, capped, soft overdue, and far-out scores', () => {
    const firmUpcoming = effective(21, { dueFirm: true, priorityScore: 30 });
    expect(firmUpcoming.priorityBreakdown).toEqual({
      base: 30,
      effective: 60,
      dueDateBonus: 30,
      rawDueDateBonus: 30,
      overdueBonus: 0,
      daysUntilDue: 21,
      curve: 'firm',
      capped: false,
      escalation: 'auto',
    });

    const firmCapped = effective(1, { dueFirm: true, priorityScore: 60 });
    expect(firmCapped.priorityBreakdown).toEqual({
      base: 60,
      effective: 100,
      dueDateBonus: 40,
      rawDueDateBonus: 70,
      overdueBonus: 0,
      daysUntilDue: 1,
      curve: 'firm',
      capped: true,
      escalation: 'auto',
    });

    const softOverdue = effective(-3, { dueFirm: false, priorityScore: 30 });
    expect(softOverdue.priorityBreakdown).toEqual({
      base: 30,
      effective: 80,
      dueDateBonus: 50,
      rawDueDateBonus: 50,
      overdueBonus: 15,
      daysUntilDue: -3,
      curve: 'soft',
      capped: false,
      escalation: 'auto',
    });

    const farOut = effective(60, { dueFirm: true, priorityScore: 40 });
    expect(farOut.priorityBreakdown).toEqual({
      base: 40,
      effective: 40,
      dueDateBonus: 0,
      rawDueDateBonus: 0,
      overdueBonus: 0,
      daysUntilDue: 60,
      curve: 'firm',
      capped: false,
      escalation: 'auto',
    });
  });

  it('returns zeroed breakdown for locked, unscored, done, and archived cards and maintains base + bonus === effective', () => {
    expect(
      effective(1, { priorityScore: 50, priorityEscalation: 'locked' }).priorityBreakdown,
    ).toEqual({
      base: 50,
      effective: 50,
      dueDateBonus: 0,
      rawDueDateBonus: 0,
      overdueBonus: 0,
      daysUntilDue: null,
      curve: null,
      capped: false,
      escalation: 'locked',
    });
    expect(effective(1, { priorityScore: null }).priorityBreakdown.effective).toBeNull();
    expect(effective(1, { priorityScore: 45, status: 'done' }).priorityBreakdown.curve).toBeNull();
    expect(effective(1, { priorityScore: 45, archived: true }).priorityBreakdown.curve).toBeNull();

    for (const dueFirm of [true, false]) {
      for (const floor of [0, 25, 55, 85, 100]) {
        for (const days of [60, 21, 7, 1, 0, -2, -10]) {
          const { priorityBreakdown: b } = effective(days, { dueFirm, priorityScore: floor });
          expect(b.effective).toBe(b.base! + b.dueDateBonus);
        }
      }
    }
  });
});
