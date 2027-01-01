/**
 * @vitest-environment happy-dom
 */
import { CardSchema, type AgentConnection, type Card, type User } from '@agent-kanban/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  changeCardStatus: vi.fn(),
  fetchAgentConnections: vi.fn(),
  fetchCard: vi.fn(),
  fetchCardComments: vi.fn(),
  fetchHouseholdUsers: vi.fn(),
}));

const getAccessToken = vi.hoisted(() => vi.fn().mockResolvedValue('test-token'));

vi.mock('../lib/auth.js', () => ({
  useAppAuth: () => ({ getAccessToken }),
}));

vi.mock('../lib/api.js', () => ({
  changeCardStatus: apiMocks.changeCardStatus,
  fetchAgentConnections: apiMocks.fetchAgentConnections,
  fetchCard: apiMocks.fetchCard,
  fetchCardComments: apiMocks.fetchCardComments,
  fetchHouseholdUsers: apiMocks.fetchHouseholdUsers,
}));

import { useCardDetailData } from '../hooks/useCardDetailData.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ALEX: User = {
  id: 'user-alex',
  workosUserId: 'workos_alex',
  email: 'alex@example.test',
  displayName: 'Alex Rivera',
  handle: 'Alex',
  role: 'admin',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const SAM: User = {
  id: 'user-sam',
  workosUserId: 'workos_sam',
  email: 'sam@example.test',
  displayName: 'Sam Rivera',
  handle: 'Sam',
  role: 'member',
  createdAt: '2026-01-02T00:00:00.000Z',
};

const CONNECTIONS: AgentConnection[] = [
  {
    id: 'conn-active',
    ownerUserId: ALEX.id,
    platform: 'Helper',
    defaultAgentName: null,
    handle: 'HelperBot',
    authType: 'oauth',
    keyPrefix: null,
    oauthClientId: null,
    oauthApplicationId: null,
    lastUsedAt: null,
    revokedUpstream: false,
    revoked: false,
    rotatedAt: null,
    createdAt: '2026-12-20T12:00:00.000Z',
  },
  {
    id: 'conn-revoked',
    ownerUserId: ALEX.id,
    platform: 'Retired',
    defaultAgentName: null,
    handle: 'RetiredBot',
    authType: 'oauth',
    keyPrefix: null,
    oauthClientId: null,
    oauthApplicationId: null,
    lastUsedAt: null,
    revokedUpstream: false,
    revoked: true,
    rotatedAt: null,
    createdAt: '2026-12-19T12:00:00.000Z',
  },
];

function makeCard(overrides: Partial<Card> = {}): Card {
  return CardSchema.parse({
    id: 'card-1',
    title: 'Inspect furnace filter',
    description: '',
    status: 'todo',
    tags: [],
    assignedUserIds: [ALEX.id],
    awareUserIds: [],
    visibleToUserIds: [ALEX.id],
    priorityScore: null,
    priorityReason: null,
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    checklists: [],
    links: [],
    commentCount: 0,
    archived: false,
    enteredStatusAt: '2026-12-01T12:00:00.000Z',
    lastTouchedAt: '2026-12-01T12:00:00.000Z',
    createdBy: ALEX.id,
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

describe('useCardDetailData', () => {
  let queryClient: QueryClient;
  let host: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useCardDetailData> | null;

  function Harness({
    cardId,
    onStatusSuccess,
    onStatusError,
  }: {
    cardId: string;
    onStatusSuccess?: (card: Card) => void;
    onStatusError?: (err: unknown) => void;
  }) {
    latest = useCardDetailData({
      cardId,
      user: ALEX,
      onStatusSuccess,
      onStatusError,
    });
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    latest = null;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    apiMocks.fetchCard.mockResolvedValue(makeCard());
    apiMocks.fetchHouseholdUsers.mockResolvedValue([ALEX, SAM]);
    apiMocks.fetchAgentConnections.mockResolvedValue(CONNECTIONS);
    apiMocks.fetchCardComments.mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    queryClient.clear();
  });

  async function mount(
    props: {
      cardId?: string;
      onStatusSuccess?: (card: Card) => void;
      onStatusError?: (err: unknown) => void;
    } = {},
  ) {
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Harness, { cardId: props.cardId ?? 'card-1', ...props }),
        ),
      );
    });
    await waitFor(
      () =>
        latest !== null &&
        latest.cardQuery.isSuccess &&
        latest.usersQuery.isSuccess &&
        latest.connectionsQuery.isSuccess,
      'Timed out waiting for card detail queries to load',
    );
  }

  it('loads shared queries and derives mention handles, usersById, and invalidation', async () => {
    await mount();

    expect(latest?.card?.id).toBe('card-1');
    expect(latest?.users).toEqual([ALEX, SAM]);
    expect(latest?.mentionUsers).toEqual([ALEX, SAM]);
    expect(latest?.mentionConnections).toEqual(CONNECTIONS);
    expect(Array.from(latest?.knownHandles ?? []).sort()).toEqual(['alex', 'helperbot', 'sam']);
    expect(latest?.usersById.get(SAM.id)).toEqual(SAM);

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    await latest?.invalidateCardData();
    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys).toContainEqual(['card', 'card-1']);
    expect(invalidatedKeys).toContainEqual(['card-comments', 'card-1']);
    expect(invalidatedKeys).toContainEqual(['card-attachments', 'card-1']);
    expect(invalidatedKeys).toContainEqual(['card-activity', 'card-1']);
    expect(invalidatedKeys).toContainEqual(['cards']);
  });

  it('falls back to the current user for mentionUsers when users query is empty', async () => {
    apiMocks.fetchHouseholdUsers.mockResolvedValue([]);
    apiMocks.fetchAgentConnections.mockResolvedValue([]);

    await mount();

    expect(latest?.mentionUsers).toEqual([ALEX]);
    expect(Array.from(latest?.knownHandles ?? [])).toEqual(['alex']);
  });

  it('reads current.updatedAt from cache in statusMutation, updates optimistically, and calls onStatusSuccess', async () => {
    const onStatusSuccess = vi.fn();
    const onStatusError = vi.fn();
    let resolveStatus!: (card: Card) => void;
    apiMocks.changeCardStatus.mockImplementation(
      () =>
        new Promise<Card>((resolve) => {
          resolveStatus = resolve;
        }),
    );

    await mount({ onStatusSuccess, onStatusError });

    const refreshed = makeCard({ updatedAt: '2026-12-05T15:00:00.000Z' });
    queryClient.setQueryData(['card', 'card-1'], refreshed);

    act(() => {
      latest?.statusMutation.mutate('doing');
    });
    await waitFor(
      () =>
        apiMocks.changeCardStatus.mock.calls.length === 1 &&
        queryClient.getQueryData<Card>(['card', 'card-1'])?.status === 'doing',
      'Timed out waiting for optimistic status update',
    );

    expect(queryClient.getQueryData<Card>(['card', 'card-1'])?.status).toBe('doing');
    expect(apiMocks.changeCardStatus).toHaveBeenCalledWith(getAccessToken, 'card-1', 'doing', {
      ifUpdatedAt: '2026-12-05T15:00:00.000Z',
    });

    const serverCard = makeCard({ status: 'doing', updatedAt: '2026-12-05T15:05:00.000Z' });
    apiMocks.fetchCard.mockResolvedValue(serverCard);
    resolveStatus(serverCard);
    await waitFor(
      () => onStatusSuccess.mock.calls.length === 1,
      'Timed out waiting for statusMutation success',
    );

    expect(queryClient.getQueryData<Card>(['card', 'card-1'])).toEqual(serverCard);
    expect(onStatusSuccess).toHaveBeenCalledWith(serverCard);
    expect(onStatusError).not.toHaveBeenCalled();
  });

  it('rolls back previousCard and invokes onStatusError when statusMutation fails', async () => {
    const onStatusSuccess = vi.fn();
    const onStatusError = vi.fn();
    const failure = new Error('Conflict');
    apiMocks.changeCardStatus.mockRejectedValue(failure);

    await mount({ onStatusSuccess, onStatusError });

    act(() => {
      latest?.statusMutation.mutate('blocked');
    });
    await waitFor(
      () => onStatusError.mock.calls.length === 1,
      'Timed out waiting for statusMutation error',
    );

    expect(queryClient.getQueryData<Card>(['card', 'card-1'])?.status).toBe('todo');
    expect(onStatusError).toHaveBeenCalledWith(failure);
    expect(onStatusSuccess).not.toHaveBeenCalled();
  });
});
