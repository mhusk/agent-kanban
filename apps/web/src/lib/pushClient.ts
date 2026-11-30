import type { CreatePushSubscriptionInput } from '@agent-kanban/shared';
import {
  fetchPushConfig,
  removePushSubscription,
  savePushSubscription,
  sendTestPushNotification,
  type AccessTokenProvider,
} from './api.js';

export type PushPermissionState = NotificationPermission | 'unsupported';

export interface PushCapabilities {
  standalone: boolean;
  notificationSupported: boolean;
  pushSupported: boolean;
  permission: PushPermissionState;
}

export type PushUiState =
  'unconfigured' | 'install_required' | 'unsupported' | 'prompt' | 'granted' | 'denied';

export interface PushSectionCopy {
  state: PushUiState;
  statusLabel: string;
  description: string;
  steps?: readonly string[];
  primaryActionLabel?: string;
  showTestButton: boolean;
  showTurnOffButton: boolean;
}

interface NavigatorWithStandalone extends Navigator {
  standalone?: boolean;
}

export function formatDeviceCount(count: number): string {
  return count === 1 ? '1 device' : `${count} devices`;
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.trim().replace(/-/g, '+').replace(/_/g, '/');
  const paddingLength = (4 - (normalized.length % 4)) % 4;
  const padded = `${normalized}${'='.repeat(paddingLength)}`;

  let binary: string;
  if (typeof atob === 'function') {
    binary = atob(padded);
  } else {
    binary = Buffer.from(padded, 'base64').toString('binary');
  }

  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function resolvePushUiState(params: {
  configured: boolean;
  capabilities: PushCapabilities;
}): PushUiState {
  if (!params.configured) {
    return 'unconfigured';
  }
  if (!params.capabilities.notificationSupported) {
    return 'install_required';
  }
  if (!params.capabilities.pushSupported) {
    return 'unsupported';
  }
  if (params.capabilities.permission === 'granted') {
    return 'granted';
  }
  if (params.capabilities.permission === 'denied') {
    return 'denied';
  }
  return 'prompt';
}

export function describePushUiState(params: {
  configured: boolean;
  capabilities: PushCapabilities;
  subscriptionCount: number;
  unreadCount: number;
}): PushSectionCopy {
  const state = resolvePushUiState({
    configured: params.configured,
    capabilities: params.capabilities,
  });

  switch (state) {
    case 'unconfigured':
      return {
        state,
        statusLabel: 'Unavailable',
        description: 'Home Screen push notifications are not configured on this server.',
        showTestButton: false,
        showTurnOffButton: false,
      };
    case 'install_required':
      return {
        state,
        statusLabel: 'Add to Home Screen',
        description:
          'Install Agent Kanban to your iPhone Home Screen to turn on push alerts and icon badges.',
        steps: [
          'Tap the Share button in Safari.',
          'Tap Add to Home Screen and leave "Open as Web App" turned on.',
          'Open Agent Kanban from the Home Screen icon, then return to Settings.',
        ],
        showTestButton: false,
        showTurnOffButton: false,
      };
    case 'unsupported':
      return {
        state,
        statusLabel: 'Unsupported',
        description: 'This browser does not support Web Push notifications.',
        showTestButton: false,
        showTurnOffButton: false,
      };
    case 'prompt':
      return {
        state,
        statusLabel: 'Off',
        description:
          'Receive due, overdue, unsnooze, follow-up, check-back, and @mention alerts on this device.',
        primaryActionLabel: 'Enable notifications',
        showTestButton: false,
        showTurnOffButton: false,
      };
    case 'granted':
      return {
        state,
        statusLabel: 'Notifications on',
        description: `Active on ${formatDeviceCount(params.subscriptionCount)} · ${params.unreadCount} unread.`,
        showTestButton: true,
        showTurnOffButton: true,
      };
    case 'denied':
      return {
        state,
        statusLabel: 'Blocked',
        description:
          'Notifications are turned off in device or browser Settings. Re-enable notifications for Agent Kanban in iOS Settings (or browser site settings) and reopen the app.',
        showTestButton: false,
        showTurnOffButton: false,
      };
  }
}

export function shouldAckPushOnVisible(
  capabilities: Pick<PushCapabilities, 'notificationSupported' | 'permission'>,
  visibilityState: DocumentVisibilityState | string,
): boolean {
  return (
    visibilityState === 'visible' &&
    capabilities.notificationSupported &&
    capabilities.permission === 'granted'
  );
}

export function extractPushSubscriptionInput(
  subscriptionJson: PushSubscriptionJSON,
): CreatePushSubscriptionInput | null {
  const endpoint = subscriptionJson.endpoint?.trim();
  const p256dh = subscriptionJson.keys?.p256dh?.trim();
  const auth = subscriptionJson.keys?.auth?.trim();
  if (!endpoint || !p256dh || !auth) {
    return null;
  }
  return {
    endpoint,
    keys: {
      p256dh,
      auth,
    },
    expirationTime:
      typeof subscriptionJson.expirationTime === 'number' &&
      Number.isFinite(subscriptionJson.expirationTime)
        ? subscriptionJson.expirationTime
        : null,
  };
}

export function detectPushCapabilities(): PushCapabilities {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      standalone: false,
      notificationSupported: false,
      pushSupported: false,
      permission: 'unsupported',
    };
  }

  const nav = navigator as NavigatorWithStandalone;
  const standalone =
    (typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches) ||
    nav.standalone === true;

  const notificationSupported = typeof Notification !== 'undefined';
  const pushSupported =
    'serviceWorker' in navigator && ('PushManager' in window || 'pushManager' in window);
  const permission: PushPermissionState = notificationSupported
    ? Notification.permission
    : 'unsupported';

  return {
    standalone,
    notificationSupported,
    pushSupported,
    permission,
  };
}

export async function clearLocalAppBadge(): Promise<void> {
  if (typeof navigator === 'undefined') {
    return;
  }
  if (typeof navigator.clearAppBadge === 'function') {
    try {
      await navigator.clearAppBadge();
    } catch {
      // Ignore badge API errors on platforms where clearing is unsupported.
    }
  }
}

async function getActiveRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    return (await navigator.serviceWorker.getRegistration()) ?? null;
  } catch {
    return null;
  }
}

export interface SubscribeDeviceResult {
  subscribed: boolean;
  testSent: boolean;
  testError?: string;
}

/**
 * Must be invoked directly from a user tap/click handler with no `await` before
 * `navigator.serviceWorker.ready` and `pushManager.subscribe` so WebKit keeps
 * the user gesture active.
 */
export async function subscribeCurrentDevice(
  publicKey: string,
  getAccessToken: AccessTokenProvider,
): Promise<SubscribeDeviceResult> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('Service worker is not supported in this browser.');
  }

  const applicationServerKey = urlBase64ToUint8Array(publicKey);
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });

  const payload = extractPushSubscriptionInput(subscription.toJSON());
  if (!payload) {
    throw new Error('Browser returned an incomplete push subscription.');
  }

  await savePushSubscription(getAccessToken, payload);

  try {
    await sendTestPushNotification(getAccessToken);
    return { subscribed: true, testSent: true };
  } catch (error) {
    return {
      subscribed: true,
      testSent: false,
      testError:
        error instanceof Error ? error.message : 'Subscription saved, but test send failed.',
    };
  }
}

export async function unsubscribeCurrentDevice(getAccessToken: AccessTokenProvider): Promise<void> {
  const registration = await getActiveRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  if (subscription) {
    try {
      await removePushSubscription(getAccessToken, subscription.endpoint);
    } finally {
      await subscription.unsubscribe();
    }
  }
  await clearLocalAppBadge();
}

export async function cleanupPushOnSignOut(
  getAccessToken: AccessTokenProvider,
  timeoutMs = 2000,
): Promise<void> {
  const runCleanup = async () => {
    const registration = await getActiveRegistration();
    const subscription = await registration?.pushManager?.getSubscription();
    if (subscription) {
      try {
        await removePushSubscription(getAccessToken, subscription.endpoint);
      } catch {
        // Best-effort cleanup; never block sign-out.
      }
      try {
        await subscription.unsubscribe();
      } catch {
        // Ignore unsubscribe failure during sign-out.
      }
    }
    await clearLocalAppBadge();
  };

  try {
    await Promise.race([
      runCleanup(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // Sign-out must never fail because of push cleanup.
  }
}

export async function resyncPushOnLaunch(getAccessToken: AccessTokenProvider): Promise<void> {
  const capabilities = detectPushCapabilities();
  if (!capabilities.pushSupported) {
    return;
  }

  if (capabilities.permission === 'denied') {
    const registration = await getActiveRegistration();
    const subscription = await registration?.pushManager?.getSubscription();
    if (subscription) {
      try {
        await removePushSubscription(getAccessToken, subscription.endpoint);
      } catch {
        // Ignore network errors while pruning revoked subscriptions.
      }
      try {
        await subscription.unsubscribe();
      } catch {
        // Ignore unsubscribe failure when permission is already revoked.
      }
    }
    await clearLocalAppBadge();
    return;
  }

  if (capabilities.permission !== 'granted') {
    return;
  }

  const config = await fetchPushConfig(getAccessToken);
  if (!config.configured || !config.publicKey) {
    return;
  }

  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(config.publicKey),
    });
  }

  const payload = extractPushSubscriptionInput(subscription.toJSON());
  if (payload) {
    await savePushSubscription(getAccessToken, payload);
  }
}
