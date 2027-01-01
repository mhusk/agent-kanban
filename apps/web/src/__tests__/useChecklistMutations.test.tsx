/**
 * @vitest-environment happy-dom
 */
import { CardSchema, type Card } from '@agent-kanban/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  addChecklistItem: vi.fn(),
  deleteChecklistItem: vi.fn(),
  updateChecklistItem: vi.fn(),
}));

const getAccessToken = vi.hoisted(() => vi.fn().mockResolvedValue('test-token'));

vi.mock('../lib/auth.js', () => ({
  useAppAuth: () => ({ getAccessToken }),
}));

vi.mock('../lib/api.js', () => ({
  addChecklistItem: apiMocks.addChecklistItem,
  deleteChecklistItem: apiMocks.deleteChecklistItem,
  updateChecklistItem: apiMocks.updateChecklistItem,
}));

import { useChecklistMutations } from '../hooks/useChecklistMutations.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeCard(overrides: Partial<Card> = {}): Card {
  return CardSchema.parse({
    id: 'card-1',
    title: 'Monthly maintenance',
    description: '',
    status: 'todo',
    tags: [],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    priorityScore: null,
    priorityReason: null,
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    checklists: [
      {
        id: 'chk-1',
        title: 'Steps',
        items: [
          { id: 'item-1', text: 'Replace filter', checked: false, declined: false, due: null },
        ],
      },
    ],
    links: [],
    commentCount: 0,
    archived: false,
    enteredStatusAt: '2026-12-01T12:00:00.000Z',
    lastTouchedAt: '2026-12-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-12-01T12:00:00.000Z',
    updatedAt: '2026-12-01T12:00:00.000Z',
    searchTokens: [],
    ...overrides,
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function waitFor(
  predicate: () => boolean,
  message = 'Timed out waiting for condition',
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) {
      return;
    }
    await flush();
  }
  throw new Error(message);
}

describe('useChecklistMutations', () => {
  let queryClient: QueryClient;
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useChecklistMutations> | null;
  let invalidateCardData: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let onError: ReturnType<typeof vi.fn<(err: unknown) => void>>;
  let onClearError: ReturnType<typeof vi.fn<() => void>>;

  function Harness() {
    latest = useChecklistMutations({
      cardId: 'card-1',
      invalidateCardData,
      onError,
      onClearError,
    });
    return null;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    latest = null;
    invalidateCardData = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    onError = vi.fn<(err: unknown) => void>();
    onClearError = vi.fn<() => void>();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['card', 'card-1'], makeCard());

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness)),
      );
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    queryClient.clear();
  });

  it('tracks pendingItemMarks, patches optimistically, and clears marks on toggle success', async () => {
    let resolveToggle!: (result: { card: Card }) => void;
    apiMocks.updateChecklistItem.mockImplementation(
      () =>
        new Promise<{ card: Card }>((resolve) => {
          resolveToggle = resolve;
        }),
    );

    act(() => {
      latest?.toggleItem({
        checklistId: 'chk-1',
        itemId: 'item-1',
        checked: true,
        declined: false,
      });
    });

    expect(latest?.pendingItemMarks).toEqual({
      'item-1': { checked: true, declined: false },
    });
    await waitFor(
      () =>
        queryClient.getQueryData<Card>(['card', 'card-1'])?.checklists[0]?.items[0]?.checked ===
        true,
      'Timed out waiting for optimistic toggle update',
    );
    expect(
      queryClient.getQueryData<Card>(['card', 'card-1'])?.checklists[0]?.items[0]?.checked,
    ).toBe(true);

    const serverCard = makeCard({
      updatedAt: '2026-12-02T12:00:00.000Z',
      checklists: [
        {
          id: 'chk-1',
          title: 'Steps',
          items: [
            { id: 'item-1', text: 'Replace filter', checked: true, declined: false, due: null },
          ],
        },
      ],
    });
    resolveToggle({ card: serverCard });
    await waitFor(
      () =>
        Object.keys(latest?.pendingItemMarks ?? {}).length === 0 &&
        invalidateCardData.mock.calls.length === 1,
      'Timed out waiting for toggle success',
    );

    expect(latest?.pendingItemMarks).toEqual({});
    expect(queryClient.getQueryData<Card>(['card', 'card-1'])).toEqual(serverCard);
    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(invalidateCardData).toHaveBeenCalledTimes(1);
  });

  it('rolls back cache and clears pendingItemMarks on toggle error', async () => {
    const failure = new Error('Network error');
    apiMocks.updateChecklistItem.mockRejectedValue(failure);

    act(() => {
      latest?.toggleItem({
        checklistId: 'chk-1',
        itemId: 'item-1',
        checked: true,
        declined: false,
      });
    });
    await waitFor(
      () => onError.mock.calls.length === 1 && invalidateCardData.mock.calls.length === 1,
      'Timed out waiting for toggle error',
    );

    expect(latest?.pendingItemMarks).toEqual({});
    expect(
      queryClient.getQueryData<Card>(['card', 'card-1'])?.checklists[0]?.items[0]?.checked,
    ).toBe(false);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(invalidateCardData).toHaveBeenCalledTimes(1);
  });

  it('optimistically updates item due date and rolls back on error', async () => {
    const failure = new Error('Due update failed');
    apiMocks.updateChecklistItem.mockRejectedValue(failure);

    act(() => {
      latest?.updateItemDueMutation.mutate({
        checklistId: 'chk-1',
        itemId: 'item-1',
        due: '2026-12-10',
      });
    });
    await waitFor(
      () => onError.mock.calls.length === 1 && invalidateCardData.mock.calls.length === 1,
      'Timed out waiting for due update error',
    );

    expect(
      queryClient.getQueryData<Card>(['card', 'card-1'])?.checklists[0]?.items[0]?.due,
    ).toBeNull();
    expect(onError).toHaveBeenCalledWith(failure);
    expect(invalidateCardData).toHaveBeenCalledTimes(1);
  });

  it('clears itemDrafts and updates card cache on addChecklistItemMutation success', async () => {
    const updatedCard = makeCard({
      checklists: [
        {
          id: 'chk-1',
          title: 'Steps',
          items: [
            { id: 'item-1', text: 'Replace filter', checked: false, declined: false, due: null },
            { id: 'item-2', text: 'Reset timer', checked: false, declined: false, due: null },
          ],
        },
      ],
    });
    apiMocks.addChecklistItem.mockResolvedValue({ card: updatedCard });

    act(() => {
      latest?.setItemDrafts({ 'chk-1': 'Reset timer' });
    });
    expect(latest?.itemDrafts['chk-1']).toBe('Reset timer');

    act(() => {
      latest?.addChecklistItemMutation.mutate({ checklistId: 'chk-1', text: 'Reset timer' });
    });
    await waitFor(
      () => invalidateCardData.mock.calls.length === 1,
      'Timed out waiting for addChecklistItemMutation success',
    );

    expect(latest?.itemDrafts['chk-1']).toBe('');
    expect(queryClient.getQueryData<Card>(['card', 'card-1'])).toEqual(updatedCard);
    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(invalidateCardData).toHaveBeenCalledTimes(1);
  });

  it('writes result.card to query cache before calling invalidateCardData on deleteItemMutation', async () => {
    const updatedCard = makeCard({
      checklists: [{ id: 'chk-1', title: 'Steps', items: [] }],
    });
    const callOrder: string[] = [];
    const setQueryDataSpy = vi
      .spyOn(queryClient, 'setQueryData')
      .mockImplementation((key, updater) => {
        callOrder.push(`setQueryData:${JSON.stringify(key)}`);
        return QueryClient.prototype.setQueryData.call(queryClient, key, updater);
      });
    invalidateCardData.mockImplementation(async () => {
      callOrder.push('invalidateCardData');
    });
    apiMocks.deleteChecklistItem.mockResolvedValue({ card: updatedCard });

    act(() => {
      latest?.deleteItemMutation.mutate({ checklistId: 'chk-1', itemId: 'item-1' });
    });
    await waitFor(
      () => invalidateCardData.mock.calls.length === 1,
      'Timed out waiting for deleteItemMutation success',
    );

    expect(queryClient.getQueryData<Card>(['card', 'card-1'])).toEqual(updatedCard);
    expect(callOrder).toEqual(['setQueryData:["card","card-1"]', 'invalidateCardData']);
    expect(onClearError).toHaveBeenCalledTimes(1);
    setQueryDataSpy.mockRestore();
  });
});
