import { describe, expect, it } from 'vitest';
import {
  describePushUiState,
  extractPushSubscriptionInput,
  formatDeviceCount,
  resolvePushUiState,
  shouldAckPushOnVisible,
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
