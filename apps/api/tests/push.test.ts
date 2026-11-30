import crypto from 'node:crypto';
import http from 'node:http';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';
import type { AgentConnection, Card, Event, PushConfigResponse } from '@agent-kanban/shared';
import { seedEmulator } from '../../../scripts/seed-emulator.js';
import { readConfig } from '../src/config.js';
import { processCreatedEvent } from '../src/index.js';
import { dispatchEventWebhooks } from '../src/services/webhookDispatcher.js';
import {
  clearVapidHeaderCache,
  dispatchEventPush,
  formatPushTopic,
  sendTestPush,
  type PushSendFn,
} from '../src/services/webPush.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}/api`;

function getTestFirestore(): Firestore {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  return getFirestore(app);
}

async function clearFirestoreEmulator(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }
}

async function getAuthToken(handle: 'alex' | 'sam'): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/dev/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  if (!res.ok) {
    throw new Error(`Failed to get dev token for ${handle}: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { token: string };
  return data.token;
}

async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
  },
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeRuntimePushConfig() {
  const vapid = generateVAPIDKeys();
  return readConfig({
    AUTH_MODE: 'emulator',
    FUNCTIONS_EMULATOR: 'true',
    NODE_ENV: 'test',
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: 'mailto:push@example.test',
    PUBLIC_APP_ORIGIN: 'https://app.example.test',
  });
}

describe('Push subscriptions, unread state, recipient selection & sender (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;
  let samToken: string;
  let alexApiKey: string;

  beforeAll(() => {
    process.env.FUNCTIONS_EMULATOR = 'true';
    db = getTestFirestore();
  });

  beforeEach(async () => {
    clearVapidHeaderCache();
    await clearFirestoreEmulator();
    await seedEmulator(db);
    alexToken = await getAuthToken('alex');
    samToken = await getAuthToken('sam');

    const connRes = await apiRequest<{ connection: AgentConnection; apiKey: string }>(
      '/api/agent-connections',
      {
        method: 'POST',
        token: alexToken,
        body: { platform: 'Push Test Agent' },
      },
    );
    expect(connRes.status).toBe(201);
    alexApiKey = connRes.data.apiKey;
  });

  it('requires authenticated human sessions on push endpoints', async () => {
    const unauth = await apiRequest('/api/push/config', {});
    expect(unauth.status).toBe(401);

    const agentConfig = await apiRequest('/api/push/config', { token: alexApiKey });
    expect(agentConfig.status).toBe(403);

    const agentSub = await apiRequest('/api/push/subscriptions', {
      method: 'POST',
      token: alexApiKey,
      body: {
        endpoint: 'https://push.example.test/sub/agent-blocked',
        keys: { p256dh: 'test-p256dh-agent', auth: 'test-auth-agent' },
      },
    });
    expect(agentSub.status).toBe(403);

    const agentAck = await apiRequest('/api/push/ack', {
      method: 'POST',
      token: alexApiKey,
    });
    expect(agentAck.status).toBe(403);

    const agentTest = await apiRequest('/api/push/test', {
      method: 'POST',
      token: alexApiKey,
    });
    expect(agentTest.status).toBe(403);
  });

  it('degrades gracefully when VAPID env is unset and returns 503 on POST /api/push/test', async () => {
    const res = await apiRequest<PushConfigResponse>('/api/push/config', { token: alexToken });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      configured: false,
      publicKey: null,
      subscriptionCount: 0,
      unreadCount: 0,
    });

    const testRes = await apiRequest<{ error: { code: string } }>('/api/push/test', {
      method: 'POST',
      token: alexToken,
    });
    expect(testRes.status).toBe(503);
    expect(testRes.data.error.code).toBe('PUSH_NOT_CONFIGURED');
  });

  it('validates subscription input, stores by endpoint SHA-256, and scopes delete/transfer by owner', async () => {
    const invalidEndpoint = await apiRequest('/api/push/subscriptions', {
      method: 'POST',
      token: alexToken,
      body: {
        endpoint: 'http://push.example.test/sub/insecure',
        keys: { p256dh: 'test-p256dh-1', auth: 'test-auth-1' },
      },
    });
    expect(invalidEndpoint.status).toBe(400);

    const unknownField = await apiRequest('/api/push/subscriptions', {
      method: 'POST',
      token: alexToken,
      body: {
        endpoint: 'https://push.example.test/sub/alex-1',
        keys: { p256dh: 'test-p256dh-1', auth: 'test-auth-1' },
        ownerUserId: 'user-sam',
      },
    });
    expect(unknownField.status).toBe(400);

    const endpoint1 = 'https://push.example.test/sub/alex-device-1';
    const endpoint2 = 'https://push.example.test/sub/alex-device-2';

    const save1 = await apiRequest<{ ok: boolean; id: string }>('/api/push/subscriptions', {
      method: 'POST',
      token: alexToken,
      body: {
        endpoint: endpoint1,
        keys: { p256dh: 'test-p256dh-alex-1', auth: 'test-auth-alex-1' },
        expirationTime: null,
      },
    });
    expect(save1.status).toBe(200);
    expect(save1.data).toEqual({ ok: true, id: sha256Hex(endpoint1) });

    const save2 = await apiRequest<{ ok: boolean; id: string }>('/api/push/subscriptions', {
      method: 'POST',
      token: alexToken,
      body: {
        endpoint: endpoint2,
        keys: { p256dh: 'test-p256dh-alex-2', auth: 'test-auth-alex-2' },
      },
    });
    expect(save2.status).toBe(200);

    const alexConfig = await apiRequest<PushConfigResponse>('/api/push/config', {
      token: alexToken,
    });
    expect(alexConfig.status).toBe(200);
    expect(alexConfig.data.subscriptionCount).toBe(2);
    expect(JSON.stringify(alexConfig.data)).not.toContain('push.example.test');
    expect(JSON.stringify(alexConfig.data)).not.toContain('test-p256dh');
    expect(JSON.stringify(alexConfig.data)).not.toContain('test-auth');

    const samConfig = await apiRequest<PushConfigResponse>('/api/push/config', {
      token: samToken,
    });
    expect(samConfig.status).toBe(200);
    expect(samConfig.data.subscriptionCount).toBe(0);

    const samDeleteAlex = await apiRequest<{ deleted: boolean }>('/api/push/subscriptions', {
      method: 'DELETE',
      token: samToken,
      body: { endpoint: endpoint1 },
    });
    expect(samDeleteAlex.status).toBe(200);
    expect(samDeleteAlex.data).toEqual({ deleted: false });

    const docAfterSamDelete = await db.collection('pushSubscriptions').doc(save1.data.id).get();
    expect(docAfterSamDelete.exists).toBe(true);
    expect(docAfterSamDelete.data()?.ownerUserId).toBe('user-alex');

    const samTakeover = await apiRequest<{ ok: boolean; id: string }>('/api/push/subscriptions', {
      method: 'POST',
      token: samToken,
      body: {
        endpoint: endpoint1,
        keys: { p256dh: 'test-p256dh-sam-1', auth: 'test-auth-sam-1' },
      },
    });
    expect(samTakeover.status).toBe(200);
    expect(samTakeover.data.id).toBe(save1.data.id);

    const docAfterTakeover = await db.collection('pushSubscriptions').doc(save1.data.id).get();
    expect(docAfterTakeover.data()?.ownerUserId).toBe('user-sam');

    const alexConfigAfterTakeover = await apiRequest<PushConfigResponse>('/api/push/config', {
      token: alexToken,
    });
    const samConfigAfterTakeover = await apiRequest<PushConfigResponse>('/api/push/config', {
      token: samToken,
    });
    expect(alexConfigAfterTakeover.data.subscriptionCount).toBe(1);
    expect(samConfigAfterTakeover.data.subscriptionCount).toBe(1);

    const alexDeleteOwn = await apiRequest<{ deleted: boolean }>('/api/push/subscriptions', {
      method: 'DELETE',
      token: alexToken,
      body: { endpoint: endpoint2 },
    });
    expect(alexDeleteOwn.status).toBe(200);
    expect(alexDeleteOwn.data).toEqual({ deleted: true });

    const deletedDoc = await db.collection('pushSubscriptions').doc(save2.data.id).get();
    expect(deletedDoc.exists).toBe(false);
  });

  it('resets unreadCount to 0 on POST /api/push/ack', async () => {
    await db.collection('pushState').doc('user-alex').set({
      unreadCount: 3,
      updatedAt: '2026-06-01T12:00:00.000Z',
    });

    const beforeAck = await apiRequest<PushConfigResponse>('/api/push/config', {
      token: alexToken,
    });
    expect(beforeAck.status).toBe(200);
    expect(beforeAck.data.unreadCount).toBe(3);

    const ackRes = await apiRequest<{ unreadCount: number }>('/api/push/ack', {
      method: 'POST',
      token: alexToken,
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.data).toEqual({ unreadCount: 0 });

    const afterAck = await apiRequest<PushConfigResponse>('/api/push/config', {
      token: alexToken,
    });
    expect(afterAck.status).toBe(200);
    expect(afterAck.data.unreadCount).toBe(0);
  });

  it('delivers scheduled reminders to assignees only, @mentions excluding author, keeps agent comments silent, and skips invisible users', async () => {
    const config = makeRuntimePushConfig();

    await apiRequest('/api/push/subscriptions', {
      method: 'POST',
      token: alexToken,
      body: {
        endpoint: 'https://web.push.apple.com/sub/alex-iphone',
        keys: { p256dh: 'test-p256dh-alex', auth: 'test-auth-alex' },
      },
    });
    await apiRequest('/api/push/subscriptions', {
      method: 'POST',
      token: samToken,
      body: {
        endpoint: 'https://web.push.apple.com/sub/sam-iphone',
        keys: { p256dh: 'test-p256dh-sam', auth: 'test-auth-sam' },
      },
    });
    // Seed a subscription for an outsider who is NOT in visibleToUserIds
    await db
      .collection('pushSubscriptions')
      .doc(sha256Hex('https://push.example.test/outsider'))
      .set({
        id: sha256Hex('https://push.example.test/outsider'),
        ownerUserId: 'user-outsider',
        endpoint: 'https://push.example.test/outsider',
        p256dh: 'test-p256dh-outsider',
        auth: 'test-auth-outsider',
        expirationTime: null,
        createdAt: '2026-06-01T12:00:00.000Z',
        updatedAt: '2026-06-01T12:00:00.000Z',
      });

    const delivered: Array<{
      endpoint: string;
      payload: Record<string, unknown>;
      urgency: string;
      topic: string;
      authHeader: string;
    }> = [];
    const mockSend: PushSendFn = async (sub, payloadJson, options) => {
      delivered.push({
        endpoint: sub.endpoint,
        payload: JSON.parse(payloadJson) as Record<string, unknown>,
        urgency: options.urgency,
        topic: options.topic,
        authHeader: options.headers.Authorization ?? '',
      });
      return { statusCode: 201 };
    };

    // Scheduled events: Alex is assigned, Sam is aware-only, outsider is not visible.
    const scheduledTypes: Array<{
      type: Event['type'];
      expectedTitle: string;
      expectedUrgency: 'normal' | 'high';
    }> = [
      { type: 'card.due_soon', expectedTitle: 'Due soon', expectedUrgency: 'normal' },
      { type: 'card.overdue', expectedTitle: 'Overdue', expectedUrgency: 'high' },
      { type: 'card.unsnoozed', expectedTitle: 'Back on your list', expectedUrgency: 'normal' },
      { type: 'card.follow_up_due', expectedTitle: 'Follow-up due', expectedUrgency: 'normal' },
      { type: 'card.check_back_due', expectedTitle: 'Check-back due', expectedUrgency: 'normal' },
    ];

    for (const item of scheduledTypes) {
      const result = await dispatchEventPush(
        {
          id: `evt-${item.type}`,
          type: item.type,
          cardId: 'card-scheduled-1',
          visibleToUserIds: ['user-alex', 'user-sam'],
          actor: {
            actorType: 'system',
            actorId: 'system',
            agentName: null,
            platform: null,
          },
          note: null,
          payload: {
            title: 'Submit passport renewal',
            assignedUserIds: ['user-alex', 'user-outsider'],
            awareUserIds: ['user-sam'],
          },
          createdAt: '2026-06-01T12:00:00.000Z',
          deliveries: {},
        },
        { db, config, sendPushFn: mockSend },
      );
      expect(result.sent).toBe(1);
    }

    expect(delivered).toHaveLength(5);
    expect(
      delivered.every((d) => d.endpoint === 'https://web.push.apple.com/sub/alex-iphone'),
    ).toBe(true);
    expect(delivered.map((d) => (d.payload.notification as { title: string }).title)).toEqual([
      'Due soon',
      'Overdue',
      'Back on your list',
      'Follow-up due',
      'Check-back due',
    ]);
    expect(delivered[1]?.urgency).toBe('high');
    expect(delivered[0]?.authHeader).toMatch(/^vapid t=.*, k=/);
    expect(delivered[4]?.payload.app_badge).toBe(5);

    // Real card + human @sam comment via API
    delivered.length = 0;
    const cardRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Book dentist appointment',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      },
    });
    expect(cardRes.status).toBe(201);
    const cardId = cardRes.data.card.id;

    const humanCommentRes = await apiRequest('/api/cards/' + cardId + '/comments', {
      method: 'POST',
      token: alexToken,
      body: { text: '@alex @sam private comment secret text' },
    });
    expect(humanCommentRes.status).toBe(201);

    const eventsSnap = await db
      .collection('events')
      .where('cardId', '==', cardId)
      .where('type', '==', 'card.commented')
      .get();
    expect(eventsSnap.size).toBe(1);
    const commentEvent = { ...eventsSnap.docs[0]!.data(), id: eventsSnap.docs[0]!.id } as Event;

    const mentionDispatch = await dispatchEventPush(commentEvent, {
      db,
      config,
      sendPushFn: mockSend,
    });
    expect(mentionDispatch.sent).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.endpoint).toBe('https://web.push.apple.com/sub/sam-iphone');
    const sentTag = (delivered[0]?.payload.notification as { tag?: string } | undefined)?.tag ?? '';
    expect(sentTag).toMatch(/^mention-[a-f0-9]{16}$/);
    expect(delivered[0]?.topic).toBe(formatPushTopic(sentTag));
    expect(delivered[0]?.payload).toEqual({
      web_push: 8030,
      notification: {
        title: 'Mentioned you',
        body: 'Book dentist appointment',
        navigate: `https://app.example.test/cards/${cardId}`,
        tag: sentTag,
        lang: 'en',
      },
      app_badge: 1,
    });
    expect(JSON.stringify(delivered[0]?.payload)).not.toContain('private comment secret text');

    // Agent comment emits zero events -> zero pushes
    const agentCommentRes = await apiRequest('/api/cards/' + cardId + '/comments', {
      method: 'POST',
      token: alexApiKey,
      body: { text: '@sam automated agent note' },
    });
    expect(agentCommentRes.status).toBe(201);

    const afterAgentEventsSnap = await db
      .collection('events')
      .where('cardId', '==', cardId)
      .where('type', '==', 'card.commented')
      .get();
    expect(afterAgentEventsSnap.size).toBe(1);
  });

  it('increments unreadCount on sendTestPush without writing events, and deletes only 404/410 subscriptions', async () => {
    const config = makeRuntimePushConfig();
    const endpointGone = 'https://web.push.apple.com/sub/gone-410';
    const endpointKeep = 'https://web.push.apple.com/sub/keep-503';

    await apiRequest('/api/push/subscriptions', {
      method: 'POST',
      token: alexToken,
      body: {
        endpoint: endpointGone,
        keys: { p256dh: 'test-p256dh-gone', auth: 'test-auth-gone' },
      },
    });
    await apiRequest('/api/push/subscriptions', {
      method: 'POST',
      token: alexToken,
      body: {
        endpoint: endpointKeep,
        keys: { p256dh: 'test-p256dh-keep', auth: 'test-auth-keep' },
      },
    });

    const eventsBefore = (await db.collection('events').get()).size;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const mockMixedSend: PushSendFn = async (sub) => {
      if (sub.endpoint === endpointGone) {
        const err = new Error('Gone') as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      }
      const err = new Error('Service Unavailable') as Error & {
        statusCode: number;
        headers: Record<string, string>;
        body: string;
      };
      err.statusCode = 503;
      err.headers = { 'apns-id': 'apns-test-123' };
      err.body = 'TooManyProviderTokenUpdates';
      throw err;
    };

    const res1 = await sendTestPush(
      { userId: 'user-alex' },
      { db, config, sendPushFn: mockMixedSend },
    );
    expect(res1).toEqual({
      sent: 0,
      failed: 1,
      removed: 1,
      unreadCount: 1,
    });

    const eventsAfter = (await db.collection('events').get()).size;
    expect(eventsAfter).toBe(eventsBefore);

    // 410 was deleted, 503 was kept
    expect(
      (await db.collection('pushSubscriptions').doc(sha256Hex(endpointGone)).get()).exists,
    ).toBe(false);
    expect(
      (await db.collection('pushSubscriptions').doc(sha256Hex(endpointKeep)).get()).exists,
    ).toBe(true);

    // Ack resets to 0, then a second test push sends app_badge: 1 again
    await apiRequest('/api/push/ack', { method: 'POST', token: alexToken });
    const capturedBadges: number[] = [];
    const mockSuccessSend: PushSendFn = async (_sub, payloadJson) => {
      const parsed = JSON.parse(payloadJson) as { app_badge?: number };
      if (typeof parsed.app_badge === 'number') {
        capturedBadges.push(parsed.app_badge);
      }
      return { statusCode: 201 };
    };

    const res2 = await sendTestPush(
      { userId: 'user-alex' },
      { db, config, sendPushFn: mockSuccessSend },
    );
    expect(res2).toEqual({
      sent: 1,
      failed: 0,
      removed: 0,
      unreadCount: 1,
    });
    expect(capturedBadges).toEqual([1]);
    warnSpy.mockRestore();
  });

  it('dispatches webhooks normally even when push dispatch throws', async () => {
    const receivedPaths: string[] = [];
    const server = http.createServer((req, res) => {
      receivedPaths.push(req.url ?? '/');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local webhook receiver');
    }

    try {
      const subRes = await apiRequest('/api/subscriptions', {
        method: 'POST',
        token: alexToken,
        body: {
          webhookUrl: `http://127.0.0.1:${addr.port}/hook`,
          authType: 'hmac',
          secret: 'test-webhook-secret-123456',
          filters: { eventTypes: ['card.due_soon'] },
        },
      });
      expect(subRes.status).toBe(201);

      const encryptionKey = crypto.randomBytes(32).toString('base64');
      const webhookConfig = readConfig({
        AUTH_MODE: 'emulator',
        FUNCTIONS_EMULATOR: 'true',
        NODE_ENV: 'test',
        WEBHOOK_ENCRYPTION_KEY: encryptionKey,
      });

      // Re-create subscription encrypted with our known test key so dispatchEventWebhooks can decrypt it
      const { createSubscriptionHandler } = await import('../src/handlers/subscriptions.js');
      await createSubscriptionHandler(
        {
          actorType: 'human',
          userId: 'user-alex',
          ownerUserId: 'user-alex',
          displayName: 'Alex Rivera',
          handle: 'alex',
          email: 'alex@example.test',
          role: 'admin',
          workosUserId: null,
        },
        {
          webhookUrl: `http://127.0.0.1:${addr.port}/isolated-hook`,
          authType: 'hmac',
          secret: 'test-webhook-secret-123456',
          filters: { eventTypes: ['card.due_soon'] },
        },
        { db, config: webhookConfig },
      );

      const event: Event = {
        id: 'evt-isolation-1',
        type: 'card.due_soon',
        cardId: 'card-iso-1',
        visibleToUserIds: ['user-alex'],
        actor: {
          actorType: 'system',
          actorId: 'system',
          agentName: null,
          platform: null,
        },
        note: null,
        payload: {
          title: 'Isolation test card',
          assignedUserIds: ['user-alex'],
        },
        createdAt: '2026-06-01T12:00:00.000Z',
        deliveries: {},
      };

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await processCreatedEvent(event, {
        dispatchWebhooks: (evt) => dispatchEventWebhooks(evt, { db, config: webhookConfig }),
        dispatchPush: async () => {
          throw new Error('Simulated push throw');
        },
      });
      errSpy.mockRestore();

      expect(receivedPaths).toContain('/isolated-hook');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
