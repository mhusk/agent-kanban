/**
 * @vitest-environment happy-dom
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AttachmentWithDownloadUrlSchema,
  CardSchema,
  HouseholdNoteSchema,
  type AttachmentWithDownloadUrl,
  type Card,
  type HouseholdNote,
  type User,
} from '@agent-kanban/shared';
import { createAppQueryClient, DEFAULT_QUERY_STALE_TIME_MS } from '../App.js';
import { AttachmentSection } from '../components/AttachmentSection.js';
import { DesktopCardPanel } from '../components/DesktopCardPanel.js';
import { ShortcutChromeProvider } from '../components/ShortcutChrome.js';
import { ToastProvider } from '../components/ToastProvider.js';
import { ListCursorProvider } from '../hooks/useListKeyboardNav.js';
import { CardDetailPage } from '../pages/CardDetailPage.js';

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

const USERS: User[] = [ALEX];

function makeCard(
  id: string,
  overrides: Partial<{
    title: string;
    description: string;
    linkedNoteIds: string[];
  }> = {},
): Card {
  return CardSchema.parse({
    id,
    title: overrides.title ?? `Card ${id}`,
    description: overrides.description ?? 'Card description',
    status: 'todo',
    sortOrder: 1000,
    pinned: false,
    priorityScore: 50,
    priorityReason: null,
    due: null,
    dueHasTime: false,
    dueFirm: false,
    deferUntil: null,
    recurrence: null,
    waitingOn: null,
    checkBackAt: null,
    tags: ['home'],
    assignedUserIds: [ALEX.id],
    awareUserIds: [ALEX.id],
    visibleToUserIds: [ALEX.id],
    checklists: [],
    links: [],
    linkedNoteIds: overrides.linkedNoteIds ?? [],
    shipments: [],
    commentCount: 0,
    archived: false,
    enteredStatusAt: '2026-01-01T00:00:00.000Z',
    lastTouchedAt: '2026-01-02T00:00:00.000Z',
    createdBy: ALEX.id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  });
}

function makeAttachment(
  id: string,
  overrides: Partial<AttachmentWithDownloadUrl> = {},
): AttachmentWithDownloadUrl {
  return AttachmentWithDownloadUrlSchema.parse({
    id,
    cardId: 'card-1',
    storagePath: `cards/card-1/${id}/photo.jpg`,
    fileName: `${id}.jpg`,
    contentType: 'image/jpeg',
    size: 4096,
    uploadedBy: ALEX.id,
    createdAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  });
}

function makeNote(id: string, title: string): HouseholdNote {
  return HouseholdNoteSchema.parse({
    id,
    title,
    body: `Body for ${title}`,
    tags: [],
    linkedNoteIds: [],
    linkedCardIds: [],
    assignedUserIds: [ALEX.id],
    awareUserIds: [],
    visibleToUserIds: [ALEX.id],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    createdBy: { actorType: 'human', actorId: ALEX.id },
    updatedBy: { actorType: 'human', actorId: ALEX.id },
  });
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

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  });
}

async function waitForCondition(check: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) {
      return;
    }
    await flush(15);
  }
  throw new Error(`Timed out waiting for condition: ${message}`);
}

function renderCardRoute(
  element: ReactNode,
  initialPath: string,
  queryClient: QueryClient = createAppQueryClient(),
) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);

  const mount = async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialPath]}>
            <ToastProvider>
              <ShortcutChromeProvider
                openCheatsheet={() => undefined}
                openQuickEdit={() => undefined}
              >
                <ListCursorProvider>
                  <Routes>
                    <Route path="/cards/:id" element={element} />
                  </Routes>
                </ListCursorProvider>
              </ShortcutChromeProvider>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  };

  return {
    host,
    queryClient,
    mount,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

describe('Card open performance optimizations', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('configures App QueryClient with 30_000ms default staleTime', () => {
    expect(DEFAULT_QUERY_STALE_TIME_MS).toBe(30_000);
    const client = createAppQueryClient();
    expect(client.getDefaultOptions().queries?.staleTime).toBe(30_000);
  });

  it('CardDetailPage seeds cached board card, parallelizes child queries before card resolves, inlines N image URLs, and serves reopen from cache', async () => {
    const queryClient = createAppQueryClient();
    const cachedCard = makeCard('card-1', { title: 'Cached Kitchen Task' });
    const freshCard = makeCard('card-1', { title: 'Fresh Kitchen Task' });
    const futureExpiry = new Date(Date.now() + 15 * 60_000).toISOString();

    const attachments: AttachmentWithDownloadUrl[] = [
      makeAttachment('att-img-1', {
        fileName: 'photo-1.jpg',
        downloadUrl: 'https://storage.example.test/photo-1.jpg?sig=1',
        downloadUrlExpiresAt: futureExpiry,
      }),
      makeAttachment('att-img-2', {
        fileName: 'photo-2.png',
        contentType: 'image/png',
        downloadUrl: 'https://storage.example.test/photo-2.png?sig=2',
        downloadUrlExpiresAt: futureExpiry,
      }),
      makeAttachment('att-img-3', {
        fileName: 'photo-3.webp',
        contentType: 'image/webp',
        downloadUrl: 'https://storage.example.test/photo-3.webp?sig=3',
        downloadUrlExpiresAt: futureExpiry,
      }),
      makeAttachment('att-pdf-1', {
        fileName: 'quote.pdf',
        contentType: 'application/pdf',
      }),
    ];

    // Seed cached board infinite query + household users/connections
    queryClient.setQueryData(['cards', 'board', 'active'], {
      pages: [{ cards: [cachedCard], hasMore: false, nextCursor: null }],
      pageParams: [undefined],
    });
    queryClient.setQueryData(['users'], USERS);
    queryClient.setQueryData(['agent-connections', ALEX.id], []);

    const cardDeferred = deferred<Response>();
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      const fullPath = url.pathname + url.search;
      requestedUrls.push(fullPath);

      if (url.pathname === '/api/tags') {
        return Promise.resolve(jsonResponse({ tags: [] }));
      }
      if (url.pathname === '/api/cards/card-1') {
        return cardDeferred.promise;
      }
      if (url.pathname === '/api/cards/card-1/comments') {
        return Promise.resolve(jsonResponse({ comments: [] }));
      }
      if (url.pathname === '/api/cards/card-1/activity') {
        return Promise.resolve(jsonResponse({ activity: [] }));
      }
      if (url.pathname === '/api/cards/card-1/attachments') {
        return Promise.resolve(jsonResponse({ attachments }));
      }
      throw new Error(`Unexpected fetch: ${fullPath}`);
    });

    const view = renderCardRoute(<CardDetailPage user={ALEX} />, '/cards/card-1', queryClient);
    await view.mount();

    // Cached board card renders immediately in 0 additional round trips
    expect(view.host.textContent).toContain('Cached Kitchen Task');

    // All primary card and child requests start BEFORE GET /api/cards/card-1 resolves
    await waitForCondition(
      () =>
        requestedUrls.includes('/api/cards/card-1') &&
        requestedUrls.includes('/api/cards/card-1/comments') &&
        requestedUrls.includes('/api/cards/card-1/activity') &&
        requestedUrls.includes('/api/cards/card-1/attachments?includeDownloadUrls=true'),
      'all card and child requests dispatched in parallel',
    );

    // Resolve GET /api/cards/card-1
    cardDeferred.resolve(jsonResponse({ card: freshCard }));
    await waitForCondition(
      () =>
        (view.host.textContent ?? '').includes('Fresh Kitchen Task') &&
        queryClient.getQueryState(['card', 'card-1'])?.status === 'success' &&
        queryClient.isFetching() === 0,
      'fresh card rendered and queries settled',
    );
    await flush(30);

    // All 3 image previews render from inline URLs with 0 /download-url requests
    const images = Array.from(view.host.querySelectorAll<HTMLImageElement>('img'));
    expect(images.map((img) => img.getAttribute('src'))).toEqual([
      'https://storage.example.test/photo-1.jpg?sig=1',
      'https://storage.example.test/photo-2.png?sig=2',
      'https://storage.example.test/photo-3.webp?sig=3',
    ]);
    const cardRequests = requestedUrls.filter((u) => u.startsWith('/api/cards/'));
    const downloadUrlCalls = cardRequests.filter((u) => u.includes('/download-url'));
    expect(downloadUrlCalls).toHaveLength(0);
    // Exactly 4 card requests total (card, comments, activity, attachments) instead of 4 + 3 = 7
    expect(cardRequests).toHaveLength(4);

    // Reopening the same card within staleTime issues 0 new fetch calls
    await view.unmount();
    requestedUrls.length = 0;

    const reopened = renderCardRoute(<CardDetailPage user={ALEX} />, '/cards/card-1', queryClient);
    await reopened.mount();
    await flush(40);

    expect(reopened.host.textContent).toContain('Fresh Kitchen Task');
    expect(requestedUrls).toEqual([]);

    await reopened.unmount();
  });

  it('CardDetailPage cold-cache deep-link dispatches card, comments, activity, and attachments in parallel', async () => {
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(['users'], USERS);
    queryClient.setQueryData(['agent-connections', ALEX.id], []);

    const cardDeferred = deferred<Response>();
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      const fullPath = url.pathname + url.search;
      requestedUrls.push(fullPath);

      if (url.pathname === '/api/tags') {
        return Promise.resolve(jsonResponse({ tags: [] }));
      }
      if (url.pathname === '/api/cards/card-cold') {
        return cardDeferred.promise;
      }
      if (url.pathname === '/api/cards/card-cold/comments') {
        return Promise.resolve(jsonResponse({ comments: [] }));
      }
      if (url.pathname === '/api/cards/card-cold/activity') {
        return Promise.resolve(jsonResponse({ activity: [] }));
      }
      if (url.pathname === '/api/cards/card-cold/attachments') {
        return Promise.resolve(jsonResponse({ attachments: [] }));
      }
      throw new Error(`Unexpected fetch: ${fullPath}`);
    });

    const view = renderCardRoute(<CardDetailPage user={ALEX} />, '/cards/card-cold', queryClient);
    await view.mount();

    await waitForCondition(
      () =>
        requestedUrls.includes('/api/cards/card-cold') &&
        requestedUrls.includes('/api/cards/card-cold/comments') &&
        requestedUrls.includes('/api/cards/card-cold/activity') &&
        requestedUrls.includes('/api/cards/card-cold/attachments?includeDownloadUrls=true'),
      'cold-cache deep-link requests started in parallel before card resolves',
    );

    cardDeferred.resolve(jsonResponse({ card: makeCard('card-cold', { title: 'Cold Card' }) }));
    await waitForCondition(
      () => (view.host.textContent ?? '').includes('Cold Card'),
      'cold card rendered',
    );

    await view.unmount();
  });

  it('DesktopCardPanel seeds cached card, parallelizes comments/attachments/linked notes before card resolves, and serves reopen from cache', async () => {
    const queryClient = createAppQueryClient();
    const cachedCard = makeCard('card-2', {
      title: 'Cached Panel Card',
      linkedNoteIds: ['note-1', 'note-2'],
    });
    const note1 = makeNote('note-1', 'Contractor contacts');
    const note2 = makeNote('note-2', 'Paint colors');

    queryClient.setQueryData(['cards', 'board', 'active'], {
      pages: [{ cards: [cachedCard], hasMore: false, nextCursor: null }],
      pageParams: [undefined],
    });
    queryClient.setQueryData(['users'], USERS);
    queryClient.setQueryData(['agent-connections', ALEX.id], []);

    const cardDeferred = deferred<Response>();
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      const fullPath = url.pathname + url.search;
      requestedUrls.push(fullPath);

      if (url.pathname === '/api/cards/card-2') {
        return cardDeferred.promise;
      }
      if (url.pathname === '/api/cards/card-2/comments') {
        return Promise.resolve(jsonResponse({ comments: [] }));
      }
      if (url.pathname === '/api/cards/card-2/attachments') {
        return Promise.resolve(jsonResponse({ attachments: [] }));
      }
      if (url.pathname === '/api/notes/note-1') {
        return Promise.resolve(jsonResponse({ note: note1 }));
      }
      if (url.pathname === '/api/notes/note-2') {
        return Promise.resolve(jsonResponse({ note: note2 }));
      }
      throw new Error(`Unexpected fetch: ${fullPath}`);
    });

    const view = renderCardRoute(
      <DesktopCardPanel user={ALEX} onClose={() => undefined} />,
      '/cards/card-2',
      queryClient,
    );
    await view.mount();

    // Cached card renders immediately before GET /api/cards/card-2 resolves
    expect(view.host.textContent).toContain('Cached Panel Card');

    // Card, comments, attachments, and linked notes all start in parallel
    await waitForCondition(
      () =>
        requestedUrls.includes('/api/cards/card-2') &&
        requestedUrls.includes('/api/cards/card-2/comments') &&
        requestedUrls.includes('/api/cards/card-2/attachments?includeDownloadUrls=true') &&
        requestedUrls.includes('/api/notes/note-1') &&
        requestedUrls.includes('/api/notes/note-2'),
      'desktop panel card, comments, attachments, and notes dispatched in parallel',
    );

    cardDeferred.resolve(jsonResponse({ card: cachedCard }));
    await waitForCondition(
      () =>
        (view.host.textContent ?? '').includes('Contractor contacts') &&
        queryClient.getQueryState(['card', 'card-2'])?.status === 'success' &&
        queryClient.isFetching() === 0,
      'card and linked notes settled in cache',
    );

    // Reopen within staleTime triggers 0 new fetch calls
    await view.unmount();
    requestedUrls.length = 0;

    const reopened = renderCardRoute(
      <DesktopCardPanel user={ALEX} onClose={() => undefined} />,
      '/cards/card-2',
      queryClient,
    );
    await reopened.mount();
    await flush(40);

    expect(reopened.host.textContent).toContain('Cached Panel Card');
    expect(requestedUrls).toEqual([]);

    await reopened.unmount();
  });

  it('AttachmentSection falls back to fetchAttachmentDownloadUrl when inline URL is expired or fails to load', async () => {
    const queryClient = createAppQueryClient();
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const freshAt = new Date(Date.now() + 15 * 60_000).toISOString();

    const expiredImage = makeAttachment('att-expired', {
      fileName: 'expired.jpg',
      downloadUrl: 'https://storage.example.test/expired.jpg?sig=old',
      downloadUrlExpiresAt: expiredAt,
    });
    const brokenInlineImage = makeAttachment('att-broken', {
      fileName: 'broken.jpg',
      downloadUrl: 'https://storage.example.test/broken.jpg?sig=stale',
      downloadUrlExpiresAt: freshAt,
    });

    const downloadUrlCalls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/cards/card-1/attachments') {
        return Promise.resolve(jsonResponse({ attachments: [expiredImage, brokenInlineImage] }));
      }
      if (url.pathname === '/api/cards/card-1/attachments/att-expired/download-url') {
        downloadUrlCalls.push('att-expired');
        return Promise.resolve(
          jsonResponse({
            downloadUrl: 'https://storage.example.test/expired.jpg?sig=fresh',
            expiresAt: freshAt,
            attachment: expiredImage,
          }),
        );
      }
      if (url.pathname === '/api/cards/card-1/attachments/att-broken/download-url') {
        downloadUrlCalls.push('att-broken');
        return Promise.resolve(
          jsonResponse({
            downloadUrl: 'https://storage.example.test/broken.jpg?sig=refreshed',
            expiresAt: freshAt,
            attachment: brokenInlineImage,
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const view = renderCardRoute(
      <AttachmentSection cardId="card-1" />,
      '/cards/card-1',
      queryClient,
    );
    await view.mount();

    // Expired inline URL immediately falls back; fresh inline URL does NOT call /download-url yet
    await waitForCondition(
      () => downloadUrlCalls.includes('att-expired'),
      'expired inline image fetched fallback download URL',
    );
    expect(downloadUrlCalls).toEqual(['att-expired']);

    const brokenImg = view.host.querySelector<HTMLImageElement>('img[alt="broken.jpg"]');
    expect(brokenImg?.getAttribute('src')).toBe(
      'https://storage.example.test/broken.jpg?sig=stale',
    );

    // Simulate image load failure (e.g. expired signed URL) -> triggers fallback fetch
    await act(async () => {
      brokenImg!.dispatchEvent(new Event('error'));
    });

    await waitForCondition(
      () =>
        view.host.querySelector<HTMLImageElement>('img[alt="broken.jpg"]')?.getAttribute('src') ===
        'https://storage.example.test/broken.jpg?sig=refreshed',
      'broken inline image recovered via fallback download URL',
    );
    expect(downloadUrlCalls).toEqual(['att-expired', 'att-broken']);

    await view.unmount();
  });

  it('shows existing 404 error view and ignores failed child queries when card fetch fails', async () => {
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(['users'], USERS);
    queryClient.setQueryData(['agent-connections', ALEX.id], []);

    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ error: { code: 'NOT_FOUND', message: 'Card not found' } }, 404),
      ),
    );

    const detailView = renderCardRoute(
      <CardDetailPage user={ALEX} />,
      '/cards/missing-card',
      queryClient,
    );
    await detailView.mount();
    await waitForCondition(
      () => (detailView.host.textContent ?? '').includes('Card not found'),
      'CardDetailPage 404 view rendered',
    );
    await detailView.unmount();

    const panelView = renderCardRoute(
      <DesktopCardPanel user={ALEX} onClose={() => undefined} />,
      '/cards/missing-card',
      createAppQueryClient(),
    );
    await panelView.mount();
    await waitForCondition(
      () => (panelView.host.textContent ?? '').includes('Card not found'),
      'DesktopCardPanel 404 view rendered',
    );
    await panelView.unmount();
  });
});
