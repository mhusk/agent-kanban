import { describe, expect, it } from 'vitest';
import { CardSchema, type Card } from '@agent-kanban/shared';
import {
  bucketForDayOffset,
  buildFollowUpPresets,
  buildNextActionPresets,
  buildUpcomingTimeline,
  calendarDayKey,
  countSnoozedCards,
  formatCheckBackLabel,
  formatNextActionLabel,
  formatScheduleCadence,
  formatSnoozeChips,
  formatSnoozeUntil,
  groupUpcomingTimeline,
} from '../lib/scheduleUi.js';

const NY = 'America/New_York';

function card(partial: Partial<Card> & Pick<Card, 'id' | 'title'>): Card {
  return CardSchema.parse({
    status: 'todo',
    visibleToUserIds: ['user-alex'],
    priorityScore: null,
    priorityReason: null,
    due: null,
    recurrence: null,
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    ...partial,
  });
}

describe('schedule timezone buckets', () => {
  it('keeps date-only dues on their calendar day across a timezone boundary', () => {
    const now = new Date('2026-06-01T03:30:00.000Z');
    expect(calendarDayKey(now.toISOString(), NY, false)).toBe('2026-05-31');
    expect(calendarDayKey(now.toISOString(), 'UTC', false)).toBe('2026-06-01');
    expect(calendarDayKey('2026-06-01T00:00:00.000Z', NY, true)).toBe('2026-06-01');

    const items = buildUpcomingTimeline(
      {
        timezone: NY,
        recurring: [
          {
            card: card({
              id: 'card-date-only',
              title: 'Date only chore',
              due: '2026-06-01T00:00:00.000Z',
              dueHasTime: false,
              recurrence: { type: 'cron', expression: '0 9 * * 1' },
            }),
            nextOccurrences: ['2026-06-01T00:00:00.000Z'],
            cadence: 'weekly',
            effectiveLeadDays: 1,
          },
        ],
        deferredCards: [],
      },
      now,
    );

    expect(items.find((item) => item.kind === 'active')?.bucket).toBe('next7');
    expect(items.some((item) => item.kind === 'occurrence')).toBe(false);
  });

  it('places a snoozed card on its wake day and labels Monday in three days', () => {
    const now = new Date('2026-05-29T16:00:00.000Z');
    const deferUntil = '2026-06-01T04:00:00.000Z';
    expect(formatSnoozeChips(deferUntil, NY, now)).toEqual({
      wakesLabel: 'Wakes in 3d',
      snoozedLabel: 'Snoozed until Mon',
    });
    expect(formatSnoozeUntil(deferUntil, NY)).toBe('Jun 1, 12:00 AM');

    const snoozed = card({
      id: 'card-snoozed',
      title: 'Snoozed linen change',
      due: '2026-07-01T00:00:00.000Z',
      deferUntil,
      recurrence: { type: 'interval_after_completion', every: 30, unit: 'days' },
    });
    const groups = groupUpcomingTimeline(
      buildUpcomingTimeline(
        {
          timezone: NY,
          recurring: [
            {
              card: snoozed,
              nextOccurrences: ['2026-07-01T00:00:00.000Z'],
              cadence: 'every 30 days',
              effectiveLeadDays: 3,
            },
          ],
          deferredCards: [
            card({
              id: 'card-plain',
              title: 'Plain snooze',
              deferUntil: '2026-06-20T04:00:00.000Z',
            }),
          ],
        },
        now,
      ),
    );

    const snoozedRow = groups
      .flatMap((group) => group.items)
      .find((item) => item.card.id === 'card-snoozed' && item.kind === 'snoozed');
    expect(snoozedRow?.bucket).toBe('next7');
    expect(snoozedRow?.wakesLabel).toBe('Wakes in 3d');
    expect(groups.some((group) => group.items.some((item) => item.kind === 'active'))).toBe(false);
    expect(
      groups
        .find((group) => group.id === 'later')
        ?.items.some((item) => item.card.id === 'card-snoozed' && item.kind === 'occurrence'),
    ).toBe(true);
    expect(countSnoozedCards({ recurring: [{ card: snoozed }], deferredCards: [] }, now)).toBe(1);
  });

  it('formats the open snooze time on the same local instant the chip summarizes', () => {
    const now = new Date('2026-06-01T16:00:00.000Z');
    const deferUntil = '2026-06-05T00:00:00.000Z';
    expect(formatSnoozeChips(deferUntil, NY, now).snoozedLabel).toBe('Snoozed until Thu');
    expect(formatSnoozeUntil(deferUntil, NY)).toBe('Jun 4, 8:00 PM');
  });

  it('describes standard cron and interval cadence in editor sentences', () => {
    expect(formatScheduleCadence({ type: 'cron', expression: '0 5 * * 0' })).toBe(
      'Every Sunday at 5:00 AM',
    );
    expect(
      formatScheduleCadence({ type: 'interval_after_completion', every: 30, unit: 'days' }),
    ).toBe('Every 30 days after completion');
    expect(formatScheduleCadence(null)).toBeNull();
  });

  it('sets Next Monday to the following Monday at 9:00 and buckets a follow-up in Next 7 Days', () => {
    const now = new Date('2026-05-29T16:00:00.000Z');
    const monday = buildFollowUpPresets(now).find((preset) => preset.id === 'monday');
    expect(monday?.label).toBe('Next Monday');
    const mondayDate = new Date(monday?.followUpAt ?? '');
    expect(mondayDate.getDay()).toBe(1);
    expect(mondayDate.getHours()).toBe(9);
    expect(mondayDate.getMinutes()).toBe(0);
    expect(mondayDate.getTime()).toBeGreaterThan(now.getTime());

    const followUpAt = '2026-06-01T13:00:00.000Z';
    const blocked = card({
      id: 'card-follow',
      title: 'Library print',
      status: 'blocked',
      followUpAt,
    });
    const items = buildUpcomingTimeline(
      {
        timezone: NY,
        recurring: [
          {
            card: card({
              id: 'card-recur-snoozed',
              title: 'Deferred recurring print',
              status: 'todo',
              nextActionAt: '2026-06-01T04:00:00.000Z',
              nextActionReason: 'deferred',
              deferUntil: '2026-06-01T04:00:00.000Z',
              recurrence: { type: 'interval_after_completion', every: 30, unit: 'days' },
            }),
            nextOccurrences: ['2026-07-01T00:00:00.000Z'],
            cadence: 'every 30 days',
            effectiveLeadDays: 3,
          },
        ],
        deferredCards: [],
        followUpCards: [blocked],
      },
      now,
    );
    const followUp = items.find((item) => item.kind === 'follow_up');
    expect(followUp?.bucket).toBe('next7');
    expect(followUp?.wakesLabel).toBe('Follow up Mon');
    expect(followUp?.snoozedLabel).toBeNull();
    expect(followUp?.wakesLabel).not.toMatch(/Snoozed|Wakes/);
    expect(
      items.some((item) => item.kind === 'snoozed' && item.card.id === 'card-recur-snoozed'),
    ).toBe(true);
  });

  it('maps day offsets onto the four timeline windows', () => {
    expect(bucketForDayOffset(0)).toBe('now');
    expect(bucketForDayOffset(-2)).toBe('now');
    expect(bucketForDayOffset(7)).toBe('next7');
    expect(bucketForDayOffset(8)).toBe('next30');
    expect(bucketForDayOffset(30)).toBe('next30');
    expect(bucketForDayOffset(31)).toBe('later');
  });

  it('includes checkBackCards on the upcoming timeline and formats nextAction labels', () => {
    const now = new Date('2026-05-29T16:00:00.000Z');
    const presets = buildNextActionPresets(now);
    expect(presets.map((preset) => preset.id)).toEqual([
      'tomorrow',
      'two',
      'three',
      'monday',
      'week',
    ]);
    expect(formatCheckBackLabel('2026-05-29T18:00:00.000Z', NY, now)).toBe('Check back today');
    expect(formatCheckBackLabel('2026-05-30T13:00:00.000Z', NY, now)).toBe('Check back tomorrow');
    expect(formatNextActionLabel('2026-06-01T13:00:00.000Z', 'waiting_on_person', NY, now)).toBe(
      'Check back Mon',
    );
    expect(formatNextActionLabel('2026-06-01T13:00:00.000Z', 'follow_up', NY, now)).toBe(
      'Follow up Mon',
    );

    const checkBack = card({
      id: 'card-check',
      title: 'Vendor quote',
      status: 'blocked',
      nextActionAt: '2026-06-01T13:00:00.000Z',
      nextActionReason: 'waiting_on_person',
    });
    const items = buildUpcomingTimeline(
      {
        timezone: NY,
        recurring: [],
        deferredCards: [],
        followUpCards: [],
        checkBackCards: [checkBack],
      },
      now,
    );
    const row = items.find((item) => item.kind === 'check_back');
    expect(row?.bucket).toBe('next7');
    expect(row?.wakesLabel).toBe('Check back Mon');
  });
});
