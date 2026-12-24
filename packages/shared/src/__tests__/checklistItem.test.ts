import { describe, expect, it } from 'vitest';
import { applyRecurringChecklistReset } from '../utils/recurringChecklist.js';
import {
  CHECKLIST_MARKS_CONFLICT_MESSAGE,
  clearChecklistItemMarks,
  resolveChecklistItemMarks,
} from '../utils/checklistItem.js';

const unanswered = { checked: false, declined: false };
const yes = { checked: true, declined: false };
const no = { checked: false, declined: true };

describe('resolveChecklistItemMarks', () => {
  it('stores yes, no, and unanswered', () => {
    expect(resolveChecklistItemMarks(unanswered, { checked: true })).toEqual(yes);
    expect(resolveChecklistItemMarks(unanswered, { declined: true })).toEqual(no);
    expect(resolveChecklistItemMarks(yes, { checked: false, declined: false })).toEqual(unanswered);
    expect(resolveChecklistItemMarks(no, { checked: false, declined: false })).toEqual(unanswered);
  });

  it('switches between yes and no in one patch', () => {
    expect(resolveChecklistItemMarks(no, { checked: true, declined: false })).toEqual(yes);
    expect(resolveChecklistItemMarks(yes, { checked: false, declined: true })).toEqual(no);
  });

  it('lets a legacy check clear a no and a legacy uncheck leave a no', () => {
    expect(resolveChecklistItemMarks(no, { checked: true })).toEqual(yes);
    expect(resolveChecklistItemMarks(no, { checked: false })).toEqual(no);
    expect(resolveChecklistItemMarks(yes, { checked: false })).toEqual(unanswered);
    expect(resolveChecklistItemMarks(yes, { declined: false })).toEqual(yes);
    expect(resolveChecklistItemMarks(no, { declined: false })).toEqual(unanswered);
  });

  it('rejects a patch where both marks are true', () => {
    expect(() => resolveChecklistItemMarks(unanswered, { checked: true, declined: true })).toThrow(
      CHECKLIST_MARKS_CONFLICT_MESSAGE,
    );
    expect(() => resolveChecklistItemMarks(yes, { checked: true, declined: true })).toThrow(
      CHECKLIST_MARKS_CONFLICT_MESSAGE,
    );
  });
});

describe('clearChecklistItemMarks', () => {
  it('clears both marks and preserves due', () => {
    expect(
      clearChecklistItemMarks({
        id: 'item_01',
        text: 'Alex',
        checked: true,
        declined: false,
        due: '2026-12-05',
      }),
    ).toEqual({
      id: 'item_01',
      text: 'Alex',
      checked: false,
      declined: false,
      due: '2026-12-05',
    });
    expect(
      clearChecklistItemMarks({
        id: 'item_02',
        text: 'Pack water',
        checked: false,
        declined: true,
        due: '2026-12-10',
      }),
    ).toEqual({
      id: 'item_02',
      text: 'Pack water',
      checked: false,
      declined: false,
      due: '2026-12-10',
    });
  });
});

describe('recurring checklist reset marks', () => {
  it('clears yes and no and keeps shifted item due dates', () => {
    const reset = applyRecurringChecklistReset({
      checklists: [
        {
          id: 'chk_01',
          title: 'Guests',
          items: [
            { id: 'item_01', text: 'Alex', checked: true, declined: false, due: '2026-12-05' },
            {
              id: 'item_02',
              text: 'Pack water',
              checked: false,
              declined: true,
              due: '2026-12-10',
            },
          ],
        },
      ],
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

    expect(reset.due).toBe('2026-12-12');
    expect(reset.dueHasTime).toBe(false);
    expect(reset.checklists[0]?.items).toEqual([
      { id: 'item_01', text: 'Alex', checked: false, declined: false, due: '2026-12-12' },
      { id: 'item_02', text: 'Pack water', checked: false, declined: false, due: '2026-12-17' },
    ]);
  });

  it('clears a no on an undated reset and leaves the item due empty', () => {
    const reset = applyRecurringChecklistReset({
      checklists: [
        {
          id: 'chk_01',
          title: 'Guests',
          items: [{ id: 'item_01', text: 'Alex', checked: false, declined: true, due: null }],
        },
      ],
      recurrence: {
        type: 'interval_after_completion',
        every: 7,
        unit: 'days',
        timezone: 'UTC',
      },
      completedAt: '2026-12-05T15:00:00.000Z',
      currentDue: '2026-12-05',
      dueHasTime: false,
    });

    expect(reset.checklists[0]?.items).toEqual([
      { id: 'item_01', text: 'Alex', checked: false, declined: false, due: null },
    ]);
  });
});
