import { describe, expect, it } from 'vitest';
import type { Checklist, ChecklistItem } from '../schemas/card.js';
import { applyChecklistDueRollup, earliestOpenChecklistDue } from '../utils/checklistDue.js';
import {
  applyRecurringChecklistReset,
  shiftChecklistItemDates,
} from '../utils/recurringChecklist.js';

function item(id: string, due: string | null, checked = false, declined = false): ChecklistItem {
  return { id, text: id, checked, declined, due };
}

function list(id: string, items: ChecklistItem[]): Checklist {
  return { id, title: id, items };
}

describe('checklist due dates', () => {
  it('uses the earliest open item date and ignores checked and undated items', () => {
    const checklists = [
      list('groceries', [
        item('milk', null),
        item('early', '2026-12-05', true),
        item('later', '2026-12-10'),
      ]),
      list('errands', [item('overdue', '2026-12-01'), item('mid', '2026-12-05')]),
    ];

    expect(earliestOpenChecklistDue(checklists)).toBe('2026-12-01');
    expect(
      earliestOpenChecklistDue([
        list('open', [item('fifth', '2026-12-05'), item('tenth', '2026-12-10')]),
      ]),
    ).toBe('2026-12-05');
  });

  it('fills an empty card due from the earliest open item date', () => {
    const open = [list('steps', [item('fifth', '2026-12-05'), item('tenth', '2026-12-10')])];

    expect(applyChecklistDueRollup([], open, null, false)).toEqual({
      due: '2026-12-05',
      dueHasTime: false,
    });
  });

  it('moves a rollup-owned due from 5 December to 10 December when the earlier item is checked', () => {
    const open = [list('steps', [item('fifth', '2026-12-05'), item('tenth', '2026-12-10')])];
    const fifthChecked = [
      list('steps', [item('fifth', '2026-12-05', true), item('tenth', '2026-12-10')]),
    ];

    expect(applyChecklistDueRollup(open, fifthChecked, '2026-12-05', false)).toEqual({
      due: '2026-12-10',
      dueHasTime: false,
    });
  });

  it('does not replace a firm card due with a checklist item date', () => {
    const before = [list('steps', [item('milk', null)])];
    const after = [list('steps', [item('milk', null), item('trip', '2026-12-08')])];

    expect(applyChecklistDueRollup(before, after, '2026-12-18', false, { dueFirm: true })).toEqual({
      due: '2026-12-18',
      dueHasTime: false,
    });
    expect(
      applyChecklistDueRollup(before, after, '2026-12-18T15:00:00.000Z', true, { dueFirm: true }),
    ).toEqual({
      due: '2026-12-18T15:00:00.000Z',
      dueHasTime: true,
    });
  });

  it('does not replace an explicit card due with a checklist item date', () => {
    const after = [list('steps', [item('trip', '2026-12-08')])];

    expect(applyChecklistDueRollup([], after, '2026-12-18', false)).toEqual({
      due: '2026-12-18',
      dueHasTime: false,
    });
    expect(applyChecklistDueRollup([], after, '2026-12-18T15:00:00.000Z', true)).toEqual({
      due: '2026-12-18T15:00:00.000Z',
      dueHasTime: true,
    });
  });

  it('does not clear a firm or explicit card due when the last open dated item is checked', () => {
    const open = [list('steps', [item('trip', '2026-12-08')])];
    const checked = [list('steps', [item('trip', '2026-12-08', true)])];

    expect(applyChecklistDueRollup(open, checked, '2026-12-18', false, { dueFirm: true })).toEqual({
      due: '2026-12-18',
      dueHasTime: false,
    });
    expect(applyChecklistDueRollup(open, checked, '2026-12-18', false)).toEqual({
      due: '2026-12-18',
      dueHasTime: false,
    });
  });

  it('does not move a firm due that already matches the open item date', () => {
    const open = [list('steps', [item('fifth', '2026-12-05'), item('tenth', '2026-12-10')])];
    const fifthChecked = [
      list('steps', [item('fifth', '2026-12-05', true), item('tenth', '2026-12-10')]),
    ];

    expect(
      applyChecklistDueRollup(open, fifthChecked, '2026-12-05', false, { dueFirm: true }),
    ).toEqual({
      due: '2026-12-05',
      dueHasTime: false,
    });
  });

  it('clears the card due date when the last open dated item is checked', () => {
    const open = [list('steps', [item('tenth', '2026-12-10')])];
    const checked = [list('steps', [item('tenth', '2026-12-10', true)])];

    expect(applyChecklistDueRollup(open, checked, '2026-12-10', false)).toEqual({
      due: null,
      dueHasTime: false,
    });
  });

  it('keeps a hand-set card date when no item has a date', () => {
    const before = [list('groceries', [item('milk', null)])];
    const after = [list('groceries', [item('milk', null, true)])];

    expect(applyChecklistDueRollup(before, after, '2026-12-20', false)).toEqual({
      due: '2026-12-20',
      dueHasTime: false,
    });
  });

  it('puts an unchecked item date back into the earliest-date pick', () => {
    const checked = [
      list('steps', [item('fifth', '2026-12-05', true), item('tenth', '2026-12-10')]),
    ];
    const reopened = [list('steps', [item('fifth', '2026-12-05'), item('tenth', '2026-12-10')])];

    expect(applyChecklistDueRollup(checked, reopened, '2026-12-10', false)).toEqual({
      due: '2026-12-05',
      dueHasTime: false,
    });
  });

  it('shifts every dated item forward by one week and leaves undated items alone', () => {
    const shifted = shiftChecklistItemDates(
      [
        list('steps', [
          item('fifth', '2026-12-05', true),
          item('tenth', '2026-12-10'),
          item('milk', null),
        ]),
      ],
      { type: 'interval', every: 1, unit: 'weeks', timezone: 'America/New_York' },
    );

    expect(shifted[0]?.items.map((entry) => entry.due)).toEqual(['2026-12-12', '2026-12-17', null]);
    expect(shifted[0]?.items[0]?.checked).toBe(true);
  });

  it('shifts dated items on a weekly interval reset and sets the card due to the earliest', () => {
    const reset = applyRecurringChecklistReset({
      checklists: [list('steps', [item('fifth', '2026-12-05', true), item('tenth', '2026-12-10')])],
      recurrence: {
        type: 'interval_after_completion',
        every: 1,
        unit: 'weeks',
        timezone: 'America/New_York',
      },
      completedAt: '2026-12-03T15:00:00.000Z',
      currentDue: '2026-12-05',
      dueHasTime: false,
    });

    expect(reset.dueHasTime).toBe(false);
    expect(reset.due).toBe('2026-12-12');
    expect(reset.checklists[0]?.items.map((entry) => [entry.due, entry.checked])).toEqual([
      ['2026-12-12', false],
      ['2026-12-17', false],
    ]);
  });

  it('keeps a cron timestamp when no checklist item has a date', () => {
    const reset = applyRecurringChecklistReset({
      checklists: [list('steps', [item('walk', null, true)])],
      recurrence: {
        type: 'cron',
        expression: '0 7 * * 6',
        timezone: 'America/New_York',
      },
      completedAt: '2026-12-03T15:00:00.000Z',
      currentDue: '2026-12-05T12:00:00.000Z',
      dueHasTime: true,
    });

    expect(reset.dueHasTime).toBe(true);
    expect(reset.due).not.toBe('2026-12-05T12:00:00.000Z');
    expect(reset.checklists[0]?.items[0]?.checked).toBe(false);
    expect(reset.checklists[0]?.items[0]?.due).toBeNull();
  });
});
