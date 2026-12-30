import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PushConfigResponse } from '@agent-kanban/shared';
import { ackPushNotifications, type AccessTokenProvider } from '../lib/api.js';
import {
  clearLocalAppBadge,
  detectPushCapabilities,
  resyncPushOnLaunch,
  shouldAckPushOnVisible,
} from '../lib/pushClient.js';

export const PUSH_CONFIG_QUERY_KEY = ['push-config'] as const;
export const PUSH_VISIBILITY_ACK_COOLDOWN_MS = 60_000;

export function usePushLifecycle(userId: string, getAccessToken: AccessTokenProvider): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    let active = true;
    let lastAckAtMs = 0;

    const ackIfVisibleAndGranted = async (options?: { enforceCooldown?: boolean }) => {
      const capabilities = detectPushCapabilities();
      if (!shouldAckPushOnVisible(capabilities, document.visibilityState)) {
        return;
      }

      if (options?.enforceCooldown) {
        const cachedConfig = queryClient.getQueryData<PushConfigResponse>(PUSH_CONFIG_QUERY_KEY);
        if (
          cachedConfig?.unreadCount === 0 &&
          Date.now() - lastAckAtMs < PUSH_VISIBILITY_ACK_COOLDOWN_MS
        ) {
          await clearLocalAppBadge();
          return;
        }
      }

      try {
        const result = await ackPushNotifications(getAccessToken);
        lastAckAtMs = Date.now();
        await clearLocalAppBadge();
        if (active) {
          queryClient.setQueryData<PushConfigResponse>(PUSH_CONFIG_QUERY_KEY, (prev) =>
            prev ? { ...prev, unreadCount: result.unreadCount } : prev,
          );
        }
      } catch {
        // Best-effort ack on focus/visibility.
      }
    };

    const syncOnMount = async () => {
      let fetchedConfig: PushConfigResponse | null = null;
      try {
        const result = await resyncPushOnLaunch(getAccessToken, userId);
        fetchedConfig = result.config;
        if (active && fetchedConfig) {
          queryClient.setQueryData<PushConfigResponse>(PUSH_CONFIG_QUERY_KEY, fetchedConfig);
        }
      } catch {
        // Best-effort launch resync.
      }

      if (!active) {
        return;
      }

      if (fetchedConfig && fetchedConfig.unreadCount === 0) {
        const capabilities = detectPushCapabilities();
        if (shouldAckPushOnVisible(capabilities, document.visibilityState)) {
          lastAckAtMs = Date.now();
          await clearLocalAppBadge();
        }
        return;
      }

      await ackIfVisibleAndGranted({ enforceCooldown: false });
    };

    void syncOnMount();

    const onVisibilityChange = () => {
      void ackIfVisibleAndGranted({ enforceCooldown: true });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [getAccessToken, queryClient, userId]);
}
