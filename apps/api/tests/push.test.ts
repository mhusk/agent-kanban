import crypto from 'node:crypto';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentConnection, PushConfigResponse } from '@agent-kanban/shared';
import { seedEmulator } from '../../../scripts/seed-emulator.js';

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

describe('Push subscriptions and unread state storage (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;
  let samToken: string;
  let alexApiKey: string;

  beforeAll(() => {
    process.env.FUNCTIONS_EMULATOR = 'true';
    db = getTestFirestore();
  });

  beforeEach(async () => {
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
  });

  it('degrades gracefully when VAPID env is unset and never leaks endpoints or keys', async () => {
    const res = await apiRequest<PushConfigResponse>('/api/push/config', { token: alexToken });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      configured: false,
      publicKey: null,
      subscriptionCount: 0,
      unreadCount: 0,
    });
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

    // Sam cannot delete Alex's subscription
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

    // A second user posting the same endpoint takes ownership (e.g. shared device / Dev Switcher)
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

    // Owner deletes their own endpoint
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
});
