/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushConfigResponse } from '@agent-kanban/shared';

const apiMocks = vi.hoisted(() => ({
  ackPushNotifications: vi.fn(),
}));

const pushClientMocks = vi.hoisted(() => ({
  clearLocalAppBadge: vi.fn(),
  detectPushCapabilities: vi.fn(),
  resyncPushOnLaunch: vi.fn(),
  shouldAckPushOnVisible: vi.fn(),
}));

vi.mock('../lib/api.js', () => ({
  ackPushNotifications: apiMocks.ackPushNotifications,
}));

vi.mock('../lib/pushClient.js', () => ({
  clearLocalAppBadge: pushClientMocks.clearLocalAppBadge,
  detectPushCapabilities: pushClientMocks.detectPushCapabilities,
  resyncPushOnLaunch: pushClientMocks.resyncPushOnLaunch,
  shouldAckPushOnVisible: pushClientMocks.shouldAckPushOnVisible,
}));

import {
  PUSH_CONFIG_QUERY_KEY,
  PUSH_VISIBILITY_ACK_COOLDOWN_MS,
  usePushLifecycle,
} from '../hooks/usePushLifecycle.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function LifecycleHarness({
  userId,
  getAccessToken,
}: {
  userId: string;
  getAccessToken: () => Promise<string>;
}) {
  usePushLifecycle(userId, getAccessToken);
  return null;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('usePushLifecycle', () => {
  const getAccessToken = vi.fn().mockResolvedValue('test-token');
  let queryClient: QueryClient;
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  function setVisibilityState(state: DocumentVisibilityState) {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => state,
    });
  }

  async function mountHook(userId = 'user-alex') {
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(LifecycleHarness, { userId, getAccessToken }),
        ),
      );
    });
    await flushMicrotasks();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    vi.clearAllMocks();

    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    setVisibilityState('visible');
    pushClientMocks.clearLocalAppBadge.mockResolvedValue(undefined);
    pushClientMocks.detectPushCapabilities.mockReturnValue({
      standalone: true,
      notificationSupported: true,
      pushSupported: true,
      permission: 'granted',
    });
    pushClientMocks.shouldAckPushOnVisible.mockImplementation(
      (caps: { notificationSupported: boolean; permission: string }, visibility: string) =>
        visibility === 'visible' && caps.notificationSupported && caps.permission === 'granted',
    );
    apiMocks.ackPushNotifications.mockResolvedValue({ unreadCount: 0 });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    queryClient.clear();
    vi.useRealTimers();
  });

  it('writes config via setQueryData and skips ack on mount when unreadCount is 0', async () => {
    const config: PushConfigResponse = {
      configured: true,
      publicKey: 'AAAA',
      subscriptionCount: 1,
      unreadCount: 0,
    };
    pushClientMocks.resyncPushOnLaunch.mockResolvedValue({ config, synced: false });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await mountHook('user-alex');

    expect(pushClientMocks.resyncPushOnLaunch).toHaveBeenCalledWith(getAccessToken, 'user-alex');
    expect(queryClient.getQueryData(PUSH_CONFIG_QUERY_KEY)).toEqual(config);
    expect(apiMocks.ackPushNotifications).not.toHaveBeenCalled();
    expect(pushClientMocks.clearLocalAppBadge).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('acks on mount when unreadCount > 0 and updates cache in place without invalidating', async () => {
    const config: PushConfigResponse = {
      configured: true,
      publicKey: 'AAAA',
      subscriptionCount: 1,
      unreadCount: 3,
    };
    pushClientMocks.resyncPushOnLaunch.mockResolvedValue({ config, synced: false });
    apiMocks.ackPushNotifications.mockResolvedValue({ unreadCount: 0 });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await mountHook('user-alex');

    expect(apiMocks.ackPushNotifications).toHaveBeenCalledTimes(1);
    expect(pushClientMocks.clearLocalAppBadge).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(PUSH_CONFIG_QUERY_KEY)).toEqual({
      ...config,
      unreadCount: 0,
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('throttles visibilitychange acks during cooldown when cached unreadCount is 0 and allows ack after cooldown', async () => {
    const config: PushConfigResponse = {
      configured: true,
      publicKey: 'AAAA',
      subscriptionCount: 1,
      unreadCount: 0,
    };
    pushClientMocks.resyncPushOnLaunch.mockResolvedValue({ config, synced: false });

    await mountHook('user-alex');
    expect(apiMocks.ackPushNotifications).not.toHaveBeenCalled();
    expect(pushClientMocks.clearLocalAppBadge).toHaveBeenCalledTimes(1);

    // Tab returns within cooldown -> clears badge locally, skips POST /api/push/ack.
    vi.advanceTimersByTime(PUSH_VISIBILITY_ACK_COOLDOWN_MS - 1_000);
    setVisibilityState('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(apiMocks.ackPushNotifications).not.toHaveBeenCalled();
    expect(pushClientMocks.clearLocalAppBadge).toHaveBeenCalledTimes(2);

    // Tab returns after cooldown expires -> calls POST /api/push/ack and updates cache in place.
    vi.advanceTimersByTime(1_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(apiMocks.ackPushNotifications).toHaveBeenCalledTimes(1);
    expect(pushClientMocks.clearLocalAppBadge).toHaveBeenCalledTimes(3);
    expect(queryClient.getQueryData(PUSH_CONFIG_QUERY_KEY)).toEqual({
      ...config,
      unreadCount: 0,
    });
  });

  it('acks immediately on visibilitychange within cooldown if cached unreadCount > 0', async () => {
    const config: PushConfigResponse = {
      configured: true,
      publicKey: 'AAAA',
      subscriptionCount: 1,
      unreadCount: 0,
    };
    pushClientMocks.resyncPushOnLaunch.mockResolvedValue({ config, synced: false });

    await mountHook('user-alex');
    expect(apiMocks.ackPushNotifications).not.toHaveBeenCalled();

    // Simulate cache reflecting unread notifications.
    queryClient.setQueryData<PushConfigResponse>(PUSH_CONFIG_QUERY_KEY, {
      ...config,
      unreadCount: 2,
    });

    vi.advanceTimersByTime(5_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(apiMocks.ackPushNotifications).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(PUSH_CONFIG_QUERY_KEY)).toEqual({
      ...config,
      unreadCount: 0,
    });
  });
});
