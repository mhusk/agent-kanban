/**
 * @vitest-environment happy-dom
 */
import { CardSchema, type Card } from '@agent-kanban/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createMemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
  type Location,
} from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ScheduleDialog } from '../components/ScheduleDialog.js';
import { ListCursorProvider } from '../hooks/useListKeyboardNav.js';
import { readBackgroundLocation } from '../lib/boardNavigation.js';
import {
  completeCard,
  fetchHouseholdUsers,
  fetchRecurringSchedule,
  updateCardDeferUntil,
  type RecurringSchedule,
} from '../lib/api.js';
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
    completeCard: vi.fn(),
    updateCardDeferUntil: vi.fn(),
  };
});

const CARD_TITLE = 'Change the linens';

function linenCard(): Card {
  return CardSchema.parse({
    id: 'card-linen',
    title: CARD_TITLE,
    status: 'todo',
    visibleToUserIds: ['user-alex'],
    priorityScore: 40,
    priorityReason: 'Repeats every two weeks',
    due: '2026-06-15T00:00:00.000Z',
    recurrence: { type: 'interval_after_completion', every: 14, unit: 'days' },
    deferUntil: '2026-06-08T13:00:00.000Z',
    lastCompletedAt: '2026-05-20T15:00:00.000Z',
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-20T15:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-20T15:00:00.000Z',
  });
}

function schedule(): RecurringSchedule {
  const card = linenCard();
  return {
    generatedAt: '2026-06-01T15:00:00.000Z',
    timezone: 'America/New_York',
    horizonDays: 60,
    recurring: [
      {
        card,
        nextOccurrences: ['2026-06-15T00:00:00.000Z', '2026-06-29T00:00:00.000Z'],
        cadence: 'every 14 days',
        effectiveLeadDays: 7,
      },
    ],
    deferredCards: [],
    followUpCards: [],
    checkBackCards: [],
  };
}

function ScheduleDialogShell() {
  const location = useLocation();
  const [scheduleOpen, setScheduleOpen] = useState(true);
  const background = readBackgroundLocation(location.state);
  const routeLocation = background ?? location;
  const drawerOpen = background !== null && location.pathname.startsWith('/cards/');
  return (
    <ListCursorProvider>
      <Routes location={routeLocation}>
        <Route path="/" element={<p>Board columns</p>} />
        <Route path="/cards/:id" element={<p>Full card page</p>} />
      </Routes>
      {drawerOpen ? <p>Card drawer</p> : null}
      <ScheduleDialog open={scheduleOpen} onClose={() => setScheduleOpen(false)} />
    </ListCursorProvider>
  );
}

function MobileScheduleShell() {
  const location = useLocation();
  const background = readBackgroundLocation(location.state);
  const routeLocation = background ?? location;
  const drawerOpen = background !== null && location.pathname.startsWith('/cards/');
  return (
    <ListCursorProvider>
      <Routes location={routeLocation}>
        <Route path="/schedule" element={<SchedulePage />} />
        <Route path="/cards/:id" element={<p>Full card page</p>} />
      </Routes>
      {drawerOpen ? <p>Card drawer</p> : null}
    </ListCursorProvider>
  );
}

async function renderAt(path: string, element: ReturnType<typeof createElement>) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter([{ path: '*', element }], {
    initialEntries: [path],
  });
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
    );
  });
  return {
    host,
    router,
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

function anchorByExactText(root: ParentNode, text: string): HTMLAnchorElement {
  const match = [...root.querySelectorAll('a')].find((anchor) => anchor.textContent === text);
  if (!(match instanceof HTMLAnchorElement)) {
    throw new Error(`Missing link "${text}"`);
  }
  return match;
}

function elementByExactText(root: ParentNode, text: string): HTMLElement {
  const match = [...root.querySelectorAll('dt, dd, p, span, button')].find(
    (element) => element.textContent === text,
  );
  if (!(match instanceof HTMLElement)) {
    throw new Error(`Missing element "${text}"`);
  }
  return match;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
  });
}

function expectCardDrawer(host: HTMLElement, router: { state: { location: Location } }) {
  expect(router.state.location.pathname).toBe('/cards/card-linen');
  expect(router.state.location.search).toBe('?tag=home');
  expect(readBackgroundLocation(router.state.location.state)?.pathname).toBe('/');
  expect(host.textContent).toContain('Board columns');
  expect(host.textContent).toContain('Card drawer');
  expect(host.textContent).not.toContain('Full card page');
  expect(host.textContent).not.toContain('All Recurring');
}

describe('Schedule dialog card open', () => {
  beforeEach(() => {
    vi.mocked(fetchRecurringSchedule).mockResolvedValue(schedule());
    vi.mocked(fetchHouseholdUsers).mockResolvedValue([]);
    vi.mocked(completeCard).mockResolvedValue({ card: linenCard(), recurringReset: true });
    vi.mocked(updateCardDeferUntil).mockResolvedValue(linenCard());
  });

  it('opens the card drawer from Upcoming and All Recurring, then returns to the board', async () => {
    const upcoming = await renderAt('/?tag=home', createElement(ScheduleDialogShell));
    await waitForText(upcoming.host, CARD_TITLE);

    const upcomingLink = anchorByExactText(upcoming.host, CARD_TITLE);
    upcomingLink.focus();
    expect(document.activeElement).toBe(upcomingLink);
    await click(upcomingLink);
    expectCardDrawer(upcoming.host, upcoming.router);

    await act(async () => {
      await upcoming.router.navigate(-1);
    });
    expect(upcoming.router.state.location.pathname).toBe('/');
    expect(upcoming.router.state.location.search).toBe('?tag=home');
    expect(upcoming.host.textContent).toContain('Board columns');
    expect(upcoming.host.textContent).not.toContain('Card drawer');
    expect(upcoming.host.textContent).not.toContain('All Recurring');
    await upcoming.unmount();

    const allRecurring = await renderAt('/?tag=home', createElement(ScheduleDialogShell));
    await waitForText(allRecurring.host, CARD_TITLE);
    await click(elementByExactText(allRecurring.host, 'All Recurring'));
    await click(elementByExactText(allRecurring.host, 'Next due: '));
    expectCardDrawer(allRecurring.host, allRecurring.router);

    await act(async () => {
      await allRecurring.router.navigate(-1);
    });
    expect(allRecurring.router.state.location.pathname).toBe('/');
    expect(allRecurring.host.textContent).toContain('Board columns');
    expect(allRecurring.host.textContent).not.toContain('Card drawer');
    expect(allRecurring.host.textContent).not.toContain(CARD_TITLE);
    await allRecurring.unmount();
  });

  it('keeps Complete & Reset, Wake now, and Select from opening the card', async () => {
    const view = await renderAt('/?tag=home', createElement(ScheduleDialogShell));
    await waitForText(view.host, CARD_TITLE);
    await click(elementByExactText(view.host, 'All Recurring'));

    await click(elementByExactText(view.host, 'Complete & Reset'));
    expect(completeCard).toHaveBeenCalledWith(expect.any(Function), 'card-linen', {
      ifUpdatedAt: '2026-05-20T15:00:00.000Z',
    });
    expect(view.router.state.location.pathname).toBe('/');
    expect(view.host.textContent).not.toContain('Card drawer');

    await click(elementByExactText(view.host, 'Wake now'));
    expect(updateCardDeferUntil).toHaveBeenCalledWith(
      expect.any(Function),
      'card-linen',
      null,
      '2026-05-20T15:00:00.000Z',
    );
    expect(view.router.state.location.pathname).toBe('/');
    expect(view.host.textContent).not.toContain('Card drawer');

    await click(elementByExactText(view.host, 'Select'));
    await click(elementByExactText(view.host, 'Next due: '));
    expect(view.router.state.location.pathname).toBe('/');
    expect(view.host.textContent).not.toContain('Card drawer');
    expect(view.host.textContent).toContain('All Recurring');
    expect(view.host.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    await view.unmount();
  });

  it('opens the full card page from the mobile schedule tab', async () => {
    const view = await renderAt('/schedule', createElement(MobileScheduleShell));
    await waitForText(view.host, CARD_TITLE);

    await click(anchorByExactText(view.host, CARD_TITLE));
    expect(view.router.state.location.pathname).toBe('/cards/card-linen');
    expect(readBackgroundLocation(view.router.state.location.state)).toBeNull();
    expect(view.host.textContent).toContain('Full card page');
    expect(view.host.textContent).not.toContain('Card drawer');

    await act(async () => {
      await view.router.navigate(-1);
    });
    expect(view.router.state.location.pathname).toBe('/schedule');
    await waitForText(view.host, 'Schedule');
    expect(view.host.textContent).not.toContain('Full card page');
    await view.unmount();
  });
});
