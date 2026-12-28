/**
 * @vitest-environment happy-dom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WeeklyAnalyticsResponse } from '@agent-kanban/shared';
import { ToastProvider } from '../components/ToastProvider.js';
import {
  analyticsEntryMode,
  analyticsHeaderKind,
  buildChartBars,
  doneSummary,
  staleTriagePlan,
} from '../lib/analyticsUi.js';
import { NAV_CHORD_ROUTES, SHORTCUT_DEFINITIONS } from '../lib/shortcuts.js';
import { AnalyticsPage } from '../pages/AnalyticsPage.js';
import {
  bulkUpdateCards,
  fetchTags,
  fetchWeeklyAnalytics,
  fetchHouseholdUsers,
} from '../lib/api.js';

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
    fetchWeeklyAnalytics: vi.fn(),
    fetchHouseholdUsers: vi.fn(),
    fetchTags: vi.fn(),
    bulkUpdateCards: vi.fn(),
  };
});

const THRESHOLDS = {
  doingStaleDays: 3,
  blockedNoFollowUpStaleDays: 3,
  blockedStaleDays: 5,
  todoStaleDays: 14,
};

function column(count: number) {
  return { count, avgAgeDays: count === 0 ? null : 4, oldestAgeDays: count === 0 ? null : 9 };
}

function report(options: {
  weekStart?: string;
  staleTitle?: string;
  assignedTo?: string | null;
  tag?: string | null;
}): WeeklyAnalyticsResponse {
  const selected = options.weekStart ?? '2026-03-09';
  return {
    timezone: 'America/New_York',
    generatedAt: '2026-03-11T15:00:00.000Z',
    weeks: 2,
    selectedWeekStart: selected,
    thresholds: THRESHOLDS,
    filters: { assignedTo: options.assignedTo ?? null, tag: options.tag ?? null },
    trend: [
      {
        weekStart: '2026-03-02',
        weekEnd: '2026-03-08',
        label: 'Mar 2',
        created: 1,
        oneOffCompleted: 3,
        recurringCompleted: 0,
        totalCompleted: 3,
        netDelta: -2,
      },
      {
        weekStart: '2026-03-09',
        weekEnd: '2026-03-15',
        label: 'Mar 9',
        created: 2,
        oneOffCompleted: 1,
        recurringCompleted: 1,
        totalCompleted: 2,
        netDelta: 0,
      },
    ],
    wip: {
      todo: column(2),
      doing: column(1),
      blocked: column(1),
      snoozed: 1,
      overdue: 0,
      dueSoon: 1,
    },
    staleCards: [
      {
        id: 'card-stale',
        title: options.staleTitle ?? 'Fix the leak',
        status: 'doing',
        staleReason: 'doing_aged',
        enteredStatusAt: '2026-03-01T15:00:00.000Z',
        lastTouchedAt: '2026-03-01T15:00:00.000Z',
        ageDays: 10,
        tags: ['home'],
        assignedUserIds: ['user-alex'],
      },
    ],
    completedCards: [
      {
        id: 'card-repeat',
        title: 'Take out recycling',
        status: 'todo',
        recurring: true,
        occurrenceCount: 2,
        completedAt: '2026-03-11T16:00:00.000Z',
        tags: [],
        assignedUserIds: ['user-alex'],
      },
      {
        id: 'card-once',
        title: 'Paint the fence',
        status: 'done',
        recurring: false,
        occurrenceCount: 1,
        completedAt: '2026-03-10T15:00:00.000Z',
        tags: [],
        assignedUserIds: ['user-alex'],
      },
    ],
  };
}

async function renderPage(): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter([{ path: '*', element: createElement(AnalyticsPage) }], {
    initialEntries: ['/analytics'],
  });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ToastProvider, null, createElement(RouterProvider, { router })),
      ),
    );
  });
  return {
    host,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitForText(host: HTMLElement, text: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if ((host.textContent ?? '').includes(text)) {
      return;
    }
    await flush();
  }
  throw new Error(`Timed out waiting for "${text}" in: ${host.textContent ?? ''}`);
}

describe('analytics navigation', () => {
  it('opens a dialog on the desktop board and a page everywhere else', () => {
    expect(analyticsEntryMode({ isDesktop: true, view: 'board' })).toBe('dialog');
    expect(analyticsHeaderKind({ isDesktop: true, view: 'board' })).toBe('text');
    expect(analyticsEntryMode({ isDesktop: true, view: 'list' })).toBe('page');
    expect(analyticsHeaderKind({ isDesktop: false, view: 'list' })).toBe('icon');
    expect(NAV_CHORD_ROUTES.y).toBe('/analytics');
    expect(SHORTCUT_DEFINITIONS.find((item) => item.id === 'go-analytics')?.keys).toBe('g then y');
  });
});

describe('AnalyticsPage', () => {
  beforeEach(() => {
    vi.mocked(fetchHouseholdUsers).mockResolvedValue([
      {
        id: 'user-alex',
        workosUserId: null,
        email: 'alex@example.test',
        displayName: 'Alex Rivera',
        handle: 'alex',
        role: 'admin',
        createdAt: '2026-01-01T12:00:00.000Z',
      },
    ]);
    vi.mocked(fetchTags).mockResolvedValue([
      { tag: 'home', openCount: 1, totalCount: 1, lastUsedAt: '2026-03-11T15:00:00.000Z' },
    ]);
    vi.mocked(fetchWeeklyAnalytics).mockImplementation(async (_token, filters = {}) =>
      report({
        weekStart: filters.weekStart,
        assignedTo: filters.assignedTo === 'me' ? 'user-alex' : null,
        tag: filters.tag ?? null,
        staleTitle:
          filters.tag === 'home'
            ? 'Tagged leak'
            : filters.assignedTo === 'me'
              ? 'Alex only leak'
              : 'Fix the leak',
      }),
    );
    vi.mocked(bulkUpdateCards).mockResolvedValue([]);
  });

  it('renders the chart and KPIs, then hides recurring completions', async () => {
    const view = await renderPage();
    await waitForText(view.host, '2 done · 1 one-off · 1 recurring');
    expect(view.host.textContent).toContain('Fix the leak');
    expect(view.host.textContent).toContain('Doing > 3d');
    expect(view.host.textContent).toContain('Take out recycling');
    const bars = buildChartBars(
      [
        {
          weekStart: '2026-03-09',
          weekEnd: '2026-03-15',
          label: 'Mar 9',
          created: 2,
          oneOffCompleted: 1,
          recurringCompleted: 1,
          totalCompleted: 2,
          netDelta: 0,
        },
      ],
      '2026-03-09',
      false,
    );
    expect(bars[0]?.recurringHeight).toBeGreaterThan(0);
    expect(doneSummary(bars[0]!, false)).toContain('1 recurring');

    const toggle = [...view.host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Hide recurring'),
    );
    await act(async () => {
      toggle?.click();
    });
    expect(view.host.textContent).toContain('1 done · 1 one-off');
    expect(view.host.textContent).not.toContain('Take out recycling');
    expect(view.host.textContent).toContain('Paint the fence');
    await view.unmount();
  });

  it('selects a week and applies person and tag filters', async () => {
    const view = await renderPage();
    await waitForText(view.host, 'Fix the leak');

    const week = view.host.querySelector('select[aria-label="Week"]') as HTMLSelectElement;
    await act(async () => {
      week.value = '2026-03-02';
      week.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitForText(view.host, '3 done · 3 one-off · 0 recurring');

    const person = view.host.querySelector('select[aria-label="Person"]') as HTMLSelectElement;
    await act(async () => {
      person.value = 'me';
      person.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitForText(view.host, 'Alex only leak');

    const tag = view.host.querySelector('select[aria-label="Tag"]') as HTMLSelectElement;
    await act(async () => {
      tag.value = 'home';
      tag.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitForText(view.host, 'Tagged leak');
    expect(vi.mocked(fetchWeeklyAnalytics)).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ assignedTo: 'me', tag: 'home', weekStart: '2026-03-02' }),
      expect.anything(),
    );
    await view.unmount();
  });

  it('snoozes, moves, and archives a stale card with undo', async () => {
    const view = await renderPage();
    await waitForText(view.host, 'Fix the leak');

    const snooze = [...view.host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Snooze',
    );
    await act(async () => {
      snooze?.click();
    });
    const preset = [...view.host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Tomorrow'),
    );
    await act(async () => {
      preset?.click();
    });
    await waitForText(view.host, 'Snoozed "Fix the leak".');
    const snoozeCall = vi.mocked(bulkUpdateCards).mock.calls.at(-1)?.[1];
    expect(snoozeCall?.updates[0]).toMatchObject({
      cardId: 'card-stale',
      nextActionReason: 'deferred',
    });
    expect(snoozeCall?.updates[0]?.nextActionAt).toEqual(expect.any(String));

    const undo = [...view.host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Undo',
    );
    await act(async () => {
      undo?.click();
    });
    await flush();
    const undoCall = vi.mocked(bulkUpdateCards).mock.calls.at(-1)?.[1];
    expect(undoCall?.updates).toEqual([
      { cardId: 'card-stale', nextActionAt: null, nextActionReason: null },
    ]);

    const move = view.host.querySelector(
      'select[aria-label="Move Fix the leak"]',
    ) as HTMLSelectElement;
    await act(async () => {
      move.value = 'todo';
      move.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitForText(view.host, 'Moved "Fix the leak".');
    expect(vi.mocked(bulkUpdateCards).mock.calls.at(-1)?.[1].updates).toEqual([
      { cardId: 'card-stale', status: 'todo' },
    ]);
    const moveToast = [...view.host.querySelectorAll('[role="status"]')].find((status) =>
      status.textContent?.includes('Moved "Fix the leak".'),
    );
    await act(async () => {
      moveToast?.querySelector('button')?.click();
    });
    await flush();
    expect(vi.mocked(bulkUpdateCards).mock.calls.at(-1)?.[1].updates).toEqual([
      {
        cardId: 'card-stale',
        status: 'doing',
        enteredStatusAt: '2026-03-01T15:00:00.000Z',
      },
    ]);

    const archive = [...view.host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Archive',
    );
    await act(async () => {
      archive?.click();
    });
    await waitForText(view.host, 'Archived "Fix the leak".');
    expect(
      staleTriagePlan(
        {
          id: 'card-stale',
          title: 'Fix the leak',
          status: 'doing',
          staleReason: 'doing_aged',
          enteredStatusAt: '2026-03-01T15:00:00.000Z',
          lastTouchedAt: '2026-03-01T15:00:00.000Z',
          ageDays: 10,
          tags: [],
          assignedUserIds: ['user-alex'],
        },
        { type: 'archive' },
      ).undo,
    ).toEqual([{ cardId: 'card-stale', archived: false }]);
    const archiveToast = [...view.host.querySelectorAll('[role="status"]')].find((status) =>
      status.textContent?.includes('Archived "Fix the leak".'),
    );
    const archiveUndo = archiveToast?.querySelector('button');
    await act(async () => {
      archiveUndo?.click();
    });
    await flush();
    expect(vi.mocked(bulkUpdateCards).mock.calls.at(-1)?.[1].updates).toEqual([
      { cardId: 'card-stale', archived: false },
    ]);

    await view.unmount();
  });
});
