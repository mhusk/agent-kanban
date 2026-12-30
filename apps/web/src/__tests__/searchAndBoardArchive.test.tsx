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
import { fetchCards, fetchCardsPage, searchCardsPage } from '../lib/api/cards.js';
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

describe('fetchCardsPage and fetchCards API helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serializes limit, cursor, and status filters on /api/cards and forwards AbortSignal', async () => {
    const controller = new AbortController();
    const card = makeCard('card-list-1', { title: 'Priority card' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        cards: [card],
        returned: 1,
        hasMore: true,
        nextCursor: 'list-cursor-2',
      }),
    );

    const page = await fetchCardsPage(
      async () => 'test-token',
      {
        status: 'todo,doing,blocked',
        archived: 'false',
        sort: 'priority',
        includeDeferred: 'true',
        limit: 50,
        cursor: 'list-cursor-1',
      },
      controller.signal,
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe(
      '/api/cards?status=todo%2Cdoing%2Cblocked&archived=false&sort=priority&includeDeferred=true&limit=50&cursor=list-cursor-1',
    );
    expect(init?.signal).toBe(controller.signal);
    expect(page).toEqual({
      cards: [card],
      hasMore: true,
      nextCursor: 'list-cursor-2',
    });
  });

  it('normalizes missing or empty cursors and keeps fetchCards returning Card[]', async () => {
    const card = makeCard('card-list-2', { title: 'Final page card' });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          cards: [card],
          hasMore: true,
          nextCursor: '',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          cards: [card],
          hasMore: false,
          nextCursor: null,
        }),
      );

    const page = await fetchCardsPage(async () => 'test-token', { status: 'done' });
    expect(page).toEqual({
      cards: [card],
      hasMore: false,
      nextCursor: null,
    });

    const cards = await fetchCards(async () => 'test-token', { status: 'done' });
    expect(cards).toEqual([card]);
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
          return jsonResponse({ cards: [archivedDone], hasMore: false, nextCursor: null });
        }
        if (url.searchParams.get('status') === 'done') {
          return jsonResponse({ cards: [activeDone], hasMore: false, nextCursor: null });
        }
        return jsonResponse({ cards: [activeTodo], hasMore: false, nextCursor: null });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const view = renderWithProviders(<KanbanBoardPage user={ALEX} />);
    await view.mount();
    await waitForCondition(
      () =>
        (view.host.textContent ?? '').includes('Active Todo Card') &&
        (view.host.textContent ?? '').includes('Active Done Card'),
      'active and done board cards loaded',
    );

    expect(cardRequests).toHaveLength(2);
    expect(cardRequests).toContain(
      '/api/cards?status=todo%2Cdoing%2Cblocked&archived=false&sort=priority&includeDeferred=true',
    );
    expect(cardRequests).toContain('/api/cards?status=done&archived=false&sort=updated');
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

    expect(cardRequests).toEqual([
      '/api/cards?status=done&archived=true&sort=updated&includeDeferred=false',
    ]);
    expect(view.host.textContent).toContain('Active Todo Card');
    expect(view.host.textContent).toContain('Active Done Card');
    expect(view.host.textContent).toContain('Archived Done Card');

    // Mutation invalidation refreshes active, unarchived done, and archived done board queries via ['cards'] prefix
    cardRequests.length = 0;
    await act(async () => {
      await invalidateCardsAndTags(view.queryClient);
    });
    await waitForCondition(
      () => cardRequests.length === 3,
      'all 3 queries refetched on invalidate',
    );
    expect(cardRequests).toContain(
      '/api/cards?status=todo%2Cdoing%2Cblocked&archived=false&sort=priority&includeDeferred=true',
    );
    expect(cardRequests).toContain('/api/cards?status=done&archived=false&sort=updated');
    expect(cardRequests).toContain(
      '/api/cards?status=done&archived=true&sort=updated&includeDeferred=false',
    );

    await view.unmount();
  });

  it('initial mount with archived Done enabled dispatches active, done, and archived requests concurrently', async () => {
    const activeDeferred = deferred<Response>();
    const doneDeferred = deferred<Response>();
    const archivedDeferred = deferred<Response>();
    const started: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return Promise.resolve(jsonResponse({ users: USERS }));
      }
      if (url.pathname === '/api/cards') {
        const archived = url.searchParams.get('archived');
        const status = url.searchParams.get('status');
        started.push(`${status ?? 'none'}:${archived ?? 'none'}`);
        if (archived === 'true') {
          return archivedDeferred.promise;
        }
        if (status === 'done') {
          return doneDeferred.promise;
        }
        return activeDeferred.promise;
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const view = renderWithProviders(<KanbanBoardPage user={ALEX} initialIncludeArchivedDone />);
    await view.mount();

    // All 3 requests must be in flight BEFORE any resolves!
    await waitForCondition(
      () => started.length === 3,
      'active, done, and archived requests started concurrently',
    );
    expect(started).toContain('todo,doing,blocked:false');
    expect(started).toContain('done:false');
    expect(started).toContain('done:true');

    activeDeferred.resolve(
      jsonResponse({
        cards: [makeCard('card-active-1', { title: 'Parallel Active Card', status: 'todo' })],
        hasMore: false,
        nextCursor: null,
      }),
    );
    doneDeferred.resolve(
      jsonResponse({
        cards: [makeCard('card-done-2', { title: 'Parallel Done Card', status: 'done' })],
        hasMore: false,
        nextCursor: null,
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
        hasMore: false,
        nextCursor: null,
      }),
    );

    await waitForCondition(
      () =>
        (view.host.textContent ?? '').includes('Parallel Active Card') &&
        (view.host.textContent ?? '').includes('Parallel Done Card') &&
        (view.host.textContent ?? '').includes('Parallel Archived Done'),
      'all parallel queries rendered',
    );

    await view.unmount();
  });

  it('drains multi-page cursor queries for active, done, and archived board lists and deduplicates overlapping cards', async () => {
    const activePage1 = makeCard('card-act-1', { title: 'Active Page 1', status: 'doing' });
    const activePage2 = makeCard('card-act-2', { title: 'Active Page 2', status: 'blocked' });
    const donePage1 = makeCard('card-dn-1', { title: 'Done Page 1', status: 'done' });
    const donePage2 = makeCard('card-dn-2', { title: 'Done Page 2', status: 'done' });
    const archivedPage1 = makeCard('card-arc-1', {
      title: 'Archived Page 1',
      status: 'done',
      archived: true,
    });
    const archivedPage2 = makeCard('card-arc-2', {
      title: 'Archived Page 2',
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
        const status = url.searchParams.get('status');
        const archived = url.searchParams.get('archived');
        const cursor = url.searchParams.get('cursor');

        if (status === 'todo,doing,blocked') {
          if (!cursor) {
            return jsonResponse({
              cards: [activePage1],
              hasMore: true,
              nextCursor: 'act-cursor-2',
            });
          }
          if (cursor === 'act-cursor-2') {
            return jsonResponse({
              cards: [activePage1, activePage2],
              hasMore: false,
              nextCursor: null,
            });
          }
        }
        if (status === 'done' && archived === 'false') {
          if (!cursor) {
            return jsonResponse({
              cards: [donePage1],
              hasMore: true,
              nextCursor: 'done-cursor-2',
            });
          }
          if (cursor === 'done-cursor-2') {
            return jsonResponse({
              cards: [donePage2],
              hasMore: false,
              nextCursor: null,
            });
          }
        }
        if (status === 'done' && archived === 'true') {
          if (!cursor) {
            return jsonResponse({
              cards: [archivedPage1],
              hasMore: true,
              nextCursor: 'arc-cursor-2',
            });
          }
          if (cursor === 'arc-cursor-2') {
            return jsonResponse({
              cards: [archivedPage1, archivedPage2],
              hasMore: false,
              nextCursor: null,
            });
          }
        }
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    const view = renderWithProviders(<KanbanBoardPage user={ALEX} initialIncludeArchivedDone />);
    await view.mount();
    await waitForCondition(
      () =>
        (view.host.textContent ?? '').includes('Active Page 2') &&
        (view.host.textContent ?? '').includes('Done Page 2') &&
        (view.host.textContent ?? '').includes('Archived Page 2'),
      'all multi-page board queries drained',
    );

    expect(cardRequests).toContain(
      '/api/cards?status=todo%2Cdoing%2Cblocked&archived=false&sort=priority&includeDeferred=true',
    );
    expect(cardRequests).toContain(
      '/api/cards?status=todo%2Cdoing%2Cblocked&archived=false&sort=priority&includeDeferred=true&cursor=act-cursor-2',
    );
    expect(cardRequests).toContain('/api/cards?status=done&archived=false&sort=updated');
    expect(cardRequests).toContain(
      '/api/cards?status=done&archived=false&sort=updated&cursor=done-cursor-2',
    );
    expect(cardRequests).toContain(
      '/api/cards?status=done&archived=true&sort=updated&includeDeferred=false',
    );
    expect(cardRequests).toContain(
      '/api/cards?status=done&archived=true&sort=updated&includeDeferred=false&cursor=arc-cursor-2',
    );

    // Duplicates across page boundaries are rendered once
    expect(view.host.querySelectorAll('[data-card-row="card-act-1"]').length).toBe(1);
    expect(view.host.querySelectorAll('[data-card-row="card-arc-1"]').length).toBe(1);
    expect(view.host.querySelectorAll('[data-card-row]').length).toBe(6);

    await view.unmount();
  });

  it('terminates pagination on repeated cursors and stops auto-fetching on page errors until Retry', async () => {
    const activePage1 = makeCard('card-dup-1', { title: 'Dup Cursor Card 1', status: 'doing' });
    const activePage2 = makeCard('card-dup-2', { title: 'Dup Cursor Card 2', status: 'doing' });
    const activeRequests: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return jsonResponse({ users: USERS });
      }
      if (url.pathname === '/api/cards') {
        if (url.searchParams.get('status') === 'done') {
          return jsonResponse({ cards: [], hasMore: false, nextCursor: null });
        }
        activeRequests.push(url.pathname + url.search);
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return jsonResponse({
            cards: [activePage1],
            hasMore: true,
            nextCursor: 'stuck-cursor',
          });
        }
        return jsonResponse({
          cards: [activePage2],
          hasMore: true,
          nextCursor: 'stuck-cursor',
        });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    const dupView = renderWithProviders(<KanbanBoardPage user={ALEX} />);
    await dupView.mount();
    await waitForCondition(
      () => (dupView.host.textContent ?? '').includes('Dup Cursor Card 2'),
      'second page loaded before repeated cursor terminates',
    );
    await flush(50);
    expect(activeRequests).toEqual([
      '/api/cards?status=todo%2Cdoing%2Cblocked&archived=false&sort=priority&includeDeferred=true',
      '/api/cards?status=todo%2Cdoing%2Cblocked&archived=false&sort=priority&includeDeferred=true&cursor=stuck-cursor',
    ]);
    await dupView.unmount();

    // Error on page 2 stops auto-fetch loop and recovers on Retry
    const errPage1 = makeCard('card-err-1', { title: 'Error Flow Page 1', status: 'doing' });
    const errPage2 = makeCard('card-err-2', { title: 'Error Flow Page 2', status: 'doing' });
    let page2Attempts = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return jsonResponse({ users: USERS });
      }
      if (url.pathname === '/api/cards') {
        if (url.searchParams.get('status') === 'done') {
          return jsonResponse({ cards: [], hasMore: false, nextCursor: null });
        }
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return jsonResponse({
            cards: [errPage1],
            hasMore: true,
            nextCursor: 'err-cursor-2',
          });
        }
        page2Attempts += 1;
        if (page2Attempts === 1) {
          return jsonResponse({ error: { code: 'INTERNAL', message: 'Temporary failure' } }, 500);
        }
        return jsonResponse({
          cards: [errPage2],
          hasMore: false,
          nextCursor: null,
        });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    const errView = renderWithProviders(<KanbanBoardPage user={ALEX} />);
    await errView.mount();
    await waitForCondition(
      () => (errView.host.textContent ?? '').includes('Unable to load the board.'),
      'board error alert rendered after page 2 failure',
    );
    await flush(50);
    expect(page2Attempts).toBe(1);

    const retryButton = Array.from(errView.host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Retry'),
    );
    expect(retryButton).toBeTruthy();
    await act(async () => {
      retryButton!.click();
    });
    await waitForCondition(
      () => (errView.host.textContent ?? '').includes('Error Flow Page 2'),
      'board recovered after Retry',
    );
    expect(errView.host.textContent).not.toContain('Unable to load the board.');

    await errView.unmount();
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

  it('drains multi-page list queries in useFilteredCards with includeAllArchivedStatuses, deduplicates, stops on duplicate cursors, and recovers from errors', async () => {
    const doneCard = makeCard('card-list-done', {
      title: 'Unarchived Done List Card',
      status: 'done',
      archived: false,
    });
    const activeTodoCard = makeCard('card-list-todo-unarchived', {
      title: 'Hidden Unarchived Todo',
      status: 'todo',
      archived: false,
    });
    const archivedTodoCard = makeCard('card-list-todo-archived', {
      title: 'Archived Todo History',
      status: 'todo',
      archived: true,
    });
    const listRequests: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return jsonResponse({ users: USERS });
      }
      if (url.pathname === '/api/cards') {
        listRequests.push(url.pathname + url.search);
        const archived = url.searchParams.get('archived');
        const cursor = url.searchParams.get('cursor');
        if (archived === 'false') {
          return jsonResponse({ cards: [doneCard], hasMore: false, nextCursor: null });
        }
        if (archived === 'all') {
          if (!cursor) {
            return jsonResponse({
              cards: [doneCard, activeTodoCard],
              hasMore: true,
              nextCursor: 'done-list-cursor-2',
            });
          }
          return jsonResponse({
            cards: [doneCard, archivedTodoCard],
            hasMore: true,
            nextCursor: 'done-list-cursor-2',
          });
        }
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    const view = renderWithProviders(<DonePage user={ALEX} />);
    await view.mount();
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Unarchived Done List Card'),
      'initial DonePage list loaded',
    );

    const archivedCheckbox = Array.from(view.host.querySelectorAll('label'))
      .find((label) => label.textContent?.includes('Include archived'))
      ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(archivedCheckbox).toBeTruthy();

    await act(async () => {
      archivedCheckbox!.click();
    });
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Archived Todo History'),
      'multi-page archived DonePage list drained',
    );
    await flush(50);

    // Repeated cursor stopped pagination after page 2
    expect(listRequests).toEqual([
      '/api/cards?status=done&archived=false&sort=updated',
      '/api/cards?archived=all&sort=updated',
      '/api/cards?archived=all&sort=updated&cursor=done-list-cursor-2',
    ]);
    // Unarchived non-done card was filtered out; doneCard deduplicated; archivedTodoCard kept
    expect(view.host.textContent).not.toContain('Hidden Unarchived Todo');
    expect(view.host.querySelectorAll('[data-card-row]').length).toBe(2);
    await view.unmount();

    // Error on page 2 stops auto-fetch loop and recovers on Retry
    const page1Card = makeCard('card-err-list-1', {
      title: 'Done List Err Page 1',
      status: 'done',
    });
    const page2Card = makeCard('card-err-list-2', {
      title: 'Done List Err Page 2',
      status: 'done',
    });
    let page2Calls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/users') {
        return jsonResponse({ users: USERS });
      }
      if (url.pathname === '/api/cards') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return jsonResponse({
            cards: [page1Card],
            hasMore: true,
            nextCursor: 'list-err-cursor-2',
          });
        }
        page2Calls += 1;
        if (page2Calls === 1) {
          return jsonResponse({ error: { code: 'INTERNAL', message: 'List page 2 failed' } }, 500);
        }
        return jsonResponse({
          cards: [page2Card],
          hasMore: false,
          nextCursor: null,
        });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    const errView = renderWithProviders(<DonePage user={ALEX} />);
    await errView.mount();
    await waitForCondition(
      () => (errView.host.textContent ?? '').includes('List page 2 failed'),
      'DonePage error alert displayed',
    );
    await flush(50);
    expect(page2Calls).toBe(1);

    const retryButton = Array.from(errView.host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Retry'),
    );
    expect(retryButton).toBeTruthy();
    await act(async () => {
      retryButton!.click();
    });
    await waitForCondition(
      () => (errView.host.textContent ?? '').includes('Done List Err Page 2'),
      'DonePage recovered after Retry',
    );
    await errView.unmount();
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
