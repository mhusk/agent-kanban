/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CardSchema, type Card, type CardStatus, type User } from '@agent-kanban/shared';
import { CommandPalette } from '../components/CommandPalette.js';
import { ShortcutChromeProvider } from '../components/ShortcutChrome.js';
import { ToastProvider } from '../components/ToastProvider.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import { ListCursorProvider } from '../hooks/useListKeyboardNav.js';
import { searchCardsPage } from '../lib/api/cards.js';
import { DonePage } from '../pages/DonePage.js';
import { KanbanBoardPage } from '../pages/KanbanBoardPage.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('../lib/auth.js', () => ({
  useAppAuth: () => ({
    getAccessToken: async () => 'test-token',
    mode: 'emulator',
  }),
}));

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

function makeCard(
  id: string,
  overrides: Partial<{
    title: string;
    status: CardStatus;
    archived: boolean;
    tags: string[];
    assignedUserIds: string[];
    updatedAt: string;
    createdAt: string;
    priorityScore: number;
    sortOrder: number;
  }> = {},
): Card {
  return CardSchema.parse({
    id,
    title: overrides.title ?? `Card ${id}`,
    description: '',
    status: overrides.status ?? 'todo',
    sortOrder: overrides.sortOrder ?? 1000,
    pinned: false,
    priorityScore: overrides.priorityScore ?? 50,
    priorityReason: null,
    due: null,
    dueHasTime: false,
    dueFirm: false,
    deferUntil: null,
    recurrence: null,
    waitingOn: null,
    checkBackAt: null,
    tags: overrides.tags ?? [],
    assignedUserIds: overrides.assignedUserIds ?? [ALEX.id],
    awareUserIds: [ALEX.id, SAM.id],
    visibleToUserIds: [ALEX.id, SAM.id],
    checklists: [],
    links: [],
    shipments: [],
    commentCount: 0,
    archived: overrides.archived ?? false,
    enteredStatusAt: '2026-01-01T00:00:00.000Z',
    lastTouchedAt: overrides.updatedAt ?? '2026-01-02T00:00:00.000Z',
    createdBy: ALEX.id,
    createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-02T00:00:00.000Z',
  });
}

function buildThousandCardFixture(): Card[] {
  const cards: Card[] = [];
  for (let index = 0; index < 1000; index += 1) {
    const windowIndex = Math.floor(index / 200) + 1;
    const isWindowMatch = index % 200 === 0 || index % 200 === 1;
    cards.push(
      makeCard(`card-${String(index + 1).padStart(4, '0')}`, {
        title: isWindowMatch
          ? `Invoice window ${windowIndex} item ${(index % 200) + 1}`
          : `Routine chore ${index + 1}`,
        status: index % 4 === 0 ? 'todo' : index % 4 === 1 ? 'doing' : 'done',
        updatedAt: `2026-01-02T${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00.000Z`,
      }),
    );
  }
  return cards;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  });
}

async function waitForCondition(check: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (check()) {
      return;
    }
    await flush(15);
  }
  throw new Error(`Timed out waiting for condition: ${message}`);
}

function renderWithProviders(element: ReactNode, queryClient?: QueryClient) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const client =
    queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const root = createRoot(host);
  const render = async (next: ReactNode) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/']}>
            <ToastProvider>
              <ShortcutChromeProvider
                openCheatsheet={() => undefined}
                openQuickEdit={() => undefined}
              >
                <ListCursorProvider>{next}</ListCursorProvider>
              </ShortcutChromeProvider>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  };
  return {
    host,
    queryClient: client,
    render,
    mount: () => render(element),
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

describe('searchCardsPage API helper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches a single /api/cards/search cursor page and forwards AbortSignal', async () => {
    const controller = new AbortController();
    const card = makeCard('card-1', { title: 'Single page hit' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        cards: [card],
        returned: 1,
        hasMore: true,
        nextCursor: 'cursor-window-2',
      }),
    );

    const page = await searchCardsPage(async () => 'test-token', 'Single', {
      archived: 'all',
      cursor: 'cursor-window-1',
      signal: controller.signal,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe('/api/cards/search?q=Single&archived=all&cursor=cursor-window-1');
    expect(init?.signal).toBe(controller.signal);
    expect(page).toEqual({
      cards: [card],
      hasMore: true,
      nextCursor: 'cursor-window-2',
    });
  });
});

describe('CommandPalette incremental search', () => {
  let origShowModal: typeof HTMLDialogElement.prototype.showModal | undefined;
  let origClose: typeof HTMLDialogElement.prototype.close | undefined;

  beforeEach(() => {
    origShowModal = HTMLDialogElement.prototype.showModal;
    origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  });

  afterEach(() => {
    if (origShowModal) {
      HTMLDialogElement.prototype.showModal = origShowModal;
    }
    if (origClose) {
      HTMLDialogElement.prototype.close = origClose;
    }
    vi.restoreAllMocks();
  });

  it('renders first-page matches from a 1,000-card fixture after 1 search request instead of 5 serial requests', async () => {
    const fixture = buildThousandCardFixture();
    const searchUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/cards/search') {
        searchUrls.push(url.pathname + url.search);
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        const cursorParam = url.searchParams.get('cursor');
        const pageIndex = cursorParam ? Number(cursorParam.replace('win-', '')) : 0;
        const start = pageIndex * 200;
        const slice = fixture.slice(start, start + 200);
        const matches = slice.filter((card) => card.title.toLowerCase().includes(q));
        const hasMore = start + 200 < fixture.length;
        return jsonResponse({
          cards: matches,
          returned: matches.length,
          hasMore,
          nextCursor: hasMore ? `win-${pageIndex + 1}` : null,
        });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const onNavigate = vi.fn();
    const onClose = vi.fn();
    const view = renderWithProviders(
      <CommandPalette
        open
        onClose={onClose}
        onNavigate={onNavigate}
        onQuickAdd={() => undefined}
        onQuickEdit={() => undefined}
        onInstant={() => undefined}
        onBoard={() => undefined}
      />,
    );
    await view.mount();

    const input = view.host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await act(async () => {
      setInputValue(input, 'Invoice');
    });

    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Invoice window 1 item 1'),
      'first-page CommandPalette match',
    );
    await flush(50);

    // 1,000 cards = 5 scan windows of 200, but CommandPalette stops after 1 request!
    expect(searchUrls).toEqual(['/api/cards/search?q=Invoice&archived=false']);
    expect(view.host.textContent).toContain('Invoice window 1 item 1');
    expect(view.host.textContent).toContain('Invoice window 1 item 2');
    expect(view.host.textContent).not.toContain('Invoice window 2 item 1');

    // Explicit Load more matches button fetches window 2 on demand
    const loadMoreButton = Array.from(view.host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Load more matches'),
    );
    expect(loadMoreButton).toBeTruthy();

    await act(async () => {
      loadMoreButton!.click();
    });
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Invoice window 2 item 1'),
      'second-page CommandPalette match',
    );
    expect(searchUrls).toEqual([
      '/api/cards/search?q=Invoice&archived=false',
      '/api/cards/search?q=Invoice&archived=false&cursor=win-1',
    ]);

    // Keyboard navigation still selects and navigates to a card match cleanly
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onNavigate).toHaveBeenCalledWith('/cards/card-0001');
    expect(onClose).toHaveBeenCalled();

    await view.unmount();
  });

  it('aborts in-flight search request when CommandPalette closes', async () => {
    const signals: AbortSignal[] = [];
    const pendingSearch = deferred<Response>();

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/cards/search') {
        if (init?.signal) {
          signals.push(init.signal);
        }
        return pendingSearch.promise;
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const props = {
      onClose: () => undefined,
      onNavigate: () => undefined,
      onQuickAdd: () => undefined,
      onQuickEdit: () => undefined,
      onInstant: () => undefined,
      onBoard: () => undefined,
    };
    const view = renderWithProviders(<CommandPalette open {...props} />);
    await view.mount();

    const input = view.host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await act(async () => {
      setInputValue(input, 'Roof');
    });
    await waitForCondition(() => signals.length === 1, 'in-flight palette search');
    expect(signals[0]!.aborted).toBe(false);

    await view.render(<CommandPalette open={false} {...props} />);
    await flush(20);
    expect(signals[0]!.aborted).toBe(true);

    await view.unmount();
  });
});

describe('KanbanBoardPage split active and archived queries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('toggling includeArchivedDone sends 1 archived request and 0 active refetches while keeping active cards visible', async () => {
    const activeTodo = makeCard('card-todo-1', { title: 'Active Todo Card', status: 'todo' });
    const activeDone = makeCard('card-done-1', { title: 'Active Done Card', status: 'done' });
    const archivedDone = makeCard('card-archived-1', {
      title: 'Archived Done Card',
      status: 'done',
      archived: true,
    });

    const cardRequests: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return jsonResponse({ users: USERS });
      }
      if (url.pathname === '/api/cards') {
        cardRequests.push(url.pathname + url.search);
        if (url.searchParams.get('archived') === 'true') {
          return jsonResponse({ cards: [archivedDone] });
        }
        return jsonResponse({ cards: [activeTodo, activeDone] });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const view = renderWithProviders(<KanbanBoardPage user={ALEX} />);
    await view.mount();
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Active Todo Card'),
      'active board cards loaded',
    );

    expect(cardRequests).toEqual(['/api/cards?archived=false&sort=priority&includeDeferred=true']);
    expect(view.host.textContent).not.toContain('Archived Done Card');

    // Toggle "Include archived" ON
    cardRequests.length = 0;
    const checkbox = Array.from(view.host.querySelectorAll('label'))
      .find((label) => label.textContent?.includes('Include archived'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();

    await act(async () => {
      checkbox!.click();
    });
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Archived Done Card'),
      'archived Done card loaded',
    );

    expect(cardRequests).toEqual(['/api/cards?archived=true&sort=updated&includeDeferred=false']);
    expect(view.host.textContent).toContain('Active Todo Card');
    expect(view.host.textContent).toContain('Active Done Card');
    expect(view.host.textContent).toContain('Archived Done Card');

    // Mutation invalidation refreshes both active and archived board queries via ['cards'] prefix
    cardRequests.length = 0;
    await act(async () => {
      await invalidateCardsAndTags(view.queryClient);
    });
    await waitForCondition(() => cardRequests.length === 2, 'both queries refetched on invalidate');
    expect(cardRequests).toContain('/api/cards?archived=false&sort=priority&includeDeferred=true');
    expect(cardRequests).toContain('/api/cards?archived=true&sort=updated&includeDeferred=false');

    await view.unmount();
  });

  it('initial mount with archived Done enabled dispatches active and archived requests concurrently', async () => {
    const activeDeferred = deferred<Response>();
    const archivedDeferred = deferred<Response>();
    const started: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return Promise.resolve(jsonResponse({ users: USERS }));
      }
      if (url.pathname === '/api/cards') {
        const archived = url.searchParams.get('archived');
        started.push(archived ?? 'none');
        if (archived === 'true') {
          return archivedDeferred.promise;
        }
        return activeDeferred.promise;
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const view = renderWithProviders(<KanbanBoardPage user={ALEX} initialIncludeArchivedDone />);
    await view.mount();

    // Both requests must be in flight BEFORE either resolves!
    await waitForCondition(() => started.length === 2, 'both active and archived requests started');
    expect(started).toContain('false');
    expect(started).toContain('true');

    activeDeferred.resolve(
      jsonResponse({
        cards: [makeCard('card-active-1', { title: 'Parallel Active Card', status: 'todo' })],
      }),
    );
    archivedDeferred.resolve(
      jsonResponse({
        cards: [
          makeCard('card-archived-2', {
            title: 'Parallel Archived Done',
            status: 'done',
            archived: true,
          }),
        ],
      }),
    );

    await waitForCondition(
      () =>
        (view.host.textContent ?? '').includes('Parallel Active Card') &&
        (view.host.textContent ?? '').includes('Parallel Archived Done'),
      'both parallel queries rendered',
    );

    await view.unmount();
  });
});

describe('useFilteredCards and DonePage incremental search with AbortSignal cancellation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders first-page search matches before page 2 finishes, deduplicates across pages, and aborts stale queries on input change', async () => {
    const donePage1Card = makeCard('card-done-p1', {
      title: 'Filter furnace page 1',
      status: 'done',
      archived: false,
    });
    const donePage2Card = makeCard('card-done-p2', {
      title: 'Filter furnace page 2',
      status: 'done',
      archived: true,
    });
    const nextQueryCard = makeCard('card-done-next', {
      title: 'Gutter cleaning done',
      status: 'done',
      archived: false,
    });

    const page2Deferred = deferred<Response>();
    let page2Signal: AbortSignal | undefined;
    const searchCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return Promise.resolve(jsonResponse({ users: USERS }));
      }
      if (url.pathname === '/api/cards') {
        return Promise.resolve(jsonResponse({ cards: [] }));
      }
      if (url.pathname === '/api/cards/search') {
        searchCalls.push(url.pathname + url.search);
        const q = url.searchParams.get('q');
        const cursor = url.searchParams.get('cursor');
        if (q === 'Filter' && !cursor) {
          return Promise.resolve(
            jsonResponse({
              cards: [donePage1Card],
              returned: 1,
              hasMore: true,
              nextCursor: 'cursor-2',
            }),
          );
        }
        if (q === 'Filter' && cursor === 'cursor-2') {
          page2Signal = init?.signal ?? undefined;
          return page2Deferred.promise;
        }
        if (q === 'Gutter' && !cursor) {
          return Promise.resolve(
            jsonResponse({
              cards: [nextQueryCard],
              returned: 1,
              hasMore: false,
              nextCursor: null,
            }),
          );
        }
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    const view = renderWithProviders(<DonePage user={ALEX} />);
    await view.mount();
    await flush(20);

    // Enable "Include archived" on DonePage
    const archivedCheckbox = Array.from(view.host.querySelectorAll('label'))
      .find((label) => label.textContent?.includes('Include archived'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(archivedCheckbox).toBeTruthy();
    await act(async () => {
      archivedCheckbox!.click();
    });
    await flush(20);

    const searchInput = view.host.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(searchInput).toBeTruthy();

    await act(async () => {
      setInputValue(searchInput, 'Filter');
    });

    // Page 1 match renders immediately while page 2 is still unresolved!
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Filter furnace page 1'),
      'first-page DonePage search match',
    );
    await waitForCondition(() => page2Signal !== undefined, 'page 2 request started');
    expect(page2Signal?.aborted).toBe(false);
    expect(view.host.textContent).not.toContain('Filter furnace page 2');

    // Editing the search query while page 2 is in flight aborts stale page 2 cleanly
    await act(async () => {
      setInputValue(searchInput, 'Gutter');
    });
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Gutter cleaning done'),
      'replacement search rendered',
    );
    expect(page2Signal?.aborted).toBe(true);

    // Also verify page 2 deduplication when page 2 completes without abort
    const secondView = renderWithProviders(<DonePage user={ALEX} />);
    const dupPage2Deferred = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return Promise.resolve(jsonResponse({ users: USERS }));
      }
      if (url.pathname === '/api/cards') {
        return Promise.resolve(jsonResponse({ cards: [] }));
      }
      if (url.pathname === '/api/cards/search') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return Promise.resolve(
            jsonResponse({
              cards: [donePage1Card],
              returned: 1,
              hasMore: true,
              nextCursor: 'dup-cursor-2',
            }),
          );
        }
        return dupPage2Deferred.promise;
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    await secondView.mount();
    await flush(20);
    const secondArchivedCheckbox = Array.from(secondView.host.querySelectorAll('label'))
      .find((label) => label.textContent?.includes('Include archived'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => {
      secondArchivedCheckbox!.click();
    });
    await flush(20);
    const secondSearchInput =
      secondView.host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      setInputValue(secondSearchInput, 'Filter');
    });
    await waitForCondition(
      () => (secondView.host.textContent ?? '').includes('Filter furnace page 1'),
      'first page rendered before page 2 resolves',
    );

    // Resolve page 2 with a duplicate of donePage1Card plus donePage2Card
    dupPage2Deferred.resolve(
      jsonResponse({
        cards: [donePage1Card, donePage2Card],
        returned: 2,
        hasMore: false,
        nextCursor: null,
      }),
    );
    await waitForCondition(
      () => (secondView.host.textContent ?? '').includes('Filter furnace page 2'),
      'second page appended',
    );
    const renderedRows = secondView.host.querySelectorAll('[data-card-row]');
    expect(renderedRows.length).toBe(2);

    await view.unmount();
    await secondView.unmount();
  });
});

describe('regression guards against eager 50-page search draining and serial archive awaits', () => {
  it('ensures cards.ts has no 50-page serial search loop and KanbanBoardPage does not chain active/archived awaits', () => {
    const cardsApiSource = readFileSync(resolve(__dirname, '../lib/api/cards.ts'), 'utf8');
    expect(cardsApiSource).toContain('export async function searchCardsPage');
    expect(cardsApiSource).not.toMatch(/for\s*\(\s*let\s+page\s*=\s*0\s*;\s*page\s*<\s*50/);
    expect(cardsApiSource).not.toMatch(/export\s+async\s+function\s+searchCards\s*\(/);

    const kanbanSource = readFileSync(resolve(__dirname, '../pages/KanbanBoardPage.tsx'), 'utf8');
    expect(kanbanSource).toContain("queryKey: ['cards', 'board', 'active']");
    expect(kanbanSource).toContain("queryKey: ['cards', 'board', 'archived-done']");
    expect(kanbanSource).not.toMatch(/await\s+fetchCards[\s\S]{0,400}await\s+fetchCards/);
  });
});
