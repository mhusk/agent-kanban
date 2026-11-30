import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import {
  CreatePushSubscriptionInputSchema,
  DeletePushSubscriptionInputSchema,
  PushConfigResponseSchema,
  PushStateSchema,
  PushSubscriptionRecordSchema,
  type PushConfigResponse,
} from '@agent-kanban/shared';
import { getConfig, isPushConfigured, type AppConfig } from '../config.js';
import { parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import type { AuthContext } from '../types/express.js';

export const PUSH_SUBSCRIPTIONS_COLLECTION = 'pushSubscriptions';
export const PUSH_STATE_COLLECTION = 'pushState';

export interface WebPushServiceDeps {
  db?: Firestore;
  config?: AppConfig;
  now?: () => Date;
}

export function hashPushEndpoint(endpoint: string): string {
  return crypto.createHash('sha256').update(endpoint, 'utf8').digest('hex');
}

export async function getPushConfig(
  auth: Pick<AuthContext, 'userId'>,
  deps: WebPushServiceDeps = {},
): Promise<PushConfigResponse> {
  const db = deps.db ?? getDb();
  const config = deps.config ?? getConfig();

  const [subsSnap, stateSnap] = await Promise.all([
    db.collection(PUSH_SUBSCRIPTIONS_COLLECTION).where('ownerUserId', '==', auth.userId).get(),
    db.collection(PUSH_STATE_COLLECTION).doc(auth.userId).get(),
  ]);

  const rawState = stateSnap.exists ? (stateSnap.data() ?? {}) : null;
  const parsedState = rawState ? PushStateSchema.safeParse(rawState) : null;
  const unreadCount = parsedState?.success ? parsedState.data.unreadCount : 0;
  const configured = isPushConfigured(config);

  return PushConfigResponseSchema.parse({
    configured,
    publicKey: configured ? config.vapidPublicKey : null,
    subscriptionCount: subsSnap.size,
    unreadCount,
  });
}

export async function upsertPushSubscription(
  auth: Pick<AuthContext, 'userId'>,
  rawBody: unknown,
  deps: WebPushServiceDeps = {},
): Promise<{ ok: true; id: string }> {
  const input = parseWithSchema(
    CreatePushSubscriptionInputSchema,
    rawBody,
    'Invalid push subscription payload',
  );
  const db = deps.db ?? getDb();
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const id = hashPushEndpoint(input.endpoint);
  const ref = db.collection(PUSH_SUBSCRIPTIONS_COLLECTION).doc(id);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existing = snap.exists ? (snap.data() ?? {}) : null;
    const preserveCreatedAt =
      existing !== null &&
      existing.ownerUserId === auth.userId &&
      typeof existing.createdAt === 'string' &&
      existing.createdAt.length > 0;

    const record = PushSubscriptionRecordSchema.parse({
      id,
      ownerUserId: auth.userId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      expirationTime: input.expirationTime ?? null,
      createdAt: preserveCreatedAt ? existing.createdAt : nowIso,
      updatedAt: nowIso,
    });

    tx.set(ref, record);
  });

  return { ok: true, id };
}

export async function deletePushSubscription(
  auth: Pick<AuthContext, 'userId'>,
  rawBody: unknown,
  deps: WebPushServiceDeps = {},
): Promise<{ deleted: boolean }> {
  const input = parseWithSchema(
    DeletePushSubscriptionInputSchema,
    rawBody,
    'Invalid push subscription delete payload',
  );
  const db = deps.db ?? getDb();
  const id = hashPushEndpoint(input.endpoint);
  const ref = db.collection(PUSH_SUBSCRIPTIONS_COLLECTION).doc(id);

  const deleted = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      return false;
    }
    const existing = snap.data() ?? {};
    if (existing.ownerUserId !== auth.userId) {
      return false;
    }
    tx.delete(ref);
    return true;
  });

  return { deleted };
}

export async function ackPushUnread(
  auth: Pick<AuthContext, 'userId'>,
  deps: WebPushServiceDeps = {},
): Promise<{ unreadCount: number }> {
  const db = deps.db ?? getDb();
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const state = PushStateSchema.parse({
    unreadCount: 0,
    updatedAt: nowIso,
  });

  await db.collection(PUSH_STATE_COLLECTION).doc(auth.userId).set(state);

  return { unreadCount: 0 };
}
