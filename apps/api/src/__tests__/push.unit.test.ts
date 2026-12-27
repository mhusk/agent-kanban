import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import type { Event, EventType } from '@agent-kanban/shared';
import { write } from 'firebase-functions/logger';
import { generateVAPIDKeys } from 'web-push';
import { describe, expect, it, vi } from 'vitest';
import { isPushConfigured, readConfig } from '../config.js';
import { processCreatedEvent } from '../index.js';
import { AppError } from '../lib/errors.js';

vi.mock('firebase-functions/logger', () => ({
  write: vi.fn(),
}));
import {
  buildPushPlanForEvent,
  buildServerDeclarativePushPayload,
  clearVapidHeaderCache,
  createPinnedPushAgent,
  dispatchEventPush,
  formatPushTopic,
  getCachedVapidAuthorizationHeader,
  getPushConfig,
  hashPushEndpoint,
  MAX_WEB_PUSH_PAYLOAD_BYTES,
  PUSH_TIMEOUT_MS,
  readPushErrorDetails,
  sendTestPush,
  upsertPushSubscription,
  type PushSendOptions,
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

interface FakePushDocRecord {
  id: string;
  data: Record<string, unknown>;
}

function createFakePushDb(initialSubs: FakePushDocRecord[] = []) {
  const subs = new Map<string, Record<string, unknown>>(
    initialSubs.map((entry) => [entry.id, { ...entry.data }]),
  );
  const state = new Map<string, Record<string, unknown>>();
  const deletedIds: string[] = [];
  const runTransactionSpy = vi.fn(
    async <T>(
      fn: (tx: {
        get: (ref: { _col: string; _id: string }) => Promise<{
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        set: (ref: { _col: string; _id: string }, data: Record<string, unknown>) => void;
      }) => Promise<T>,
    ): Promise<T> => {
      const tx = {
        async get(ref: { _col: string; _id: string }) {
          const store = ref._col === 'pushSubscriptions' ? subs : state;
          const value = store.get(ref._id);
          return {
            exists: value !== undefined,
            data: () => value,
          };
        },
        set(ref: { _col: string; _id: string }, data: Record<string, unknown>) {
          const store = ref._col === 'pushSubscriptions' ? subs : state;
          store.set(ref._id, { ...data });
        },
      };
      return fn(tx);
    },
  );

  const db = {
    collection(name: string) {
      return {
        doc(id: string) {
          return {
            _col: name,
            _id: id,
            async delete() {
              if (name === 'pushSubscriptions') {
                subs.delete(id);
                deletedIds.push(id);
              } else {
                state.delete(id);
              }
            },
          };
        },
        where(field: string, _op: string, value: unknown) {
          return {
            async get() {
              const matching = [...subs.entries()]
                .filter(([, record]) => record[field] === value)
                .map(([id, record]) => ({
                  id,
                  data: () => record,
                  ref: {
                    async delete() {
                      subs.delete(id);
                      deletedIds.push(id);
                    },
                  },
                }));
              return {
                empty: matching.length === 0,
                size: matching.length,
                docs: matching,
              };
            },
          };
        },
      };
    },
    runTransaction: runTransactionSpy,
  } as unknown as Firestore;

  return { db, subs, state, deletedIds, runTransactionSpy };
}

function makeConfiguredPushConfig() {
  const keys = generateVAPIDKeys();
  return readConfig({
    VAPID_PUBLIC_KEY: keys.publicKey,
    VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'mailto:push@example.test',
    PUBLIC_APP_ORIGIN: 'https://app.example.test',
  });
}

function makeStoredSubRecord(endpoint: string, ownerUserId = 'user-alex'): FakePushDocRecord {
  const id = hashPushEndpoint(endpoint);
  return {
    id,
    data: {
      id,
      ownerUserId,
      endpoint,
      p256dh: 'test-p256dh-key',
      auth: 'test-auth-secret',
      expirationTime: null,
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
    },
  };
}

describe('Web Push endpoint SSRF protection', () => {
  it('rejects loopback, link-local, RFC 1918, internal hosts, and URL credentials at registration', async () => {
    const blockedEndpoints = [
      'https://127.0.0.1/sub/loopback',
      'https://127.0.0.1:8443/ssrf-marker-test',
      'https://[::1]/sub/loopback-v6',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/sub/rfc1918-10',
      'https://172.16.0.10/sub/rfc1918-172',
      'https://192.168.1.50/sub/rfc1918-192',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://service.internal/sub/1',
      'https://printer.local/sub/1',
      'https://localhost/sub/1',
      'https://user:pass@example.test/fcm/send/abc',
    ];

    for (const endpoint of blockedEndpoints) {
      const { db, subs, runTransactionSpy } = createFakePushDb();
      let caught: unknown;
      try {
        await upsertPushSubscription(
          { userId: 'user-alex' },
          {
            endpoint,
            keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
          },
          { db },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught, `Expected rejection for ${endpoint}`).toBeInstanceOf(AppError);
      const appErr = caught as AppError;
      expect(appErr.statusCode).toBe(400);
      expect(appErr.code).toBe('VALIDATION_ERROR');
      expect(runTransactionSpy).not.toHaveBeenCalled();
      expect(subs.size).toBe(0);
    }
  });

  it('accepts public HTTPS browser push service endpoints at registration', async () => {
    const validEndpoints = [
      'https://fcm.googleapis.com/fcm/send/abc123',
      'https://web.push.apple.com/sub/device-1',
      'https://updates.push.services.mozilla.com/wpush/v2/token-1',
    ];

    const { db, subs } = createFakePushDb();
    for (const endpoint of validEndpoints) {
      const res = await upsertPushSubscription(
        { userId: 'user-alex' },
        {
          endpoint,
          keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
        },
        { db },
      );
      expect(res).toEqual({ ok: true, id: hashPushEndpoint(endpoint) });
    }
    expect(subs.size).toBe(validEndpoints.length);
  });

  it('refuses and deletes stored endpoints whose DNS resolves to non-public IPs during sendTestPush', async () => {
    const nonPublicAnswers: string[][] = [
      ['127.0.0.1'],
      ['1.1.1.1', '10.0.0.5'],
      ['::ffff:169.254.169.254'],
      ['fd00::1'],
    ];

    const config = makeConfiguredPushConfig();
    for (const addresses of nonPublicAnswers) {
      const endpoint = 'https://rebind.example.test/sub/1';
      const stored = makeStoredSubRecord(endpoint);
      const { db, subs, deletedIds } = createFakePushDb([stored]);
      const sendPushFn = vi.fn().mockResolvedValue({ statusCode: 201 });
      const logger = { warn: vi.fn(), error: vi.fn() };

      const result = await sendTestPush(
        { userId: 'user-alex' },
        {
          db,
          config,
          sendPushFn,
          resolveHost: async () => addresses,
          logger,
        },
      );

      expect(sendPushFn).not.toHaveBeenCalled();
      expect(result).toEqual({
        sent: 0,
        failed: 0,
        removed: 1,
        unreadCount: 1,
      });
      expect(deletedIds).toEqual([stored.id]);
      expect(subs.size).toBe(0);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses and deletes legacy stored loopback endpoints without calling resolveHost or sendPushFn', async () => {
    const config = makeConfiguredPushConfig();
    const stored = makeStoredSubRecord('https://127.0.0.1:8443/ssrf-marker-test');
    const { db, subs, deletedIds } = createFakePushDb([stored]);
    const sendPushFn = vi.fn().mockResolvedValue({ statusCode: 201 });
    const resolveHost = vi.fn().mockResolvedValue(['17.57.145.10']);
    const logger = { warn: vi.fn(), error: vi.fn() };

    const result = await sendTestPush(
      { userId: 'user-alex' },
      { db, config, sendPushFn, resolveHost, logger },
    );

    expect(resolveHost).not.toHaveBeenCalled();
    expect(sendPushFn).not.toHaveBeenCalled();
    expect(result).toEqual({
      sent: 0,
      failed: 0,
      removed: 1,
      unreadCount: 1,
    });
    expect(deletedIds).toEqual([stored.id]);
    expect(subs.size).toBe(0);
  });

  it('refuses non-public DNS answers during dispatchEventPush without calling sendPushFn', async () => {
    const config = makeConfiguredPushConfig();
    const stored = makeStoredSubRecord('https://rebind.example.test/sub/event-1', 'user-alex');
    const { db, subs, deletedIds } = createFakePushDb([stored]);
    const sendPushFn = vi.fn().mockResolvedValue({ statusCode: 201 });
    const logger = { warn: vi.fn(), error: vi.fn() };

    const result = await dispatchEventPush(
      makeEvent({
        type: 'card.due_soon',
        visibleToUserIds: ['user-alex'],
        payload: {
          title: 'Renew license',
          assignedUserIds: ['user-alex'],
        },
      }),
      {
        db,
        config,
        sendPushFn,
        resolveHost: async () => ['169.254.169.254'],
        logger,
      },
    );

    expect(sendPushFn).not.toHaveBeenCalled();
    expect(result).toEqual({
      skipped: false,
      recipients: 1,
      attempted: 1,
      sent: 0,
      failed: 0,
      removed: 1,
    });
    expect(deletedIds).toEqual([stored.id]);
    expect(subs.size).toBe(0);
  });

  it('preserves valid subscriptions on transient DNS resolution failures without calling sendPushFn', async () => {
    const config = makeConfiguredPushConfig();
    const resolverCases: Array<() => Promise<readonly string[]>> = [
      async () => {
        throw new Error('getaddrinfo EAI_AGAIN web.push.apple.com');
      },
      async () => [],
    ];

    for (const resolveHost of resolverCases) {
      const stored = makeStoredSubRecord('https://web.push.apple.com/sub/transient-1');
      const { db, subs, deletedIds } = createFakePushDb([stored]);
      const sendPushFn = vi.fn().mockResolvedValue({ statusCode: 201 });
      const logger = { warn: vi.fn(), error: vi.fn() };

      const result = await sendTestPush(
        { userId: 'user-alex' },
        { db, config, sendPushFn, resolveHost, logger },
      );

      expect(sendPushFn).not.toHaveBeenCalled();
      expect(result).toEqual({
        sent: 0,
        failed: 1,
        removed: 0,
        unreadCount: 1,
      });
      expect(deletedIds).toEqual([]);
      expect(subs.has(stored.id)).toBe(true);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    }
  });

  it('delivers normally when DNS resolves to public IPs', async () => {
    const config = makeConfiguredPushConfig();
    const stored = makeStoredSubRecord('https://web.push.apple.com/sub/public-1');
    const { db } = createFakePushDb([stored]);
    const sendPushFn = vi.fn().mockResolvedValue({ statusCode: 201 });

    const result = await sendTestPush(
      { userId: 'user-alex' },
      {
        db,
        config,
        sendPushFn,
        resolveHost: async () => ['17.57.145.10'],
      },
    );

    expect(sendPushFn).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      sent: 1,
      failed: 0,
      removed: 0,
      unreadCount: 1,
    });
  });

  it('passes a DNS-pinned https.Agent and explicit timeout to sendPushFn and destroys the agent', async () => {
    const config = makeConfiguredPushConfig();
    const stored = makeStoredSubRecord('https://web.push.apple.com/sub/pinned-1');
    const destroySpy = vi.spyOn(https.Agent.prototype, 'destroy');

    try {
      const { db } = createFakePushDb([stored]);
      let capturedOptions: PushSendOptions | undefined;
      const sendPushFn = vi.fn(
        async (_sub: unknown, _payload: string, options: PushSendOptions) => {
          capturedOptions = options;
          return { statusCode: 201 };
        },
      );

      const result = await sendTestPush(
        { userId: 'user-alex' },
        {
          db,
          config,
          sendPushFn,
          resolveHost: async () => ['17.57.145.10'],
        },
      );

      expect(result).toEqual({ sent: 1, failed: 0, removed: 0, unreadCount: 1 });
      expect(capturedOptions?.agent).toBeInstanceOf(https.Agent);
      expect((capturedOptions?.agent as https.Agent & { keepAlive?: boolean }).keepAlive).toBe(
        false,
      );
      expect(capturedOptions?.timeout).toBe(PUSH_TIMEOUT_MS);
      expect(destroySpy.mock.instances).toContain(capturedOptions?.agent);

      // Verify the pinned agent is also destroyed when sendPushFn throws.
      destroySpy.mockClear();
      const { db: dbFail } = createFakePushDb([stored]);
      let failingAgent: https.Agent | undefined;
      const throwingSendPushFn = vi.fn(
        async (_sub: unknown, _payload: string, options: PushSendOptions) => {
          failingAgent = options.agent;
          throw new Error('Socket timeout');
        },
      );

      const failedResult = await sendTestPush(
        { userId: 'user-alex' },
        {
          db: dbFail,
          config,
          sendPushFn: throwingSendPushFn,
          resolveHost: async () => ['17.57.145.10'],
          logger: { warn: vi.fn(), error: vi.fn() },
        },
      );

      expect(failedResult).toEqual({ sent: 0, failed: 1, removed: 0, unreadCount: 1 });
      expect(failingAgent).toBeInstanceOf(https.Agent);
      expect(destroySpy.mock.instances).toContain(failingAgent);
    } finally {
      destroySpy.mockRestore();
    }
  });

  it('pins lookups in createPinnedPushAgent for single and all modes and rejects mismatched hostnames', async () => {
    type AgentWithLookup = https.Agent & {
      options: {
        lookup?: (
          hostname: string,
          options: dns.LookupOptions | number,
          callback: (
            err: NodeJS.ErrnoException | null,
            address: string | dns.LookupAddress[],
            family?: number,
          ) => void,
        ) => void;
      };
    };

    const dualAgent = createPinnedPushAgent('rebind.example.test', [
      '93.184.216.34',
      '2001:4860:4860::8888',
    ]) as AgentWithLookup;
    const ipv4OnlyAgent = createPinnedPushAgent('ipv4.example.test', [
      '93.184.216.34',
    ]) as AgentWithLookup;

    const invokeLookup = (
      agent: AgentWithLookup,
      hostname: string,
      options: dns.LookupOptions | number,
    ) =>
      new Promise<{
        err: NodeJS.ErrnoException | null;
        address: string | dns.LookupAddress[];
        family?: number;
      }>((resolve) => {
        expect(agent.options.lookup).toBeTypeOf('function');
        agent.options.lookup!(hostname, options, (err, address, family) => {
          resolve({ err, address, family });
        });
      });

    try {
      const allResult = await invokeLookup(dualAgent, 'REBIND.EXAMPLE.TEST.', { all: true });
      expect(allResult.err).toBeNull();
      expect(allResult.address).toEqual([
        { address: '93.184.216.34', family: 4 },
        { address: '2001:4860:4860::8888', family: 6 },
      ]);

      const singleResult = await invokeLookup(dualAgent, 'rebind.example.test', {});
      expect(singleResult.err).toBeNull();
      expect(singleResult.address).toBe('93.184.216.34');
      expect(singleResult.family).toBe(4);

      const v6Result = await invokeLookup(dualAgent, 'rebind.example.test', { family: 6 });
      expect(v6Result.err).toBeNull();
      expect(v6Result.address).toBe('2001:4860:4860::8888');
      expect(v6Result.family).toBe(6);

      const mismatchResult = await invokeLookup(dualAgent, 'other.example.test', { all: true });
      expect(mismatchResult.err).toBeInstanceOf(Error);
      expect(mismatchResult.err?.code).toBe('ENOTFOUND');

      const missingFamilyResult = await invokeLookup(ipv4OnlyAgent, 'ipv4.example.test', {
        family: 6,
      });
      expect(missingFamilyResult.err).toBeInstanceOf(Error);
      expect(missingFamilyResult.err?.code).toBe('ENOTFOUND');
    } finally {
      dualAgent.destroy();
      ipv4OnlyAgent.destroy();
    }
  });

  it('blocks a simulated TOCTOU DNS rebind where resolveHost returns a public IP while dns.lookup returns 127.0.0.1', async () => {
    let loopbackConnections = 0;
    const loopbackServer = net.createServer((socket) => {
      loopbackConnections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => loopbackServer.listen(0, '127.0.0.1', resolve));
    const serverAddress = loopbackServer.address();
    if (!serverAddress || typeof serverAddress === 'string') {
      throw new Error('Expected TCP server address');
    }

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const endpoint = `https://rebind.example.test:${serverAddress.port}/inert-push-canary`;
    const stored: FakePushDocRecord = {
      id: hashPushEndpoint(endpoint),
      data: {
        id: hashPushEndpoint(endpoint),
        ownerUserId: 'user-alex',
        endpoint,
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
        expirationTime: null,
        createdAt: '2026-06-01T12:00:00.000Z',
        updatedAt: '2026-06-01T12:00:00.000Z',
      },
    };

    const { db } = createFakePushDb([stored]);
    const config = makeConfiguredPushConfig();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const dnsLookupSpy = vi.spyOn(dns, 'lookup').mockImplementation(((
      _hostname: string,
      optionsOrCb: unknown,
      maybeCb?: unknown,
    ) => {
      const callback = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (
        err: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number,
      ) => void;
      const all =
        typeof optionsOrCb === 'object' &&
        optionsOrCb !== null &&
        (optionsOrCb as dns.LookupOptions).all === true;
      if (all) {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
      } else {
        callback(null, '127.0.0.1', 4);
      }
    }) as typeof dns.lookup);

    try {
      // Real sendNotification is used (no mock sendPushFn).
      // Pre-flight resolveHost returns a public IP, while unpinned dns.lookup rebinds to 127.0.0.1.
      const result = await sendTestPush(
        { userId: 'user-alex' },
        {
          db,
          config,
          resolveHost: async () => ['93.184.216.34'],
          logger,
        },
      );

      expect(loopbackConnections).toBe(0);
      expect(dnsLookupSpy).not.toHaveBeenCalled();
      expect(result.sent).toBe(0);
      expect(result.failed).toBe(1);
    } finally {
      dnsLookupSpy.mockRestore();
      await new Promise<void>((resolve) => loopbackServer.close(() => resolve()));
    }
  }, 15_000);

  it('sanitizes push delivery error details and avoids logging raw upstream response bodies verbatim', () => {
    expect(
      readPushErrorDetails({
        statusCode: 503,
        headers: { 'apns-id': 'apns-test-123' },
        body: 'TooManyProviderTokenUpdates',
        message: 'Received unexpected response code',
      }),
    ).toEqual({
      statusCode: 503,
      apnsId: 'apns-test-123',
      reason: 'TooManyProviderTokenUpdates',
    });

    expect(
      readPushErrorDetails({
        statusCode: 400,
        headers: { 'apns-id': '123e4567-e89b-12d3-a456-426614174000' },
        body: JSON.stringify({ reason: 'BadWebPushTopic' }),
        message: 'Received unexpected response code',
      }),
    ).toEqual({
      statusCode: 400,
      apnsId: '123e4567-e89b-12d3-a456-426614174000',
      reason: 'BadWebPushTopic',
    });

    const sanitized = readPushErrorDetails({
      statusCode: 500,
      headers: { 'apns-id': 'bad-id\nforged-log-line' },
      body: '<html><body>Internal secret token Bearer super-secret-xyz</body></html>',
      message: 'Upstream failed for alex@example.test\nAuthorization: Bearer secret-token-123',
    });
    expect(sanitized.statusCode).toBe(500);
    expect(sanitized.apnsId).toBeNull();
    expect(sanitized.reason).not.toContain('<html>');
    expect(sanitized.reason).not.toContain('super-secret-xyz');
    expect(sanitized.reason).not.toContain('alex@example.test');
    expect(sanitized.reason).not.toContain('secret-token-123');
    expect(sanitized.reason).not.toContain('\n');
  });
});
