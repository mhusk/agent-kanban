import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import {
  WeeklyAnalyticsQuerySchema,
  buildMondayWeekBuckets,
  classifyStaleCard,
  computeWeeklyAnalytics,
  resolveAnalyticsWeekKey,
  type AnalyticsActivityInput,
  type AnalyticsCardInput,
  type StaleThresholds,
} from '../index.js';

const NY = 'America/New_York';
const NOW = new Date('2026-03-11T15:00:00.000Z');
const THRESHOLDS: StaleThresholds = {
  doingStaleDays: 3,
  blockedNoFollowUpStaleDays: 3,
  blockedStaleDays: 5,
  todoStaleDays: 14,
};

function daysBefore(days: number, extraMs = 0): string {
  return new Date(NOW.getTime() - days * 86_400_000 - extraMs).toISOString();
}

function card(
  partial: Partial<AnalyticsCardInput> & Pick<AnalyticsCardInput, 'id' | 'title' | 'status'>,
): AnalyticsCardInput {
  return {
    tags: [],
    assignedUserIds: ['user-alex'],
    archived: false,
    recurrence: null,
    deferUntil: null,
    followUpAt: null,
    due: null,
    dueHasTime: false,
    enteredStatusAt: daysBefore(1),
    lastTouchedAt: daysBefore(1),
    ...partial,
  };
}

function activity(
  partial: Partial<AnalyticsActivityInput> &
    Pick<AnalyticsActivityInput, 'id' | 'cardId' | 'action' | 'createdAt'>,
): AnalyticsActivityInput {
  return {
    actorId: 'user-alex',
    diff: {},
    ...partial,
  };
}

function analytics(overrides: Partial<Parameters<typeof computeWeeklyAnalytics>[0]> = {}) {
  return computeWeeklyAnalytics({
    now: NOW,
    timezone: NY,
    weeks: 8,
    thresholds: THRESHOLDS,
    cards: [],
    activities: [],
    ...overrides,
  });
}

describe('WeeklyAnalyticsQuerySchema', () => {
  it('applies factory-line defaults and coerces query strings', () => {
    expect(WeeklyAnalyticsQuerySchema.parse({})).toMatchObject({
      weeks: 8,
      doingStaleDays: 3,
      blockedNoFollowUpStaleDays: 3,
      blockedStaleDays: 5,
      todoStaleDays: 14,
    });
    expect(WeeklyAnalyticsQuerySchema.parse({ weeks: '4', doingStaleDays: '9' })).toMatchObject({
      weeks: 4,
      doingStaleDays: 9,
    });
    expect(
      WeeklyAnalyticsQuerySchema.parse({ weekStart: '2026-03-09', assignedTo: 'me' }),
    ).toMatchObject({
      weekStart: '2026-03-09',
      assignedTo: 'me',
    });
  });

  it('rejects weeks outside 1..26 and a weekStart that is not a Monday', () => {
    expect(() => WeeklyAnalyticsQuerySchema.parse({ weeks: 0 })).toThrow();
    expect(() => WeeklyAnalyticsQuerySchema.parse({ weeks: 27 })).toThrow();
    expect(() => WeeklyAnalyticsQuerySchema.parse({ weekStart: '2026-03-11' })).toThrow();
    expect(() => WeeklyAnalyticsQuerySchema.parse({ todoStaleDays: 366 })).toThrow();
  });
});

describe('Monday week buckets across DST', () => {
  it('anchors the current week to Monday and keeps spring-forward Sunday in the prior week', () => {
    const buckets = buildMondayWeekBuckets(NOW, NY, 2);
    expect(buckets.map((bucket) => bucket.weekStart)).toEqual(['2026-03-02', '2026-03-09']);
    expect(buckets[0]?.weekEnd).toBe('2026-03-08');
    expect(buckets[0]?.label).toBe('Mar 2');
    expect(resolveAnalyticsWeekKey('2026-03-09T03:30:00.000Z', NY)).toBe('2026-03-02');
    expect(resolveAnalyticsWeekKey('2026-03-09T04:30:00.000Z', NY)).toBe('2026-03-09');
  });

  it('keeps both fall-back hours on Sunday inside the Monday week that contains them', () => {
    const fallNow = new Date('2026-11-04T16:00:00.000Z');
    const buckets = buildMondayWeekBuckets(fallNow, NY, 2);
    expect(buckets.map((bucket) => bucket.weekStart)).toEqual(['2026-10-26', '2026-11-02']);
    expect(resolveAnalyticsWeekKey('2026-11-01T05:30:00.000Z', NY)).toBe('2026-10-26');
    expect(resolveAnalyticsWeekKey('2026-11-01T06:30:00.000Z', NY)).toBe('2026-10-26');
    expect(resolveAnalyticsWeekKey('2026-11-02T05:00:00.000Z', NY)).toBe('2026-11-02');
    expect(DateTime.fromISO('2026-11-02T05:00:00.000Z').setZone(NY).weekday).toBe(1);
  });

  it('builds UTC weeks without shifting the Monday date', () => {
    const buckets = buildMondayWeekBuckets(new Date('2026-03-11T02:00:00.000Z'), 'UTC', 1);
    expect(buckets[0]?.weekStart).toBe('2026-03-09');
    expect(buckets[0]?.weekEnd).toBe('2026-03-15');
  });
});

describe('computeWeeklyAnalytics', () => {
  it('counts recurring completions separately and dedupes one-off toggles inside a week', () => {
    const oneOff = card({ id: 'card-once', title: 'Paint the fence', status: 'done' });
    const recurring = card({
      id: 'card-repeat',
      title: 'Take out recycling',
      status: 'todo',
      recurrence: { type: 'interval_after_completion', every: 7, unit: 'days' },
    });
    const result = analytics({
      cards: [oneOff, recurring],
      activities: [
        activity({
          id: 'act-once-a',
          cardId: oneOff.id,
          action: 'card.completed',
          createdAt: '2026-03-10T15:00:00.000Z',
        }),
        activity({
          id: 'act-once-b',
          cardId: oneOff.id,
          action: 'card.status_changed',
          createdAt: '2026-03-11T15:00:00.000Z',
          diff: { status: { from: 'todo', to: 'done' } },
        }),
        activity({
          id: 'act-repeat-a',
          cardId: recurring.id,
          action: 'card.completed',
          createdAt: '2026-03-09T16:00:00.000Z',
        }),
        activity({
          id: 'act-repeat-b',
          cardId: recurring.id,
          action: 'card.completed',
          createdAt: '2026-03-11T16:00:00.000Z',
        }),
        activity({
          id: 'act-created',
          cardId: oneOff.id,
          action: 'card.created',
          createdAt: '2026-03-09T12:00:00.000Z',
        }),
      ],
    });

    const current = result.trend.find((bucket) => bucket.weekStart === '2026-03-09');
    expect(current).toMatchObject({
      created: 1,
      oneOffCompleted: 1,
      recurringCompleted: 2,
      totalCompleted: 3,
      netDelta: -2,
    });
    expect(
      result.completedCards.map((entry) => [entry.id, entry.occurrenceCount, entry.recurring]),
    ).toEqual([
      ['card-repeat', 2, true],
      ['card-once', 1, false],
    ]);
  });

  it('counts a one-off completion again in a later week and ignores a done-to-done diff', () => {
    const oneOff = card({ id: 'card-toggle', title: 'Mend the gate', status: 'done' });
    const result = analytics({
      weeks: 2,
      cards: [oneOff],
      activities: [
        activity({
          id: 'act-old',
          cardId: oneOff.id,
          action: 'card.updated',
          createdAt: '2026-03-04T15:00:00.000Z',
          diff: { status: { from: 'doing', to: 'done' } },
        }),
        activity({
          id: 'act-same',
          cardId: oneOff.id,
          action: 'card.updated',
          createdAt: '2026-03-05T15:00:00.000Z',
          diff: { status: { from: 'done', to: 'done' } },
        }),
        activity({
          id: 'act-new',
          cardId: oneOff.id,
          action: 'card.completed',
          createdAt: '2026-03-10T15:00:00.000Z',
        }),
      ],
    });
    expect(result.trend.map((bucket) => [bucket.weekStart, bucket.oneOffCompleted])).toEqual([
      ['2026-03-02', 1],
      ['2026-03-09', 1],
    ]);
  });

  it('includes an archived card in week history and keeps it out of WIP', () => {
    const archived = card({
      id: 'card-archived',
      title: 'Old filter change',
      status: 'done',
      archived: true,
    });
    const result = analytics({
      cards: [archived],
      activities: [
        activity({
          id: 'act-archived',
          cardId: archived.id,
          action: 'card.completed',
          createdAt: '2026-03-10T15:00:00.000Z',
        }),
      ],
    });
    expect(result.completedCards.map((entry) => entry.id)).toEqual(['card-archived']);
    expect(result.wip.todo.count).toBe(0);
    expect(result.wip.doing.count).toBe(0);
    expect(result.wip.blocked.count).toBe(0);
  });

  it('classifies stale cards, excludes snoozes and future follow-ups, and sorts by urgency', () => {
    const doing = card({
      id: 'card-doing',
      title: 'Fix the leak',
      status: 'doing',
      enteredStatusAt: daysBefore(4),
      lastTouchedAt: daysBefore(4),
    });
    const doingFresh = card({
      id: 'card-doing-fresh',
      title: 'Fresh doing',
      status: 'doing',
      enteredStatusAt: daysBefore(3),
    });
    const blockedNoFollowUp = card({
      id: 'card-blocked-open',
      title: 'Wait on part',
      status: 'blocked',
      enteredStatusAt: daysBefore(4),
      followUpAt: null,
    });
    const blockedFuture = card({
      id: 'card-blocked-future',
      title: 'Check back later',
      status: 'blocked',
      enteredStatusAt: daysBefore(10),
      nextActionAt: daysBefore(-2),
      nextActionReason: 'follow_up',
      followUpAt: daysBefore(-2),
    });
    const blockedAged = card({
      id: 'card-blocked-aged',
      title: 'Stuck repair',
      status: 'blocked',
      enteredStatusAt: daysBefore(6),
      nextActionAt: daysBefore(1),
      nextActionReason: 'follow_up',
      followUpAt: daysBefore(1),
    });
    const todoUntouched = card({
      id: 'card-todo-old',
      title: 'Sort the attic',
      status: 'todo',
      enteredStatusAt: daysBefore(20),
      lastTouchedAt: daysBefore(15),
    });
    const todoTouched = card({
      id: 'card-todo-touched',
      title: 'Rescored attic',
      status: 'todo',
      enteredStatusAt: daysBefore(20),
      lastTouchedAt: daysBefore(1),
    });
    const snoozed = card({
      id: 'card-snoozed',
      title: 'Snoozed leak',
      status: 'doing',
      enteredStatusAt: daysBefore(10),
      deferUntil: daysBefore(-1),
    });
    const overdue = card({
      id: 'card-overdue',
      title: 'Pay the bill',
      status: 'todo',
      due: '2026-03-10',
      enteredStatusAt: daysBefore(1),
      lastTouchedAt: daysBefore(1),
    });

    expect(classifyStaleCard(doing, NOW, THRESHOLDS)).toBe('doing_aged');
    expect(classifyStaleCard(doingFresh, NOW, THRESHOLDS)).toBeNull();
    expect(classifyStaleCard(blockedNoFollowUp, NOW, THRESHOLDS)).toBe('blocked_no_follow_up');
    expect(classifyStaleCard(blockedFuture, NOW, THRESHOLDS)).toBeNull();
    expect(classifyStaleCard(blockedAged, NOW, THRESHOLDS)).toBe('blocked_aged');
    expect(classifyStaleCard(todoUntouched, NOW, THRESHOLDS)).toBe('todo_untouched');
    expect(classifyStaleCard(todoTouched, NOW, THRESHOLDS)).toBeNull();
    expect(classifyStaleCard(snoozed, NOW, THRESHOLDS)).toBeNull();

    const olderDoing = card({
      id: 'card-doing-older',
      title: 'Older leak',
      status: 'doing',
      enteredStatusAt: daysBefore(9),
    });
    const result = analytics({
      cards: [
        todoUntouched,
        blockedAged,
        doing,
        olderDoing,
        blockedNoFollowUp,
        blockedFuture,
        snoozed,
        todoTouched,
        doingFresh,
        overdue,
      ],
    });

    expect(result.staleCards.map((entry) => entry.id)).toEqual([
      'card-doing-older',
      'card-doing',
      'card-blocked-aged',
      'card-blocked-open',
      'card-todo-old',
    ]);
    expect(result.wip.doing.count).toBe(3);
    expect(result.wip.blocked.count).toBe(3);
    expect(result.wip.todo.count).toBe(3);
    expect(result.wip.snoozed).toBe(1);
    expect(result.wip.overdue).toBe(1);
    expect(result.wip.doing.oldestAgeDays).toBeGreaterThan(result.wip.doing.avgAgeDays ?? 0);
  });

  it('filters WIP by assignee and activity by assignee or unassigned actor', () => {
    const alex = card({
      id: 'card-alex',
      title: 'Alex task',
      status: 'todo',
      assignedUserIds: ['user-alex'],
    });
    const sam = card({
      id: 'card-sam',
      title: 'Sam task',
      status: 'doing',
      assignedUserIds: ['user-sam'],
    });
    const open = card({
      id: 'card-open',
      title: 'Unassigned task',
      status: 'todo',
      assignedUserIds: [],
      tags: ['Home'],
    });
    const activities = [
      activity({
        id: 'act-alex-create',
        cardId: open.id,
        actorId: 'user-alex',
        action: 'card.created',
        createdAt: '2026-03-10T12:00:00.000Z',
      }),
      activity({
        id: 'act-sam-create',
        cardId: open.id,
        actorId: 'user-sam',
        action: 'card.created',
        createdAt: '2026-03-10T13:00:00.000Z',
      }),
      activity({
        id: 'act-sam-card',
        cardId: sam.id,
        actorId: 'user-alex',
        action: 'card.created',
        createdAt: '2026-03-10T14:00:00.000Z',
      }),
    ];
    const byPerson = analytics({
      assignedToUserId: 'user-alex',
      cards: [alex, sam, open],
      activities,
    });
    expect(byPerson.wip.todo.count).toBe(1);
    expect(byPerson.wip.doing.count).toBe(0);
    expect(byPerson.trend.find((bucket) => bucket.weekStart === '2026-03-09')?.created).toBe(1);

    const byPersonAndTag = analytics({
      assignedToUserId: 'user-alex',
      tag: 'HOME',
      cards: [alex, sam, open],
      activities,
    });
    expect(byPersonAndTag.filters).toEqual({ assignedTo: 'user-alex', tag: 'home' });
    expect(byPersonAndTag.wip.todo.count).toBe(0);
    expect(byPersonAndTag.trend.find((bucket) => bucket.weekStart === '2026-03-09')?.created).toBe(
      1,
    );
  });

  it('rejects a Monday that is outside the requested window', () => {
    expect(() => analytics({ weeks: 1, weekStart: '2026-03-02' })).toThrow(
      /outside the requested window/,
    );
  });
});
