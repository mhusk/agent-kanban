import { describe, expect, it } from 'vitest';
import {
  extractDueCalendarDate,
  isCardDeferred,
  isDueSoon,
  isOverdue,
  resolveActionableFromIso,
  resolveCheckBackAtIso,
  resolveEffectiveDueInstant,
} from '../index.js';

describe('household morning instants', () => {
  const NY = 'America/New_York';

  it('resolves a date-only actionableFrom to 09:00 in the household timezone', () => {
    expect(resolveActionableFromIso('2026-12-15', NY)).toBe('2026-12-15T14:00:00.000Z');
    expect(resolveCheckBackAtIso('2026-12-15', NY)).toBe('2026-12-15T14:00:00.000Z');
    expect(resolveActionableFromIso('2026-06-15', NY)).toBe('2026-06-15T13:00:00.000Z');
  });

  it('keeps a datetime and clears with null', () => {
    expect(resolveActionableFromIso('2026-12-15T16:45:00-05:00', NY)).toBe(
      '2026-12-15T16:45:00-05:00',
    );
    expect(resolveActionableFromIso(null, NY)).toBeNull();
  });
});

describe('DST-aware due date helpers', () => {
  const NY = 'America/New_York';

  it('resolves date-only dues to 23:59:59 local time without shifting UTC midnight backward', () => {
    const fromMidnightUtc = resolveEffectiveDueInstant('2026-05-15T00:00:00.000Z', false, NY);
    const fromEndOfDayUtc = resolveEffectiveDueInstant('2026-05-15T23:59:59.000Z', false, NY);
    const fromPlainDate = resolveEffectiveDueInstant('2026-05-15', false, NY);

    // May 15 in America/New_York is EDT (UTC-4), so 23:59:59 local = 2026-05-16T03:59:59.000Z
    const expected = '2026-05-16T03:59:59.000Z';
    expect(fromMidnightUtc.toISOString()).toBe(expected);
    expect(fromEndOfDayUtc.toISOString()).toBe(expected);
    expect(fromPlainDate.toISOString()).toBe(expected);

    expect(resolveEffectiveDueInstant('2026-05-15T00:00:00.000Z', false, 'UTC').toISOString()).toBe(
      '2026-05-15T23:59:59.000Z',
    );
  });

  it('handles DST spring-forward day (2026-03-08) in America/New_York accurately', () => {
    // 2026-03-08 23:59:59 in America/New_York is EDT (UTC-4) -> 2026-03-09T03:59:59.000Z
    const effective = resolveEffectiveDueInstant('2026-03-08T00:00:00.000Z', false, NY);
    expect(effective.toISOString()).toBe('2026-03-09T03:59:59.000Z');

    const card = { due: '2026-03-08T00:00:00.000Z', dueHasTime: false, status: 'todo' as const };
    expect(isOverdue(card, '2026-03-09T03:59:58.999Z', NY)).toBe(false);
    expect(isOverdue(card, '2026-03-09T03:59:59.000Z', NY)).toBe(false);
    expect(isOverdue(card, '2026-03-09T04:00:00.000Z', NY)).toBe(true);
  });

  it('handles DST fall-back day (2026-11-01) in America/New_York accurately', () => {
    // 2026-11-01 23:59:59 in America/New_York is EST (UTC-5) -> 2026-11-02T04:59:59.000Z
    const effective = resolveEffectiveDueInstant('2026-11-01T00:00:00.000Z', false, NY);
    expect(effective.toISOString()).toBe('2026-11-02T04:59:59.000Z');

    const card = { due: '2026-11-01T00:00:00.000Z', dueHasTime: false, status: 'doing' as const };
    expect(isOverdue(card, '2026-11-02T04:59:59.000Z', NY)).toBe(false);
    expect(isOverdue(card, '2026-11-02T05:00:00.000Z', NY)).toBe(true);
  });

  it('preserves exact instant when dueHasTime is true', () => {
    const dueIso = '2026-03-08T14:30:00.000Z';
    expect(resolveEffectiveDueInstant(dueIso, true, NY).toISOString()).toBe(dueIso);

    const card = { due: dueIso, dueHasTime: true, status: 'todo' as const };
    expect(isOverdue(card, '2026-03-08T14:30:00.000Z', NY)).toBe(false);
    expect(isOverdue(card, '2026-03-08T14:30:00.001Z', NY)).toBe(true);
  });

  it('evaluates isDueSoon for date-only and timed dues across DST and ignores done/archived/null', () => {
    // Spring-forward: now is 2026-03-07 10:00 EST (15:00Z). windowDays=2 -> end of 2026-03-09 EDT
    const dateCard = {
      due: '2026-03-09T00:00:00.000Z',
      dueHasTime: false,
      status: 'todo' as const,
    };
    expect(isDueSoon(dateCard, '2026-03-07T15:00:00.000Z', NY, 2)).toBe(true);
    expect(isDueSoon(dateCard, '2026-03-07T15:00:00.000Z', NY, 1)).toBe(false);

    // Timed card: 2026-11-01T14:00:00Z (10:00 EDT / 09:00 EST after fallback)
    const timedCard = {
      due: '2026-11-02T14:00:00.000Z',
      dueHasTime: true,
      status: 'todo' as const,
    };
    // 48h prior is 2026-10-31T14:00:00.000Z (before fall-back, Luxon plus({days:2}) lands at 10:00 EST = 15:00Z)
    expect(isDueSoon(timedCard, '2026-10-31T14:00:00.000Z', NY, 2)).toBe(true);
    expect(isDueSoon(timedCard, '2026-10-31T12:00:00.000Z', NY, 2)).toBe(false);

    // Overdue card is NOT dueSoon
    expect(isDueSoon(dateCard, '2026-03-10T12:00:00.000Z', NY, 2)).toBe(false);

    // Null due, done, or archived return false for both isOverdue and isDueSoon
    expect(isOverdue({ due: null }, '2026-05-01T00:00:00.000Z', NY)).toBe(false);
    expect(isDueSoon({ due: null }, '2026-05-01T00:00:00.000Z', NY)).toBe(false);
    expect(isOverdue({ ...dateCard, status: 'done' }, '2026-05-01T00:00:00.000Z', NY)).toBe(false);
    expect(isDueSoon({ ...dateCard, archived: true }, '2026-03-08T12:00:00.000Z', NY)).toBe(false);
  });

  it('treats deferUntil as active only while it is strictly after now, including the spring-forward instant', () => {
    const springForwardMidnight = new Date('2026-03-08T05:00:00.000Z');

    expect(isCardDeferred({ deferUntil: null }, springForwardMidnight)).toBe(false);
    expect(
      isCardDeferred(
        { deferUntil: '2026-03-08T05:00:00.000Z' },
        new Date('2026-03-08T04:59:59.999Z'),
      ),
    ).toBe(true);
    expect(isCardDeferred({ deferUntil: '2026-03-08T05:00:00.000Z' }, springForwardMidnight)).toBe(
      false,
    );
    expect(
      isCardDeferred(
        { deferUntil: '2026-03-08T05:00:00.000Z' },
        new Date('2026-03-08T05:00:00.001Z'),
      ),
    ).toBe(false);
    expect(
      isCardDeferred(
        { deferUntil: '2026-03-08T00:00:00.000-05:00' },
        new Date('2026-03-08T04:59:59.999Z'),
      ),
    ).toBe(true);
    expect(
      isCardDeferred(
        { deferUntil: '2026-11-02T05:00:00.000Z' },
        new Date('2026-11-01T04:00:00.000Z'),
      ),
    ).toBe(true);

    expect(() => isCardDeferred({ deferUntil: 'not-a-date' }, springForwardMidnight)).toThrow();
  });

  it('throws on invalid timezone or invalid ISO date strings', () => {
    expect(() =>
      resolveEffectiveDueInstant('2026-05-15T00:00:00.000Z', false, 'Invalid/Zone'),
    ).toThrow();
    expect(() => resolveEffectiveDueInstant('not-a-date', false, 'UTC')).toThrow();
    expect(() => isDueSoon({ due: '2026-05-15T00:00:00.000Z' }, '2026-05-14', 'UTC', -1)).toThrow(
      RangeError,
    );
  });

  it('keeps plain YYYY-MM-DD and legacy midnight UTC date-only dues on Nov 29 in America/Detroit', () => {
    const detroit = 'America/Detroit';
    expect(extractDueCalendarDate('2026-11-29', false, detroit)).toBe('2026-11-29');
    expect(extractDueCalendarDate('2026-11-29T00:00:00.000Z', false, detroit)).toBe('2026-11-29');
    // At Nov 29 11:00 PM EST (Nov 30 04:00Z), a Nov 29 date-only due is not overdue yet
    expect(
      isOverdue({ due: '2026-11-29', dueHasTime: false }, '2026-11-30T04:00:00.000Z', detroit),
    ).toBe(false);
    // At Nov 30 00:00:01 AM EST (Nov 30 05:00:01Z), it becomes overdue
    expect(
      isOverdue({ due: '2026-11-29', dueHasTime: false }, '2026-11-30T05:00:01.000Z', detroit),
    ).toBe(true);
  });

  it('produces identical results across repeated cached calls and rejects invalid inputs', () => {
    const dueCard = { due: '2026-12-23', dueHasTime: false, status: 'todo' as const };
    for (let i = 0; i < 3; i += 1) {
      expect(isOverdue(dueCard, new Date('2026-12-23T23:00:00.000Z'), NY)).toBe(false);
      expect(isDueSoon(dueCard, '2026-12-21T16:00:00.000Z', NY, 2)).toBe(true);
      expect(isDueSoon(dueCard, '2026-12-20T16:00:00.000Z', NY, 2)).toBe(false);
      expect(extractDueCalendarDate('2026-03-09T03:00:00.000Z', true, NY)).toBe('2026-03-08');
      expect(
        isCardDeferred(
          { deferUntil: '2026-12-22T12:00:00.000Z' },
          new Date('2026-12-21T12:00:00Z'),
        ),
      ).toBe(true);
    }

    // Fractional windowDays falls back cleanly to Luxon
    expect(isDueSoon(dueCard, '2026-12-21T16:00:00.000Z', NY, 2.5)).toBe(true);
    // Date-only now string falls back cleanly to Luxon
    expect(isDueSoon(dueCard, '2026-12-21', NY, 2)).toBe(true);
    // Invalid calendar dates and malformed times still throw
    expect(() => resolveEffectiveDueInstant('2026-02-30', false, NY)).toThrow();
    expect(() => resolveEffectiveDueInstant('2026-02-30T12:00:00Z', true, NY)).toThrow();
    expect(() => resolveEffectiveDueInstant('2026-05-15T25:00:00Z', true, NY)).toThrow();
    expect(() => isOverdue(dueCard, 'not-a-date', NY)).toThrow();
    expect(() => isOverdue(dueCard, new Date(Number.NaN), NY)).toThrow();
    expect(() => isCardDeferred({ deferUntil: '2026-02-30T00:00:00Z' }, new Date())).toThrow();
  });
});
