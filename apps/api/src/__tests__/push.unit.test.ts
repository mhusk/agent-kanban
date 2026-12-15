import type { Firestore } from 'firebase-admin/firestore';
import type { Event, EventType } from '@agent-kanban/shared';
import { write } from 'firebase-functions/logger';
import { generateVAPIDKeys } from 'web-push';
import { describe, expect, it, vi } from 'vitest';
import { isPushConfigured, readConfig } from '../config.js';
import { processCreatedEvent } from '../index.js';

vi.mock('firebase-functions/logger', () => ({
  write: vi.fn(),
}));
import {
  buildPushPlanForEvent,
  buildServerDeclarativePushPayload,
  clearVapidHeaderCache,
  formatPushTopic,
  getCachedVapidAuthorizationHeader,
  getPushConfig,
  hashPushEndpoint,
  MAX_WEB_PUSH_PAYLOAD_BYTES,
} from '../services/webPush.js';

function makeEvent(partial: Partial<Event> & { type: EventType }): Event {
  return {
    id: 'evt-1',
    cardId: 'card-123',
    visibleToUserIds: ['user-alex', 'user-sam'],
    actor: {
      actorType: 'human',
      actorId: 'user-alex',
      agentName: null,
      platform: null,
    },
    note: null,
    payload: {
      title: 'Pay electric bill',
      assignedUserIds: ['user-alex', 'user-sam'],
    },
    createdAt: '2026-06-01T12:00:00.000Z',
    deliveries: {},
    ...partial,
  };
}

describe('Push config & endpoint hashing', () => {
  it('detects when VAPID and origin configuration is complete', () => {
    const emptyConfig = readConfig({});
    expect(isPushConfigured(emptyConfig)).toBe(false);

    const partialConfig = readConfig({
      VAPID_PUBLIC_KEY: 'test-public-key',
      VAPID_PRIVATE_KEY: 'test-private-key',
      VAPID_SUBJECT: 'mailto:push@example.test',
    });
    expect(isPushConfigured(partialConfig)).toBe(false);

    const fullConfig = readConfig({
      VAPID_PUBLIC_KEY: 'test-public-key',
      VAPID_PRIVATE_KEY: 'test-private-key',
      VAPID_SUBJECT: 'mailto:push@example.test',
      PUBLIC_APP_ORIGIN: 'https://app.example.test/',
    });
    expect(isPushConfigured(fullConfig)).toBe(true);
    expect(fullConfig.publicAppOrigin).toBe('https://app.example.test');
  });

  it('hashes push endpoints deterministically as SHA-256 hex', () => {
    const hash1 = hashPushEndpoint('https://push.example.test/sub/one');
    const hash2 = hashPushEndpoint('https://push.example.test/sub/one');
    const hash3 = hashPushEndpoint('https://push.example.test/sub/two');

    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hash3);
  });

  it('returns configured publicKey without exposing vapidPrivateKey or endpoints', async () => {
    const fakeDb = {
      collection(name: string) {
        if (name === 'pushSubscriptions') {
          return {
            where() {
              return {
                async get() {
                  return { size: 2 };
                },
              };
            },
          };
        }
        return {
          doc() {
            return {
              async get() {
                return {
                  exists: true,
                  data: () => ({ unreadCount: 4, updatedAt: '2026-06-01T12:00:00.000Z' }),
                };
              },
            };
          },
        };
      },
    } as unknown as Firestore;

    const configured = readConfig({
      VAPID_PUBLIC_KEY: 'test-public-key-value',
      VAPID_PRIVATE_KEY: 'test-private-key-secret',
      VAPID_SUBJECT: 'mailto:push@example.test',
      PUBLIC_APP_ORIGIN: 'https://app.example.test',
    });

    const response = await getPushConfig(
      { userId: 'user-alex' },
      { db: fakeDb, config: configured },
    );

    expect(response).toEqual({
      configured: true,
      publicKey: 'test-public-key-value',
      subscriptionCount: 2,
      unreadCount: 4,
    });
    expect(JSON.stringify(response)).not.toContain('test-private-key-secret');
  });
});

describe('Push recipient selection & declarative payload builder', () => {
  it('maps all 6 triggering event types with titles, prefixes, urgencies, and visibility filtering', () => {
    const scheduledCases: Array<{
      type: EventType;
      title: string;
      prefix: string;
      urgency: 'normal' | 'high';
    }> = [
      { type: 'card.due_soon', title: 'Due soon', prefix: 'due-', urgency: 'normal' },
      { type: 'card.overdue', title: 'Overdue', prefix: 'overdue-', urgency: 'high' },
      {
        type: 'card.unsnoozed',
        title: 'Back on your list',
        prefix: 'unsnooze-',
        urgency: 'normal',
      },
      {
        type: 'card.follow_up_due',
        title: 'Follow-up due',
        prefix: 'followup-',
        urgency: 'normal',
      },
      {
        type: 'card.check_back_due',
        title: 'Check-back due',
        prefix: 'checkback-',
        urgency: 'normal',
      },
    ];

    for (const c of scheduledCases) {
      const plan = buildPushPlanForEvent(
        makeEvent({
          type: c.type,
          visibleToUserIds: ['user-alex', 'user-aware'],
          payload: {
            title: 'Renew passport',
            assignedUserIds: ['user-alex', 'user-outsider'],
            awareUserIds: ['user-aware'],
          },
        }),
        'https://app.example.test/',
      );

      expect(plan).not.toBeNull();
      expect(plan?.title).toBe(c.title);
      expect(plan?.body).toBe('Renew passport');
      expect(plan?.urgency).toBe(c.urgency);
      expect(plan?.navigate).toBe('https://app.example.test/cards/card-123');
      expect(plan?.tag.startsWith(c.prefix)).toBe(true);
      expect(plan?.topic).toBe(formatPushTopic(plan!.tag));
      expect(plan?.topic).toHaveLength(24);
      expect(plan!.topic.length % 4).toBe(0);
      expect(plan?.topic).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect(plan?.recipientUserIds).toEqual(['user-alex']);
    }
    const testTopic = formatPushTopic('push-test');
    expect(testTopic).toHaveLength(24);
    expect(testTopic).toMatch(/^[A-Za-z0-9_-]{24}$/);

    const commentPlan = buildPushPlanForEvent(
      makeEvent({
        type: 'card.commented',
        visibleToUserIds: ['user-alex', 'user-sam'],
        actor: {
          actorType: 'human',
          actorId: 'user-alex',
          agentName: null,
          platform: null,
        },
        payload: {
          title: 'Grocery run',
          text: 'Secret comment body should stay off lock screen',
          mentions: ['user-alex', 'user-sam', 'user-outsider'],
        },
      }),
      'https://app.example.test',
    );
    expect(commentPlan).not.toBeNull();
    expect(commentPlan?.title).toBe('Mentioned you');
    expect(commentPlan?.body).toBe('Grocery run');
    expect(commentPlan?.urgency).toBe('normal');
    expect(commentPlan?.tag.startsWith('mention-')).toBe(true);
    expect(commentPlan?.recipientUserIds).toEqual(['user-sam']);
  });

  it('drops non-push events and agent-authored events', () => {
    const ignoredTypes: EventType[] = [
      'card.created',
      'card.updated',
      'card.status_changed',
      'card.completed',
      'card.rescore_requested',
      'cards.bulk_updated',
    ];
    for (const type of ignoredTypes) {
      expect(buildPushPlanForEvent(makeEvent({ type }), 'https://app.example.test')).toBeNull();
    }

    expect(
      buildPushPlanForEvent(
        makeEvent({
          type: 'card.commented',
          actor: {
            actorType: 'agent',
            actorId: 'user-alex',
            agentName: 'Helper',
            platform: 'openclaw',
          },
          payload: {
            title: 'Test',
            mentions: ['user-sam'],
          },
        }),
        'https://app.example.test',
      ),
    ).toBeNull();
  });

  it('truncates long UTF-8 and emoji bodies to <= 3993 bytes without splitting surrogates', () => {
    const payload = buildServerDeclarativePushPayload({
      title: 'Overdue',
      body: '🛒'.repeat(1500),
      navigate: 'https://app.example.test/cards/card-emoji',
      tag: 'overdue-1234567890abcdef',
      appBadge: 3,
    });

    const json = JSON.stringify(payload);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(MAX_WEB_PUSH_PAYLOAD_BYTES);
    const body = payload.notification.body ?? '';
    expect(body.endsWith('…')).toBe(true);
    expect(new TextDecoder().decode(new TextEncoder().encode(body))).toBe(body);
  });

  it('caches VAPID Authorization headers per origin and refreshes near expiration', () => {
    clearVapidHeaderCache();
    const keys = generateVAPIDKeys();
    let currentMs = Date.now();
    const now = () => new Date(currentMs);

    const authApple1 = getCachedVapidAuthorizationHeader({
      endpoint: 'https://web.push.apple.com/sub/1',
      subject: 'mailto:push@example.test',
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      now,
    });

    currentMs += 2 * 60 * 60 * 1000;
    const authApple2 = getCachedVapidAuthorizationHeader({
      endpoint: 'https://web.push.apple.com/sub/2',
      subject: 'mailto:push@example.test',
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      now,
    });
    expect(authApple2).toBe(authApple1);

    const authFcm = getCachedVapidAuthorizationHeader({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      subject: 'mailto:push@example.test',
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      now,
    });
    expect(authFcm).not.toBe(authApple1);

    // Advance into the final 1-hour refresh margin of the 12-hour cached JWT
    currentMs += 9.5 * 60 * 60 * 1000;
    const authAppleRefreshed = getCachedVapidAuthorizationHeader({
      endpoint: 'https://web.push.apple.com/sub/1',
      subject: 'mailto:push@example.test',
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      now,
    });
    expect(authAppleRefreshed).not.toBe(authApple1);
  });

  it('keeps webhook dispatch isolated when push dispatch throws', async () => {
    const event = makeEvent({ type: 'card.due_soon' });
    const dispatchWebhooks = vi.fn().mockResolvedValue(undefined);
    const dispatchPush = vi.fn().mockRejectedValue(new Error('Simulated APNs failure'));
    vi.mocked(write).mockClear();

    await expect(
      processCreatedEvent(event, { dispatchWebhooks, dispatchPush }),
    ).resolves.toBeUndefined();

    expect(dispatchWebhooks).toHaveBeenCalledTimes(1);
    expect(dispatchWebhooks).toHaveBeenCalledWith(event);
    expect(dispatchPush).toHaveBeenCalledTimes(1);
    expect(vi.mocked(write).mock.calls[0]?.[0]).toMatchObject({
      severity: 'ERROR',
      errorName: 'Error',
      errorMessage: 'Simulated APNs failure',
    });
    expect(JSON.stringify(vi.mocked(write).mock.calls[0]?.[0])).toContain(
      'Push dispatch failed for event evt-1',
    );
    expect(JSON.stringify(vi.mocked(write).mock.calls)).not.toContain('Pay electric bill');
  });
});
