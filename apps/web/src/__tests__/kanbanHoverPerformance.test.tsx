/**
 * @vitest-environment happy-dom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CardSchema, type Card, type CardStatus, type User } from '@agent-kanban/shared';
import { ShortcutChromeProvider } from '../components/ShortcutChrome.js';
import { ToastProvider } from '../components/ToastProvider.js';
import * as cardSelection from '../hooks/useCardSelection.js';
import { ListCursorProvider, useListKeyboardNav } from '../hooks/useListKeyboardNav.js';
import { fetchCardsPage, fetchHouseholdUsers } from '../lib/api.js';
import * as boardFilters from '../lib/boardFilters.js';
import * as formatLib from '../lib/format.js';
import { KanbanBoardPage } from '../pages/KanbanBoardPage.js';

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
    fetchCardsPage: vi.fn(),
    fetchHouseholdUsers: vi.fn(),
  };
});

const ALEX: User = {
  id: 'user-alex',
  workosUserId: 'workos-alex',
  email: 'alex@example.test',
  displayName: 'Alex Rivera',
  handle: 'alex',
  role: 'admin',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const SAM: User = {
  id: 'user-sam',
  workosUserId: 'workos-sam',
  email: 'sam@example.test',
  displayName: 'Sam Rivera',
  handle: 'sam',
  role: 'member',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const USERS: User[] = [ALEX, SAM];

function buildBoardCards(count = 150, tagCount = 30): Card[] {
  const tags = Array.from(
    { length: tagCount },
    (_, index) => `tag-${String(index + 1).padStart(2, '0')}`,
  );
  const cards: Card[] = [];
  for (let index = 0; index < count; index += 1) {
    let status: CardStatus;
    if (index < 5) {
      status = 'todo';
    } else if (index < 55) {
      status = 'doing';
    } else if (index < 105) {
      status = 'blocked';
    } else {
      status = 'done';
    }
    const cardTags = [tags[index % tagCount]!, tags[(index + 7) % tagCount]!];
    const assignedUserIds = index % 2 === 0 ? [ALEX.id] : [SAM.id];
    const dueHasTime = index % 3 === 0;
    const day = String((index % 28) + 1).padStart(2, '0');
    cards.push(
      CardSchema.parse({
        id: `card-${String(index + 1).padStart(3, '0')}`,
        title: `Task ${index + 1}`,
        description: '',
        status,
        sortOrder: (index + 1) * 1000,
        pinned: false,
        priorityScore: 90 - (index % 80),
        priorityReason: null,
        due: dueHasTime ? `2026-05-${day}T15:30:00.000Z` : `2026-05-${day}`,
        dueHasTime,
        dueFirm: index % 5 === 0,
        deferUntil: null,
        recurrence: null,
        waitingOn: null,
        checkBackAt: null,
        tags: cardTags,
        assignedUserIds,
        awareUserIds: [ALEX.id, SAM.id],
        visibleToUserIds: [ALEX.id, SAM.id],
        checklists: [],
        links: [],
        shipments: [],
        commentCount: 0,
        archived: false,
        enteredStatusAt: '2026-01-01T00:00:00.000Z',
        lastTouchedAt: '2026-01-02T00:00:00.000Z',
        createdBy: ALEX.id,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    );
  }
  return cards;
}

function AppShellLayoutProbe({
  onShellRender,
  onLocationChange,
}: {
  onShellRender: () => void;
  onLocationChange?: (pathname: string) => void;
}) {
  // Mirrors AppShellLayout consuming useListKeyboardNav()
  useListKeyboardNav();
  const location = useLocation();
  onShellRender();
  onLocationChange?.(location.pathname);
  return <KanbanBoardPage user={ALEX} />;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('KanbanBoardPage hover performance and cursor isolation', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    vi.mocked(fetchHouseholdUsers).mockResolvedValue(USERS);
    const allCards = buildBoardCards(150, 30);
    vi.mocked(fetchCardsPage).mockImplementation(async (_getToken, filters = {}) => {
      const allowed = filters.status ? new Set(filters.status.split(',')) : null;
      return {
        cards: allowed ? allCards.filter((card) => allowed.has(card.status)) : allCards,
        hasMore: false,
        nextCursor: null,
      };
    });
  });

  afterEach(() => {
    host.remove();
    vi.restoreAllMocks();
  });

  it('isolates pointer hover updates to affected CardRows without re-rendering shell or board', async () => {
    const computeCountsSpy = vi.spyOn(boardFilters, 'computeBoardFilterCounts');
    const formatDueSpy = vi.spyOn(formatLib, 'formatDueMeta');
    const boardSelectionSpy = vi.spyOn(cardSelection, 'useCardSelection');
    let shellRenders = 0;
    let currentPath = '/';

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/']}>
            <ToastProvider>
              <ShortcutChromeProvider
                openCheatsheet={() => undefined}
                openQuickEdit={() => undefined}
              >
                <ListCursorProvider>
                  <AppShellLayoutProbe
                    onShellRender={() => {
                      shellRenders += 1;
                    }}
                    onLocationChange={(pathname) => {
                      currentPath = pathname;
                    }}
                  />
                </ListCursorProvider>
              </ShortcutChromeProvider>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();

    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-card-row]'));
    expect(rows.length).toBe(150);
    // Closed filter popover must never call computeBoardFilterCounts on mount/render
    expect(computeCountsSpy).toHaveBeenCalledTimes(0);

    // Reset counters before measuring 10 consecutive pointer hovers
    shellRenders = 0;
    boardSelectionSpy.mockClear();
    formatDueSpy.mockClear();

    const perHoverCardRenders: number[] = [];
    const startMs = performance.now();
    for (let index = 0; index < 10; index += 1) {
      const before = formatDueSpy.mock.calls.length;
      const targetRow = rows[index]!;
      await act(async () => {
        targetRow.dispatchEvent(
          new MouseEvent('mousemove', {
            bubbles: true,
            clientX: 100 + index * 10,
            clientY: 200 + index * 10,
          }),
        );
      });
      const after = formatDueSpy.mock.calls.length;
      perHoverCardRenders.push(after - before);
    }
    const elapsedMs = performance.now() - startMs;

    expect(shellRenders).toBe(0);
    expect(boardSelectionSpy).toHaveBeenCalledTimes(0);
    expect(computeCountsSpy).toHaveBeenCalledTimes(0);
    for (const count of perHoverCardRenders) {
      expect(count).toBeLessThanOrEqual(2);
    }
    // First hover focuses 1 card; subsequent transitions update 2 cards (leaving + entering)
    expect(perHoverCardRenders[0]).toBe(1);
    expect(perHoverCardRenders.slice(1)).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2]);
    expect(elapsedMs).toBeGreaterThanOrEqual(0);

    // The 10th hovered card has data-list-cursor="true"
    const lastCardId = rows[9]!.getAttribute('data-card-row')!;
    expect(rows[9]!.getAttribute('data-list-cursor')).toBe('true');
    expect(rows[8]!.getAttribute('data-list-cursor')).toBeNull();

    // Pressing 'Shift+X' selects the hovered card
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true }),
      );
    });
    const checkbox = rows[9]!.querySelector('[role="checkbox"]');
    expect(checkbox?.getAttribute('aria-checked')).toBe('true');

    // Pressing 'Enter' opens the hovered card
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(currentPath).toBe(`/cards/${lastCardId}`);

    // Opening the Filter popover computes accurate people and tag counts
    const filterButton = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Filter'),
    );
    expect(filterButton).toBeTruthy();
    await act(async () => {
      filterButton!.click();
    });
    expect(computeCountsSpy).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('All people150');
    expect(host.textContent).toContain('Assigned to me75');
    expect(host.textContent).toContain('Sam Rivera (@sam)75');
    expect(host.textContent).toContain('#tag-0110');

    await act(async () => {
      root.unmount();
    });
  });
});
