import { describe, expect, it } from 'vitest';
import { CardSchema, type Card } from '@agent-kanban/shared';
import { computeCompletionDiff, planCardCompletion } from '../handlers/cards.js';
import { AppError } from '../lib/errors.js';

function makeCard(overrides: Partial<Card> & { id: string }): Card {
  return CardSchema.parse({
    title: 'Sample task',
    description: '',
    status: 'todo',
    tags: [],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    priorityScore: null,
    priorityReason: null,
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    links: [],
    checklists: [],
    archived: false,
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    searchTokens: ['sample', 'task'],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    ...overrides,
  });
}

describe('completionPlan helpers', () => {
  describe('planCardCompletion', () => {
    it('plans a non-recurring completion and clears resurface, pin, sort, and waiting fields', () => {
      const existing = makeCard({
        id: 'card-non-recurring',
        status: 'doing',
        pinned: true,
        sortOrder: 42,
        nextActionAt: '2026-05-10T12:00:00.000Z',
        nextActionReason: 'deferred',
        deferUntil: '2026-05-10T12:00:00.000Z',
        followUpAt: '2026-05-09T12:00:00.000Z',
        checkBackAt: '2026-05-09T12:00:00.000Z',
        actionableFrom: '2026-05-10T12:00:00.000Z',
        waitingOn: {
          person: 'Sam Rivera',
          reason: 'Vendor reply',
          since: '2026-05-01T12:00:00.000Z',
        },
        checkBackNotifiedAt: '2026-05-02T12:00:00.000Z',
        due: '2026-05-05T12:00:00.000Z',
        enteredStatusAt: '2026-05-01T10:00:00.000Z',
        updatedAt: '2026-05-02T12:00:00.000Z',
      });
      const now = new Date('2026-05-03T15:00:00.000Z');

      const plan = planCardCompletion(existing, now, 'America/New_York');

      expect(plan.existing).toBe(existing);
      expect(plan.recurringReset).toBe(false);
      expect(plan.nowIso).toBe('2026-05-03T15:00:00.000Z');
      expect(plan.nextCard.status).toBe('done');
      expect(plan.nextCard.pinned).toBe(false);
      expect(plan.nextCard.sortOrder).toBeNull();
      expect(plan.nextCard.nextActionAt).toBeNull();
      expect(plan.nextCard.nextActionReason).toBeNull();
      expect(plan.nextCard.deferUntil).toBeNull();
      expect(plan.nextCard.followUpAt).toBeNull();
      expect(plan.nextCard.checkBackAt).toBeNull();
      expect(plan.nextCard.actionableFrom).toBeNull();
      expect(plan.nextCard.waitingOn).toBeNull();
      expect(plan.nextCard.checkBackNotifiedAt).toBeNull();
      expect(plan.nextCard.due).toBe('2026-05-05T12:00:00.000Z');
      expect(plan.nextCard.lastCompletedAt).toBe(plan.nowIso);
      expect(plan.nextCard.enteredStatusAt).toBe(plan.nowIso);
      expect(plan.nextCard.lastTouchedAt).toBe(plan.nowIso);
      expect(plan.nextCard.updatedAt).toBe(plan.nowIso);
    });

    it('preserves enteredStatusAt when re-completing an already done card and enforces monotonic nowIso', () => {
      const existing = makeCard({
        id: 'card-already-done',
        status: 'done',
        enteredStatusAt: '2026-05-01T08:00:00.000Z',
        updatedAt: '2026-05-05T12:00:00.000Z',
      });
      const earlierNow = new Date('2026-05-05T12:00:00.000Z');

      const plan = planCardCompletion(existing, earlierNow, 'UTC');

      expect(plan.nowIso).toBe('2026-05-05T12:00:00.001Z');
      expect(plan.nextCard.enteredStatusAt).toBe('2026-05-01T08:00:00.000Z');
      expect(plan.nextCard.updatedAt).toBe('2026-05-05T12:00:00.001Z');
    });

    it('plans a recurring completion with checklist reset, next due date, priority reset, and deferUntil', () => {
      const existing = makeCard({
        id: 'card-recurring',
        status: 'doing',
        due: '2026-05-10T16:00:00.000Z',
        dueHasTime: false,
        priorityScore: 85,
        priorityReason: 'Due soon',
        priorityEscalation: 'locked',
        priorityEscalatedNotifiedAt: '2026-05-09T12:00:00.000Z',
        pinned: true,
        sortOrder: 3,
        dueSoonNotifiedAt: '2026-05-09T12:00:00.000Z',
        overdueNotifiedAt: '2026-05-10T17:00:00.000Z',
        recurrence: {
          type: 'cron',
          expression: '0 9 10 * *',
          timezone: 'America/New_York',
          autoDefer: true,
          leadDays: 5,
        },
        checklists: [
          {
            id: 'cl-1',
            title: 'Monthly steps',
            items: [
              { id: 'item-1', text: 'Inspect filter', checked: true, declined: false, due: null },
              { id: 'item-2', text: 'Replace filter', checked: true, declined: false, due: null },
            ],
          },
        ],
        updatedAt: '2026-05-09T12:00:00.000Z',
      });
      const now = new Date('2026-05-10T15:00:00.000Z');

      const plan = planCardCompletion(existing, now, 'America/New_York');

      expect(plan.recurringReset).toBe(true);
      expect(plan.nowIso).toBe('2026-05-10T15:00:00.000Z');
      expect(plan.nextCard.status).toBe('todo');
      expect(plan.nextCard.due).not.toBe(existing.due);
      expect(plan.nextCard.due?.startsWith('2026-06-10')).toBe(true);
      expect(plan.nextCard.checklists[0]?.items.every((item) => !item.checked)).toBe(true);
      expect(plan.nextCard.priorityScore).toBeNull();
      expect(plan.nextCard.priorityReason).toBeNull();
      expect(plan.nextCard.priorityEscalation).toBe('auto');
      expect(plan.nextCard.priorityEscalatedNotifiedAt).toBeNull();
      expect(plan.nextCard.pinned).toBe(false);
      expect(plan.nextCard.sortOrder).toBeNull();
      expect(plan.nextCard.nextActionAt).not.toBeNull();
      expect(plan.nextCard.nextActionReason).toBe('deferred');
      expect(plan.nextCard.deferUntil).toBe(plan.nextCard.nextActionAt);
      expect(plan.nextCard.dueSoonNotifiedAt).toBeNull();
      expect(plan.nextCard.overdueNotifiedAt).toBeNull();
      expect(plan.nextCard.lastCompletedAt).toBe(plan.nowIso);
      expect(plan.nextCard.enteredStatusAt).toBe(plan.nowIso);
    });

    it('maps invalid recurrence rule errors to AppError(400, INVALID_RECURRENCE)', () => {
      const existing = makeCard({
        id: 'card-bad-cron',
        due: '2026-05-10T16:00:00.000Z',
        recurrence: {
          type: 'cron',
          expression: 'not a valid cron expression',
          timezone: 'America/New_York',
        },
      });

      let thrown: unknown;
      try {
        planCardCompletion(existing, new Date('2026-05-10T15:00:00.000Z'), 'America/New_York');
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(AppError);
      expect((thrown as AppError).statusCode).toBe(400);
      expect((thrown as AppError).code).toBe('INVALID_RECURRENCE');
    });
  });

  describe('computeCompletionDiff', () => {
    it('computes the 11-field diff for non-recurring completions and excludes recurring-only fields', () => {
      const waitingOn = {
        person: 'Sam Rivera',
        reason: 'Confirmation',
        since: '2026-05-01T12:00:00.000Z',
      };
      const existing = makeCard({
        id: 'card-diff-non-recurring',
        status: 'todo',
        pinned: true,
        priorityScore: 70,
        due: '2026-05-05T12:00:00.000Z',
        waitingOn,
      });
      const plan = planCardCompletion(existing, new Date('2026-05-03T12:00:00.000Z'), 'UTC');

      const diff = computeCompletionDiff(plan);

      expect(diff).toEqual({
        status: { from: 'todo', to: 'done' },
        pinned: { from: true, to: false },
        waitingOn: { from: waitingOn, to: null },
        lastCompletedAt: { from: null, to: '2026-05-03T12:00:00.000Z' },
      });
      expect(diff.due).toBeUndefined();
      expect(diff.priorityScore).toBeUndefined();
      expect(diff.checklists).toBeUndefined();
    });

    it('computes the 16-field diff for recurring completions including checklists and priority fields', () => {
      const existing = makeCard({
        id: 'card-diff-recurring',
        status: 'doing',
        due: '2026-05-10T16:00:00.000Z',
        priorityScore: 90,
        priorityReason: 'Urgent',
        priorityEscalation: 'locked',
        recurrence: {
          type: 'interval_after_completion',
          every: 1,
          unit: 'weeks',
          timezone: 'UTC',
        },
        checklists: [
          {
            id: 'cl-1',
            title: 'Weekly',
            items: [{ id: 'i-1', text: 'Run backup', checked: true, declined: false, due: null }],
          },
        ],
      });
      const plan = planCardCompletion(existing, new Date('2026-05-10T12:00:00.000Z'), 'UTC');

      const diff = computeCompletionDiff(plan);

      expect(diff.status).toEqual({ from: 'doing', to: 'todo' });
      expect(diff.due).toEqual({ from: existing.due, to: plan.nextCard.due });
      expect(diff.priorityScore).toEqual({ from: 90, to: null });
      expect(diff.priorityReason).toEqual({ from: 'Urgent', to: null });
      expect(diff.priorityEscalation).toEqual({ from: 'locked', to: 'auto' });
      expect(diff.checklists).toEqual({
        from: existing.checklists,
        to: plan.nextCard.checklists,
      });
      expect(diff.lastCompletedAt).toEqual({ from: null, to: plan.nowIso });
    });

    it('always includes diff.due on recurring resets even when due is unchanged', () => {
      const unchangedDue = '2026-05-10T16:00:00.000Z';
      const existing = makeCard({
        id: 'card-diff-same-due',
        status: 'todo',
        due: unchangedDue,
      });
      const nextCard = makeCard({
        id: 'card-diff-same-due',
        status: 'todo',
        due: unchangedDue,
        lastCompletedAt: '2026-05-10T12:00:00.000Z',
      });

      const diff = computeCompletionDiff({
        existing,
        nextCard,
        recurringReset: true,
      });

      expect(diff.due).toEqual({ from: unchangedDue, to: unchangedDue });
      expect(diff.lastCompletedAt).toEqual({ from: null, to: '2026-05-10T12:00:00.000Z' });
    });
  });
});
