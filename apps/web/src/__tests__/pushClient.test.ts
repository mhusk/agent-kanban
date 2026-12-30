/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushConfigResponse } from '@agent-kanban/shared';

const apiMocks = vi.hoisted(() => ({
  fetchPushConfig: vi.fn(),
  savePushSubscription: vi.fn(),
  removePushSubscription: vi.fn(),
  sendTestPushNotification: vi.fn(),
}));

vi.mock('../lib/api.js', () => ({
  fetchPushConfig: apiMocks.fetchPushConfig,
  savePushSubscription: apiMocks.savePushSubscription,
  removePushSubscription: apiMocks.removePushSubscription,
  sendTestPushNotification: apiMocks.sendTestPushNotification,
}));

import {
  buildPushSubscriptionFingerprint,
  cleanupPushOnSignOut,
  clearSyncedPushFingerprint,
  describePushUiState,
  extractPushSubscriptionInput,
  formatDeviceCount,
  getSyncedPushFingerprint,
  resolvePushUiState,
  resyncPushOnLaunch,
  setSyncedPushFingerprint,
  shouldAckPushOnVisible,
  subscribeCurrentDevice,
  unsubscribeCurrentDevice,
  urlBase64ToUint8Array,
  type PushCapabilities,
} from '../lib/pushClient.js';

function caps(overrides: Partial<PushCapabilities> = {}): PushCapabilities {
  return {
    standalone: true,
    notificationSupported: true,
    pushSupported: true,
    permission: 'default',
    ...overrides,
  };
}

describe('pushClient state helpers', () => {
  it('resolves and describes all six notification UI states', () => {
    const unconfigured = describePushUiState({
      configured: false,
      capabilities: caps({ permission: 'default' }),
      hasLocalSubscription: false,
      subscriptionCount: 0,
      unreadCount: 0,
    });
    expect(unconfigured.state).toBe('unconfigured');
    expect(unconfigured.statusLabel).toBe('Unavailable');
    expect(unconfigured.primaryActionLabel).toBeUndefined();

    const installRequired = describePushUiState({
      configured: true,
      capabilities: caps({
        standalone: false,
        notificationSupported: false,
        pushSupported: false,
        permission: 'unsupported',
      }),
      hasLocalSubscription: false,
      subscriptionCount: 0,
      unreadCount: 0,
    });
    expect(installRequired.state).toBe('install_required');
    expect(installRequired.statusLabel).toBe('Add to Home Screen');
    expect(installRequired.steps).toHaveLength(3);
    expect(installRequired.steps?.join(' ')).toContain('Open as Web App');
    expect(installRequired.primaryActionLabel).toBeUndefined();

    const unsupported = describePushUiState({
      configured: true,
      capabilities: caps({
        notificationSupported: true,
        pushSupported: false,
        permission: 'default',
      }),
      hasLocalSubscription: false,
      subscriptionCount: 0,
      unreadCount: 0,
    });
    expect(unsupported.state).toBe('unsupported');
    expect(unsupported.primaryActionLabel).toBeUndefined();

    const prompt = describePushUiState({
      configured: true,
      capabilities: caps({ permission: 'default' }),
      hasLocalSubscription: false,
      subscriptionCount: 0,
      unreadCount: 0,
    });
    expect(prompt.state).toBe('prompt');
    expect(prompt.primaryActionLabel).toBe('Enable notifications');
    expect(prompt.showTestButton).toBe(false);
    expect(prompt.showTurnOffButton).toBe(false);

    const grantedOne = describePushUiState({
      configured: true,
      capabilities: caps({ permission: 'granted' }),
      hasLocalSubscription: true,
      subscriptionCount: 1,
      unreadCount: 2,
    });
    expect(grantedOne.state).toBe('granted');
    expect(grantedOne.statusLabel).toBe('Notifications on');
    expect(grantedOne.description).toContain('1 device');
    expect(grantedOne.description).toContain('2 unread');
    expect(grantedOne.showTestButton).toBe(true);
    expect(grantedOne.showTurnOffButton).toBe(true);

    const grantedTwo = describePushUiState({
      configured: true,
      capabilities: caps({ permission: 'granted' }),
      hasLocalSubscription: true,
      subscriptionCount: 2,
      unreadCount: 0,
    });
    expect(grantedTwo.description).toContain('2 devices');
    expect(grantedTwo.description).toContain('0 unread');

    const denied = describePushUiState({
      configured: true,
      capabilities: caps({ permission: 'denied' }),
      hasLocalSubscription: false,
      subscriptionCount: 0,
      unreadCount: 0,
    });
    expect(denied.state).toBe('denied');
    expect(denied.statusLabel).toBe('Blocked');
    expect(denied.description).toContain('iOS Settings');
    expect(denied.primaryActionLabel).toBeUndefined();
    expect(
      resolvePushUiState({
        configured: true,
        capabilities: caps({ permission: 'denied' }),
        hasLocalSubscription: false,
        subscriptionCount: 0,
      }),
    ).toBe('denied');
  });

  it('requires both a local subscription and server subscriptionCount > 0 before showing Notifications on', () => {
    const grantedWithoutSub = describePushUiState({
      configured: true,
      capabilities: caps({ permission: 'granted' }),
      hasLocalSubscription: false,
      subscriptionCount: 0,
      unreadCount: 0,
    });
    expect(grantedWithoutSub.state).toBe('prompt');
    expect(grantedWithoutSub.statusLabel).toBe('Off');
    expect(grantedWithoutSub.primaryActionLabel).toBe('Enable notifications');
    expect(grantedWithoutSub.showTestButton).toBe(false);

    const grantedWithoutServerRow = describePushUiState({
      configured: true,
      capabilities: caps({ permission: 'granted' }),
      hasLocalSubscription: true,
      subscriptionCount: 0,
      unreadCount: 0,
    });
    expect(grantedWithoutServerRow.state).toBe('prompt');
    expect(grantedWithoutServerRow.primaryActionLabel).toBe('Enable notifications');
    expect(grantedWithoutServerRow.showTestButton).toBe(false);

    const grantedOnOtherDeviceOnly = describePushUiState({
      configured: true,
      capabilities: caps({ permission: 'granted' }),
      hasLocalSubscription: false,
      subscriptionCount: 1,
      unreadCount: 0,
    });
    expect(grantedOnOtherDeviceOnly.state).toBe('prompt');
    expect(grantedOnOtherDeviceOnly.statusLabel).toBe('Off on this device');
    expect(grantedOnOtherDeviceOnly.description).toContain('1 device');
    expect(grantedOnOtherDeviceOnly.primaryActionLabel).toBe('Enable notifications');
    expect(grantedOnOtherDeviceOnly.showTestButton).toBe(false);
  });

  it('formats singular and plural device counts', () => {
    expect(formatDeviceCount(0)).toBe('0 devices');
    expect(formatDeviceCount(1)).toBe('1 device');
    expect(formatDeviceCount(3)).toBe('3 devices');
  });

  it('decodes URL-safe base64 VAPID public keys to Uint8Array', () => {
    // Bytes [0xfb, 0xef, 0xbe] -> base64url "----"
    const decoded = urlBase64ToUint8Array('--__');
    expect(Array.from(decoded)).toEqual([0xfb, 0xef, 0xff]);
  });

  it('acks on visibility only when Notification is supported, granted, and visible', () => {
    expect(
      shouldAckPushOnVisible(caps({ standalone: true, permission: 'granted' }), 'visible'),
    ).toBe(true);
    expect(
      shouldAckPushOnVisible(caps({ standalone: false, permission: 'granted' }), 'visible'),
    ).toBe(true);
    expect(
      shouldAckPushOnVisible(caps({ standalone: true, permission: 'granted' }), 'hidden'),
    ).toBe(false);
    expect(
      shouldAckPushOnVisible(caps({ standalone: true, permission: 'default' }), 'visible'),
    ).toBe(false);
    expect(
      shouldAckPushOnVisible(
        caps({ notificationSupported: false, permission: 'unsupported' }),
        'visible',
      ),
    ).toBe(false);
  });

  it('extracts valid PushSubscriptionJSON payloads and rejects incomplete ones', () => {
    expect(
      extractPushSubscriptionInput({
        endpoint: 'https://push.example.test/sub/123',
        keys: { p256dh: 'key-p256dh', auth: 'key-auth' },
        expirationTime: null,
      }),
    ).toEqual({
      endpoint: 'https://push.example.test/sub/123',
      keys: { p256dh: 'key-p256dh', auth: 'key-auth' },
      expirationTime: null,
    });

    expect(
      extractPushSubscriptionInput({
        endpoint: 'https://push.example.test/sub/123',
        keys: { p256dh: 'key-p256dh' },
      }),
    ).toBeNull();
  });
});

interface MockPushSub {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer | null };
  toJSON: () => PushSubscriptionJSON;
  unsubscribe: ReturnType<typeof vi.fn>;
}

function makeMockSubscription(overrides: {
  endpoint?: string;
  p256dh?: string;
  auth?: string;
  expirationTime?: number | null;
  publicKey?: string;
}): MockPushSub {
  const endpoint = overrides.endpoint ?? 'https://push.example.test/sub/1';
  const p256dh = overrides.p256dh ?? 'p256dh-key-1';
  const auth = overrides.auth ?? 'auth-key-1';
  const expirationTime = overrides.expirationTime ?? null;
  const keyBuffer = overrides.publicKey ? urlBase64ToUint8Array(overrides.publicKey).buffer : null;

  return {
    endpoint,
    options: { applicationServerKey: keyBuffer },
    toJSON: () => ({
      endpoint,
      expirationTime,
      keys: { p256dh, auth },
    }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
}

describe('pushClient subscription fingerprint caching & resync', () => {
  const getAccessToken = vi.fn().mockResolvedValue('test-token');
  const publicKeyA = 'AAAA';
  const publicKeyB = 'BBBB';
  let currentSub: MockPushSub | null = null;
  let subscribeMock: ReturnType<typeof vi.fn>;
  let clearAppBadgeMock: ReturnType<typeof vi.fn>;

  function setNotificationPermission(permission: NotificationPermission) {
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      writable: true,
      value: { permission },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    currentSub = makeMockSubscription({ publicKey: publicKeyA });
    subscribeMock = vi.fn(async (options?: { applicationServerKey?: Uint8Array }) => {
      const nextSub = makeMockSubscription({
        endpoint: 'https://push.example.test/sub/new',
        p256dh: 'p256dh-new',
        auth: 'auth-new',
      });
      if (options?.applicationServerKey) {
        nextSub.options.applicationServerKey = options.applicationServerKey.buffer as ArrayBuffer;
      }
      currentSub = nextSub;
      return nextSub;
    });
    clearAppBadgeMock = vi.fn().mockResolvedValue(undefined);

    setNotificationPermission('granted');
    Object.defineProperty(window, 'PushManager', {
      configurable: true,
      writable: true,
      value: function PushManager() {},
    });

    const registration = {
      pushManager: {
        getSubscription: vi.fn(async () => currentSub),
        subscribe: subscribeMock,
      },
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve(registration),
        getRegistration: vi.fn().mockResolvedValue(registration),
      },
    });
    Object.defineProperty(navigator, 'clearAppBadge', {
      configurable: true,
      writable: true,
      value: clearAppBadgeMock,
    });

    apiMocks.savePushSubscription.mockResolvedValue({ ok: true, id: 'sub-1' });
    apiMocks.removePushSubscription.mockResolvedValue({ deleted: true });
    apiMocks.sendTestPushNotification.mockResolvedValue({
      sent: 1,
      failed: 0,
      removed: 0,
      unreadCount: 0,
    });
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  function makeConfig(overrides: Partial<PushConfigResponse> = {}): PushConfigResponse {
    return {
      configured: true,
      publicKey: publicKeyA,
      subscriptionCount: 1,
      unreadCount: 0,
      ...overrides,
    };
  }

  it('skips savePushSubscription when fingerprint matches and subscriptionCount > 0', async () => {
    const config = makeConfig({ subscriptionCount: 1, unreadCount: 0 });
    apiMocks.fetchPushConfig.mockResolvedValue(config);

    // First launch: no cached fingerprint -> syncs and caches.
    const first = await resyncPushOnLaunch(getAccessToken, 'user-alex');
    expect(first).toEqual({ config, synced: true });
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(1);
    expect(getSyncedPushFingerprint()).toBe(
      buildPushSubscriptionFingerprint({
        userId: 'user-alex',
        publicKey: publicKeyA,
        subscription: extractPushSubscriptionInput(currentSub!.toJSON())!,
      }),
    );

    // Second launch: matching fingerprint and subscriptionCount > 0 -> skips POST.
    const second = await resyncPushOnLaunch(getAccessToken, 'user-alex');
    expect(second).toEqual({ config, synced: false });
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(1);
  });

  it('re-syncs when userId changes even if browser subscription is unchanged', async () => {
    const config = makeConfig({ subscriptionCount: 1 });
    apiMocks.fetchPushConfig.mockResolvedValue(config);

    await resyncPushOnLaunch(getAccessToken, 'user-alex');
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(1);

    const switched = await resyncPushOnLaunch(getAccessToken, 'user-sam');
    expect(switched.synced).toBe(true);
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(2);
  });

  it('re-syncs when VAPID publicKey changes', async () => {
    apiMocks.fetchPushConfig.mockResolvedValueOnce(makeConfig({ publicKey: publicKeyA }));
    await resyncPushOnLaunch(getAccessToken, 'user-alex');
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(1);

    apiMocks.fetchPushConfig.mockResolvedValueOnce(makeConfig({ publicKey: publicKeyB }));
    const rotated = await resyncPushOnLaunch(getAccessToken, 'user-alex');
    expect(rotated.synced).toBe(true);
    expect(subscribeMock).toHaveBeenCalledTimes(1);
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(2);
  });

  it('re-syncs when server subscriptionCount is 0 even if fingerprint matches', async () => {
    const payload = extractPushSubscriptionInput(currentSub!.toJSON())!;
    setSyncedPushFingerprint(
      buildPushSubscriptionFingerprint({
        userId: 'user-alex',
        publicKey: publicKeyA,
        subscription: payload,
      }),
    );
    apiMocks.fetchPushConfig.mockResolvedValue(makeConfig({ subscriptionCount: 0 }));

    const result = await resyncPushOnLaunch(getAccessToken, 'user-alex');
    expect(result.synced).toBe(true);
    expect(result.config?.subscriptionCount).toBe(1);
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(1);
  });

  it('clears cached fingerprint in permission denied branch', async () => {
    setSyncedPushFingerprint('stale-fingerprint');
    setNotificationPermission('denied');

    const result = await resyncPushOnLaunch(getAccessToken, 'user-alex');
    expect(result).toEqual({ config: null, synced: false });
    expect(getSyncedPushFingerprint()).toBeNull();
    expect(apiMocks.removePushSubscription).toHaveBeenCalledTimes(1);
    expect(clearAppBadgeMock).toHaveBeenCalledTimes(1);
  });

  it('caches fingerprint on subscribeCurrentDevice and clears on unsubscribe and sign-out', async () => {
    clearSyncedPushFingerprint();
    await subscribeCurrentDevice(publicKeyA, getAccessToken, 'user-alex');
    expect(apiMocks.savePushSubscription).toHaveBeenCalledTimes(1);
    expect(getSyncedPushFingerprint()).toBe(
      buildPushSubscriptionFingerprint({
        userId: 'user-alex',
        publicKey: publicKeyA,
        subscription: extractPushSubscriptionInput(currentSub!.toJSON())!,
      }),
    );

    await unsubscribeCurrentDevice(getAccessToken);
    expect(getSyncedPushFingerprint()).toBeNull();

    setSyncedPushFingerprint('to-be-cleared-on-signout');
    await cleanupPushOnSignOut(getAccessToken);
    expect(getSyncedPushFingerprint()).toBeNull();
  });
});
