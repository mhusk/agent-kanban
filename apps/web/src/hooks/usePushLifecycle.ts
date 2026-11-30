import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ackPushNotifications, type AccessTokenProvider } from '../lib/api.js';
import {
  clearLocalAppBadge,
  detectPushCapabilities,
  resyncPushOnLaunch,
  shouldAckPushOnVisible,
} from '../lib/pushClient.js';

export const PUSH_CONFIG_QUERY_KEY = ['push-config'] as const;

export function usePushLifecycle(userId: string, getAccessToken: AccessTokenProvider): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    let active = true;

    const ackIfVisibleAndGranted = async () => {
      const capabilities = detectPushCapabilities();
      if (!shouldAckPushOnVisible(capabilities, document.visibilityState)) {
        return;
      }
      try {
        await ackPushNotifications(getAccessToken);
        await clearLocalAppBadge();
        if (active) {
          void queryClient.invalidateQueries({ queryKey: PUSH_CONFIG_QUERY_KEY });
        }
      } catch {
        // Best-effort ack on focus/visibility.
      }
    };

    const syncOnMount = async () => {
      try {
        await resyncPushOnLaunch(getAccessToken);
        if (active) {
          void queryClient.invalidateQueries({ queryKey: PUSH_CONFIG_QUERY_KEY });
        }
      } catch {
        // Best-effort launch resync.
      }
      await ackIfVisibleAndGranted();
    };

    void syncOnMount();

    const onVisibilityChange = () => {
      void ackIfVisibleAndGranted();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [getAccessToken, queryClient, userId]);
}
