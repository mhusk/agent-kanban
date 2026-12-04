import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CardStatus,
  StaleCardSummary,
  WeeklyAnalyticsResponse,
  WipColumnSummary,
} from '@agent-kanban/shared';
import { useLocation, useNavigate } from 'react-router-dom';
import { Select } from '../components/Select.js';
import { useToast } from '../components/ToastProvider.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import {
  bulkUpdateCards,
  createIdempotencyKey,
  fetchHouseholdUsers,
  fetchTags,
  fetchWeeklyAnalytics,
  isApiError,
} from '../lib/api.js';
import {
  buildChartBars,
  doneSummary,
  formatNetDelta,
  staleReasonLabel,
  staleTriagePlan,
  type StaleTriageAction,
} from '../lib/analyticsUi.js';
import { useAppAuth } from '../lib/auth.js';
import { buildSnoozePresets } from '../lib/scheduleUi.js';

const MOVE_OPTIONS: readonly {
  id: Extract<CardStatus, 'todo' | 'doing' | 'blocked'>;
  label: string;
}[] = [
  { id: 'todo', label: 'To-Do' },
  { id: 'doing', label: 'Doing' },
  { id: 'blocked', label: 'Blocked' },
];

function formatDays(value: number | null): string {
  if (value === null) {
    return '—';
  }
  return Number.isInteger(value) ? `${value}d` : `${value.toFixed(1)}d`;
}

function errorMessage(error: unknown): string {
  if (isApiError(error) || error instanceof Error) {
    return error.message;
  }
  return 'Unable to update the card.';
}

export function AnalyticsPage({
  embedded = false,
  onClose,
}: {
  embedded?: boolean;
  onClose?: () => void;
}) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const showToast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const [assignedTo, setAssignedTo] = useState('');
  const [tag, setTag] = useState('');
  const [weekStart, setWeekStart] = useState<string | null>(null);
  const [hideRecurring, setHideRecurring] = useState(false);
  const [snoozeCardId, setSnoozeCardId] = useState<string | null>(null);
  const [pendingCardId, setPendingCardId] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });
  const tagsQuery = useQuery({
    queryKey: ['tags'],
    queryFn: ({ signal }) => fetchTags(getAccessToken, signal),
    staleTime: 30_000,
  });
  const analyticsQuery = useQuery({
    queryKey: ['analytics', 'weekly', { assignedTo, tag, weekStart }],
    queryFn: ({ signal }) =>
      fetchWeeklyAnalytics(
        getAccessToken,
        {
          weeks: 8,
          ...(assignedTo.length > 0 ? { assignedTo } : {}),
          ...(tag.length > 0 ? { tag } : {}),
          ...(weekStart ? { weekStart } : {}),
        },
        signal,
      ),
  });

  const report = analyticsQuery.data;
  const selected =
    report?.trend.find((bucket) => bucket.weekStart === report.selectedWeekStart) ?? null;

  const openCard = (cardId: string) => {
    navigate(
      { pathname: `/cards/${cardId}`, search: location.search },
      embedded ? { state: { backgroundLocation: location } } : undefined,
    );
  };

  const applyTriage = async (card: StaleCardSummary, action: StaleTriageAction) => {
    const plan = staleTriagePlan(card, action);
    setPendingCardId(card.id);
    try {
      await bulkUpdateCards(
        getAccessToken,
        { updates: plan.updates },
        createIdempotencyKey('analytics-triage'),
      );
      await invalidateCardsAndTags(queryClient);
      setSnoozeCardId(null);
      showToast({
        message: plan.message,
        undo: async () => {
          await bulkUpdateCards(
            getAccessToken,
            { updates: plan.undo },
            createIdempotencyKey('analytics-undo'),
          );
          await invalidateCardsAndTags(queryClient);
        },
      });
    } catch (error) {
      showToast({ message: errorMessage(error) });
    } finally {
      setPendingCardId(null);
    }
  };

  return (
    <section className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1
          id={embedded ? 'analytics-dialog-title' : 'main-content'}
          tabIndex={-1}
          className="text-2xl font-semibold tracking-tight"
        >
          Analytics
        </h1>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 shrink-0 rounded-xl border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            Close
          </button>
        ) : null}
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Select
          aria-label="Person"
          value={assignedTo}
          onChange={(event) => setAssignedTo(event.target.value)}
        >
          <option value="">Everyone</option>
          <option value="me">Me</option>
          {(usersQuery.data ?? []).map((user) => (
            <option key={user.id} value={user.id}>
              {user.displayName}
            </option>
          ))}
        </Select>
        <Select aria-label="Tag" value={tag} onChange={(event) => setTag(event.target.value)}>
          <option value="">All tags</option>
          {(tagsQuery.data ?? []).map((summary) => (
            <option key={summary.tag} value={summary.tag}>
              {summary.tag}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Week"
          value={report?.selectedWeekStart ?? ''}
          onChange={(event) => setWeekStart(event.target.value)}
          disabled={!report}
        >
          {(report?.trend ?? []).map((bucket) => (
            <option key={bucket.weekStart} value={bucket.weekStart}>
              {bucket.label}
            </option>
          ))}
        </Select>
        <button
          type="button"
          aria-pressed={hideRecurring}
          onClick={() => setHideRecurring((current) => !current)}
          className={`min-h-11 rounded-xl border px-3 text-sm font-medium ${
            hideRecurring
              ? 'border-sky-700 bg-sky-700 text-white'
              : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
          }`}
        >
          Hide recurring
        </button>
      </div>

      {analyticsQuery.isLoading ? (
        <p className="text-sm text-slate-600">Loading analytics…</p>
      ) : null}
      {analyticsQuery.isError ? (
        <p className="text-sm text-red-700" role="alert">
          Unable to load analytics.
        </p>
      ) : null}

      {report && selected ? (
        <>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Kpi label="Selected week" value={doneSummary(selected, hideRecurring)} />
            <Kpi label="Net backlog" value={formatNetDelta(selected.netDelta)} />
            <Kpi
              label="Active WIP"
              value={`${report.wip.todo.count} to-do · ${report.wip.doing.count} doing · ${report.wip.blocked.count} blocked`}
              detail={`${report.wip.snoozed} snoozed`}
            />
            <Kpi label="Stale cards" value={String(report.staleCards.length)} />
          </div>

          <WeeklyChart report={report} hideRecurring={hideRecurring} onSelectWeek={setWeekStart} />

          <WipStrip report={report} />

          <section className="space-y-2" aria-label="Stale cards">
            <h2 className="text-sm font-semibold text-slate-900">Stale cards</h2>
            {report.staleCards.length === 0 ? (
              <p className="text-sm text-slate-600">No stale cards.</p>
            ) : (
              <ul className="space-y-2">
                {report.staleCards.map((card) => (
                  <li key={card.id} className="rounded-2xl border border-slate-200 bg-white p-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openCard(card.id)}
                        className="min-h-11 min-w-0 flex-1 truncate text-left text-sm font-medium text-slate-900 hover:underline"
                      >
                        {card.title}
                      </button>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-950">
                        {staleReasonLabel(card.staleReason, report.thresholds)}
                      </span>
                      <span className="text-xs text-slate-500 tabular-nums">
                        {formatDays(card.ageDays)}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        aria-expanded={snoozeCardId === card.id}
                        disabled={pendingCardId === card.id}
                        onClick={() =>
                          setSnoozeCardId((current) => (current === card.id ? null : card.id))
                        }
                        className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-60"
                      >
                        Snooze
                      </button>
                      <Select
                        aria-label={`Move ${card.title}`}
                        value=""
                        disabled={pendingCardId === card.id}
                        wrapperClassName="w-36"
                        onChange={(event) => {
                          const status = event.target.value;
                          if (status === 'todo' || status === 'doing' || status === 'blocked') {
                            void applyTriage(card, { type: 'move', status });
                          }
                        }}
                      >
                        <option value="">Move</option>
                        {MOVE_OPTIONS.map((option) => (
                          <option
                            key={option.id}
                            value={option.id}
                            disabled={option.id === card.status}
                          >
                            {option.label}
                          </option>
                        ))}
                      </Select>
                      <button
                        type="button"
                        disabled={pendingCardId === card.id}
                        onClick={() => void applyTriage(card, { type: 'archive' })}
                        className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-60"
                      >
                        Archive
                      </button>
                    </div>
                    {snoozeCardId === card.id ? (
                      <div
                        className="mt-2 flex flex-wrap gap-2"
                        role="group"
                        aria-label={`Snooze ${card.title}`}
                      >
                        {buildSnoozePresets().map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            disabled={pendingCardId === card.id}
                            onClick={() =>
                              void applyTriage(card, {
                                type: 'snooze',
                                deferUntil: preset.deferUntil,
                              })
                            }
                            className="min-h-11 rounded-xl bg-slate-900 px-3 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-60"
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-2" aria-label="Completed cards">
            <h2 className="text-sm font-semibold text-slate-900">Completed {selected.label}</h2>
            {report.completedCards.length === 0 ? (
              <p className="text-sm text-slate-600">No cards completed this week.</p>
            ) : (
              <ul className="divide-y divide-slate-200 overflow-hidden rounded-2xl border border-slate-200 bg-white">
                {report.completedCards
                  .filter((card) => !hideRecurring || !card.recurring)
                  .map((card) => (
                    <li key={card.id}>
                      <button
                        type="button"
                        onClick={() => openCard(card.id)}
                        className="flex min-h-11 w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-sm hover:bg-slate-50"
                      >
                        <span className="min-w-0 flex-1 truncate font-medium text-slate-900">
                          {card.title}
                        </span>
                        {card.recurring ? (
                          <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-950">
                            Recurring · {card.occurrenceCount}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  ))}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </section>
  );
}

function Kpi({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="min-w-0 rounded-2xl border border-slate-200 bg-white p-3">
      <p className="text-xs font-medium text-slate-500">{label}</p>
      <p className="mt-1 text-sm font-semibold break-words text-slate-900">{value}</p>
      {detail ? <p className="mt-1 text-xs text-slate-600">{detail}</p> : null}
    </div>
  );
}

function WeeklyChart({
  report,
  hideRecurring,
  onSelectWeek,
}: {
  report: WeeklyAnalyticsResponse;
  hideRecurring: boolean;
  onSelectWeek: (weekStart: string) => void;
}) {
  const bars = buildChartBars(report.trend, report.selectedWeekStart, hideRecurring);
  return (
    <section className="space-y-2" aria-label="Weekly throughput">
      <div className="flex flex-wrap gap-3 text-xs text-slate-600">
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-sm bg-sky-700" /> One-off
        </span>
        {hideRecurring ? null : (
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm bg-amber-500" /> Recurring
          </span>
        )}
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-sm bg-slate-300" /> Created
        </span>
      </div>
      <div className="grid grid-cols-4 gap-1 sm:grid-cols-8">
        {bars.map((bar) => (
          <button
            key={bar.weekStart}
            type="button"
            aria-pressed={bar.selected}
            aria-label={`${bar.label}: ${doneSummary(bar, hideRecurring)}, ${bar.created} created`}
            onClick={() => onSelectWeek(bar.weekStart)}
            className={`flex min-h-11 min-w-0 flex-col items-center justify-end rounded-xl px-1 py-2 ${
              bar.selected ? 'bg-sky-50 ring-2 ring-sky-700' : 'hover:bg-slate-100'
            }`}
          >
            <svg viewBox="0 0 36 96" className="h-24 w-full max-w-9" aria-hidden="true">
              <rect
                x="1"
                y={96 - bar.createdHeight}
                width="14"
                height={Math.max(bar.createdHeight, 0)}
                className="fill-slate-300"
              />
              <rect
                x="20"
                y={96 - bar.oneOffHeight - bar.recurringHeight}
                width="14"
                height={Math.max(bar.recurringHeight, 0)}
                className="fill-amber-500"
              />
              <rect
                x="20"
                y={96 - bar.oneOffHeight}
                width="14"
                height={Math.max(bar.oneOffHeight, 0)}
                className="fill-sky-700"
              />
            </svg>
            <span className="mt-1 truncate text-[11px] font-medium text-slate-700">
              {bar.label}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function WipStrip({ report }: { report: WeeklyAnalyticsResponse }) {
  return (
    <section
      aria-label="Line health"
      className="grid grid-cols-2 gap-2 rounded-2xl border border-slate-200 bg-white p-3 sm:grid-cols-3 lg:grid-cols-6"
    >
      <ColumnStat label="To-Do" column={report.wip.todo} />
      <ColumnStat label="Doing" column={report.wip.doing} />
      <ColumnStat label="Blocked" column={report.wip.blocked} />
      <CountStat label="Snoozed" value={report.wip.snoozed} />
      <CountStat label="Overdue" value={report.wip.overdue} />
      <CountStat label="Due soon" value={report.wip.dueSoon} />
    </section>
  );
}

function ColumnStat({ label, column }: { label: string; column: WipColumnSummary }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="text-lg font-semibold tabular-nums text-slate-900">{column.count}</p>
      <p className="text-xs text-slate-600">
        {column.count === 0
          ? 'No cards'
          : `avg ${formatDays(column.avgAgeDays)} · oldest ${formatDays(column.oldestAgeDays)}`}
      </p>
    </div>
  );
}

function CountStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="text-lg font-semibold tabular-nums text-slate-900">{value}</p>
    </div>
  );
}
