import type {
  BulkCardUpdateItem,
  CardStatus,
  StaleCardSummary,
  StaleReason,
  StaleThresholds,
  WeeklyTrendBucket,
} from '@agent-kanban/shared';

export type AnalyticsEntryMode = 'dialog' | 'page';
export type AnalyticsHeaderKind = 'text' | 'icon';

export function analyticsEntryMode(input: {
  isDesktop: boolean;
  view: 'board' | 'list';
}): AnalyticsEntryMode {
  return input.isDesktop && input.view === 'board' ? 'dialog' : 'page';
}

export function analyticsHeaderKind(input: {
  isDesktop: boolean;
  view: 'board' | 'list';
}): AnalyticsHeaderKind {
  return analyticsEntryMode(input) === 'dialog' ? 'text' : 'icon';
}

export interface ChartBarModel {
  weekStart: string;
  label: string;
  created: number;
  oneOffCompleted: number;
  recurringCompleted: number;
  totalCompleted: number;
  netDelta: number;
  selected: boolean;
  createdHeight: number;
  oneOffHeight: number;
  recurringHeight: number;
}

const CHART_HEIGHT = 96;

export function visibleCompleted(bucket: WeeklyTrendBucket, hideRecurring: boolean): number {
  return hideRecurring ? bucket.oneOffCompleted : bucket.totalCompleted;
}

export function doneSummary(
  bucket: Pick<WeeklyTrendBucket, 'oneOffCompleted' | 'recurringCompleted' | 'totalCompleted'>,
  hideRecurring: boolean,
): string {
  if (hideRecurring) {
    return `${bucket.oneOffCompleted} done · ${bucket.oneOffCompleted} one-off`;
  }
  return `${bucket.totalCompleted} done · ${bucket.oneOffCompleted} one-off · ${bucket.recurringCompleted} recurring`;
}

export function formatNetDelta(value: number): string {
  if (value > 0) {
    return `+${value}`;
  }
  return String(value);
}

export function buildChartBars(
  trend: readonly WeeklyTrendBucket[],
  selectedWeekStart: string,
  hideRecurring: boolean,
): ChartBarModel[] {
  const max = Math.max(
    1,
    ...trend.map((bucket) => Math.max(bucket.created, visibleCompleted(bucket, hideRecurring))),
  );
  return trend.map((bucket) => ({
    weekStart: bucket.weekStart,
    label: bucket.label,
    created: bucket.created,
    oneOffCompleted: bucket.oneOffCompleted,
    recurringCompleted: bucket.recurringCompleted,
    totalCompleted: bucket.totalCompleted,
    netDelta: bucket.netDelta,
    selected: bucket.weekStart === selectedWeekStart,
    createdHeight: (bucket.created / max) * CHART_HEIGHT,
    oneOffHeight: (bucket.oneOffCompleted / max) * CHART_HEIGHT,
    recurringHeight: hideRecurring ? 0 : (bucket.recurringCompleted / max) * CHART_HEIGHT,
  }));
}

export function staleReasonLabel(reason: StaleReason, thresholds: StaleThresholds): string {
  switch (reason) {
    case 'doing_aged':
      return `Doing > ${thresholds.doingStaleDays}d`;
    case 'blocked_no_follow_up':
      return 'Blocked (no follow-up)';
    case 'blocked_aged':
      return `Blocked > ${thresholds.blockedStaleDays}d`;
    case 'todo_untouched':
      return `To-Do > ${thresholds.todoStaleDays}d`;
    default: {
      const neverReason: never = reason;
      return neverReason;
    }
  }
}

export type StaleTriageAction =
  | { type: 'snooze'; deferUntil: string }
  | { type: 'move'; status: Extract<CardStatus, 'todo' | 'doing' | 'blocked'> }
  | { type: 'archive' };

export function staleTriagePlan(
  card: StaleCardSummary,
  action: StaleTriageAction,
): { updates: BulkCardUpdateItem[]; undo: BulkCardUpdateItem[]; message: string } {
  switch (action.type) {
    case 'snooze':
      return {
        updates: [
          { cardId: card.id, nextActionAt: action.deferUntil, nextActionReason: 'deferred' },
        ],
        undo: [{ cardId: card.id, nextActionAt: null, nextActionReason: null }],
        message: `Snoozed "${card.title}".`,
      };
    case 'move':
      return {
        updates: [{ cardId: card.id, status: action.status }],
        undo: [{ cardId: card.id, status: card.status, enteredStatusAt: card.enteredStatusAt }],
        message: `Moved "${card.title}".`,
      };
    case 'archive':
      return {
        updates: [{ cardId: card.id, archived: true }],
        undo: [{ cardId: card.id, archived: false }],
        message: `Archived "${card.title}".`,
      };
    default: {
      const neverAction: never = action;
      return neverAction;
    }
  }
}
