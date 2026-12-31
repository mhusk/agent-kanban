/**
 * @vitest-environment happy-dom
 */
import { CardSchema, type Card } from '@agent-kanban/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScheduleDialog } from '../components/ScheduleDialog.js';
import { ListCursorProvider } from '../hooks/useListKeyboardNav.js';
import {
  fetchHouseholdUsers,
  fetchRecurringSchedule,
  type RecurringSchedule,
  type RecurringScheduleEntry,
} from '../lib/api.js';
import * as scheduleUi from '../lib/scheduleUi.js';
import { SchedulePage } from '../pages/SchedulePage.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('../lib/auth.js', () => ({
  useAppAuth: () => ({
    getAccessToken: async () => 'token',
    mode: 'emulator',
  }),
}));

vi.mock('../lib/api.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/api.js')>('../lib/api.js');
  return {
    ...actual,
    fetchRecurringSchedule: vi.fn(),
    fetchHouseholdUsers: vi.fn(),
  };
});

const GENERATED_AT = '2026-06-01T15:00:00.000Z';
const TIME_ZONE = 'America/New_York';
const MS_PER_DAY = 86_400_000;

function isoAtDayOffset(days: number, hourUtc = 14): string {
  const base = Date.UTC(2026, 5, 1, hourUtc, 0, 0);
  return new Date(base + days * MS_PER_DAY).toISOString();
}

function makeCard(partial: Partial<Card> & Pick<Card, 'id' | 'title'>): Card {
  return CardSchema.parse({
    status: 'todo',
    visibleToUserIds: ['user-alex'],
    priorityScore: 50,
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

function buildLargeSchedule(): RecurringSchedule {
  const recurring: RecurringScheduleEntry[] = [];
  for (let index = 0; index < 20; index += 1) {
    const id = `rec-${String(index + 1).padStart(2, '0')}`;
    const nextOccurrences = Array.from({ length: 60 }, (_, day) => isoAtDayOffset(day));
    const card = makeCard({
      id,
      title: `Daily routine ${String(index + 1).padStart(2, '0')}`,
      due: nextOccurrences[0]!,
      dueHasTime: true,
      recurrence: { type: 'cron', expression: '0 10 * * *' },
    });
    recurring.push({
      card,
      nextOccurrences,
      cadence: 'Every day at 10:00 AM',
      effectiveLeadDays: 0,
    });
  }

  const deferredCards: Card[] = Array.from({ length: 5 }, (_, index) =>
    makeCard({
      id: `snooze-${String(index + 1).padStart(2, '0')}`,
      title: `Snoozed task ${String(index + 1).padStart(2, '0')}`,
      deferUntil: isoAtDayOffset(index + 2, 13),
    }),
  );

  const followUpCards: Card[] = Array.from({ length: 5 }, (_, index) =>
    makeCard({
      id: `follow-${String(index + 1).padStart(2, '0')}`,
      title: `Follow-up task ${String(index + 1).padStart(2, '0')}`,
      status: 'blocked',
      followUpAt: isoAtDayOffset(index + 3, 15),
    }),
  );

  return {
    generatedAt: GENERATED_AT,
    timezone: TIME_ZONE,
    horizonDays: 60,
    recurring,
    deferredCards,
    followUpCards,
    checkBackCards: [],
  };
}

function SchedulePageHarness({ onPathChange }: { onPathChange: (pathname: string) => void }) {
  const location = useLocation();
  onPathChange(location.pathname);
  return (
    <ListCursorProvider>
      <Routes>
        <Route path="/schedule" element={<SchedulePage />} />
        <Route path="/cards/:id" element={<p>Card detail</p>} />
      </Routes>
    </ListCursorProvider>
  );
}

function ScheduleDialogHarness({ onPathChange }: { onPathChange: (pathname: string) => void }) {
  const location = useLocation();
  const [open, setOpen] = useState(true);
  onPathChange(location.pathname);
  return (
    <ListCursorProvider>
      <Routes>
        <Route path="/" element={<p>Board</p>} />
        <Route path="/cards/:id" element={<p>Card detail</p>} />
      </Routes>
      <ScheduleDialog open={open} onClose={() => setOpen(false)} />
    </ListCursorProvider>
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitForRows(host: HTMLElement, minCount: number) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (host.querySelectorAll('[data-schedule-row]').length >= minCount) {
      return;
    }
    await flush();
  }
  throw new Error(
    `Timed out waiting for ${minCount} schedule rows (found ${host.querySelectorAll('[data-schedule-row]').length})`,
  );
}

describe('SchedulePage hover and keyboard performance isolation', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    vi.mocked(fetchRecurringSchedule).mockResolvedValue(buildLargeSchedule());
    vi.mocked(fetchHouseholdUsers).mockResolvedValue([]);
  });

  afterEach(() => {
    host.remove();
    vi.restoreAllMocks();
  });

  it('builds the timeline once on mount with bounded formatters and isolates hover and keyboard updates to <=2 rows', async () => {
    const buildTimelineSpy = vi.spyOn(scheduleUi, 'buildUpcomingTimeline');
    const formatInstantSpy = vi.spyOn(scheduleUi, 'formatScheduleInstant');
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const dtfSpy = vi
      .spyOn(Intl, 'DateTimeFormat')
      .mockImplementation((locales, options) => new OriginalDateTimeFormat(locales, options));
    let currentPath = '/schedule';

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/schedule']}>
            <SchedulePageHarness
              onPathChange={(pathname) => {
                currentPath = pathname;
              }}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await waitForRows(host, 1210);

    const allRows = Array.from(host.querySelectorAll<HTMLElement>('[data-schedule-row]'));
    const primaryRows = Array.from(host.querySelectorAll<HTMLElement>('[data-schedule-primary]'));
    const occurrenceRows = Array.from(
      host.querySelectorAll<HTMLElement>('[data-schedule-occurrence]'),
    );

    expect(allRows.length).toBe(1210);
    expect(primaryRows.length).toBe(30);
    expect(occurrenceRows.length).toBe(1180);

    // Mount must build the timeline exactly once and construct only a small constant number of formatters
    expect(buildTimelineSpy).toHaveBeenCalledTimes(1);
    expect(dtfSpy.mock.calls.length).toBeLessThanOrEqual(6);

    // Reset spies before measuring pointer hovers
    buildTimelineSpy.mockClear();
    formatInstantSpy.mockClear();
    dtfSpy.mockClear();

    // Hover across 5 primary rows
    for (let index = 0; index < 5; index += 1) {
      const beforeFormat = formatInstantSpy.mock.calls.length;
      const row = primaryRows[index]!;
      await act(async () => {
        row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const formatDelta = formatInstantSpy.mock.calls.length - beforeFormat;
      expect(formatDelta).toBeLessThanOrEqual(2);
      expect(row.getAttribute('data-list-cursor')).toBe('true');
      expect(row.getAttribute('data-row-highlight')).toBe('true');
      if (index > 0) {
        expect(primaryRows[index - 1]!.getAttribute('data-list-cursor')).toBeNull();
        expect(primaryRows[index - 1]!.getAttribute('data-row-highlight')).toBe('false');
      }
    }
    expect(buildTimelineSpy).toHaveBeenCalledTimes(0);
    expect(dtfSpy).toHaveBeenCalledTimes(0);

    // Hover an occurrence row belonging to rec-01, then leave it to verify highlight returns to rec-01 primary
    const rec01Primary = host.querySelector<HTMLElement>('[data-card-row="rec-01"]')!;
    const rec01Occurrence = occurrenceRows.find((row) =>
      row.getAttribute('data-schedule-row')?.startsWith('rec-01:occ:'),
    )!;
    expect(rec01Primary).toBeTruthy();
    expect(rec01Occurrence).toBeTruthy();

    const beforeOccEnter = formatInstantSpy.mock.calls.length;
    await act(async () => {
      rec01Occurrence.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(formatInstantSpy.mock.calls.length - beforeOccEnter).toBeLessThanOrEqual(2);
    expect(rec01Occurrence.getAttribute('data-list-cursor')).toBe('true');
    expect(rec01Occurrence.getAttribute('data-row-highlight')).toBe('true');
    expect(rec01Primary.getAttribute('data-list-cursor')).toBeNull();
    expect(rec01Primary.getAttribute('data-row-highlight')).toBe('false');
    expect(host.querySelectorAll('[data-list-cursor="true"]').length).toBe(1);
    expect(host.querySelectorAll('[data-row-highlight="true"]').length).toBe(1);

    // Leave the occurrence row: highlight should restore to rec-01's primary row
    const beforeOccLeave = formatInstantSpy.mock.calls.length;
    await act(async () => {
      rec01Occurrence.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(formatInstantSpy.mock.calls.length - beforeOccLeave).toBeLessThanOrEqual(2);
    expect(rec01Occurrence.getAttribute('data-list-cursor')).toBeNull();
    expect(rec01Occurrence.getAttribute('data-row-highlight')).toBe('false');
    expect(rec01Primary.getAttribute('data-list-cursor')).toBe('true');
    expect(rec01Primary.getAttribute('data-row-highlight')).toBe('true');
    expect(host.querySelectorAll('[data-list-cursor="true"]').length).toBe(1);
    expect(buildTimelineSpy).toHaveBeenCalledTimes(0);

    // Keyboard j and k navigation must trigger 0 timeline builds and <=2 formatScheduleInstant calls
    const scrollSpy = vi.fn();
    for (const row of primaryRows) {
      row.scrollIntoView = scrollSpy;
    }

    for (const key of ['j', 'j', 'j', 'k']) {
      const beforeKey = formatInstantSpy.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
      expect(formatInstantSpy.mock.calls.length - beforeKey).toBeLessThanOrEqual(2);
    }
    expect(buildTimelineSpy).toHaveBeenCalledTimes(0);
    expect(dtfSpy).toHaveBeenCalledTimes(0);
    expect(scrollSpy).toHaveBeenCalled();

    // Currently focused row should be primaryRows[2] (rec-01 -> j -> [1] -> j -> [2] -> j -> [3] -> k -> [2])
    const expectedFocusedRow = primaryRows[2]!;
    const expectedFocusedId = expectedFocusedRow.getAttribute('data-card-row')!;
    expect(expectedFocusedRow.getAttribute('data-list-cursor')).toBe('true');
    expect(expectedFocusedRow.getAttribute('data-row-highlight')).toBe('true');

    // Shift+X selects the focused card
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true }),
      );
    });
    expect(
      expectedFocusedRow.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
    ).toBe('true');

    // Enter opens the focused card
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(currentPath).toBe(`/cards/${expectedFocusedId}`);

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves j, k, Shift+X, and Enter inside ScheduleDialog', async () => {
    const buildTimelineSpy = vi.spyOn(scheduleUi, 'buildUpcomingTimeline');
    const formatInstantSpy = vi.spyOn(scheduleUi, 'formatScheduleInstant');
    let currentPath = '/';

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/']}>
            <ScheduleDialogHarness
              onPathChange={(pathname) => {
                currentPath = pathname;
              }}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await waitForRows(host, 1210);
    expect(buildTimelineSpy).toHaveBeenCalledTimes(1);

    const primaryRows = Array.from(host.querySelectorAll<HTMLElement>('[data-schedule-primary]'));
    buildTimelineSpy.mockClear();
    formatInstantSpy.mockClear();

    // Press j twice, then k once -> lands on primaryRows[0]
    for (const key of ['j', 'j', 'k']) {
      const beforeKey = formatInstantSpy.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
      expect(formatInstantSpy.mock.calls.length - beforeKey).toBeLessThanOrEqual(2);
    }
    expect(buildTimelineSpy).toHaveBeenCalledTimes(0);

    const firstRow = primaryRows[0]!;
    const firstCardId = firstRow.getAttribute('data-card-row')!;
    expect(firstRow.getAttribute('data-list-cursor')).toBe('true');
    expect(firstRow.getAttribute('data-row-highlight')).toBe('true');

    // Shift+X selects the focused card inside ScheduleDialog
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true }),
      );
    });
    expect(firstRow.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');

    // Enter opens the focused card
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(currentPath).toBe(`/cards/${firstCardId}`);

    await act(async () => {
      root.unmount();
    });
  });
});
