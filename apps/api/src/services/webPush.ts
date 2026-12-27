import crypto from 'node:crypto';
import https from 'node:https';
import { isIP } from 'node:net';
import type { Firestore, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { getVapidHeaders, sendNotification } from 'web-push';
import {
  CreatePushSubscriptionInputSchema,
  DeletePushSubscriptionInputSchema,
  PushConfigResponseSchema,
  PushStateSchema,
  PushSubscriptionRecordSchema,
  type Event,
  type PushConfigResponse,
  type PushSubscriptionRecord,
} from '@agent-kanban/shared';
import { getConfig, isPushConfigured, type AppConfig } from '../config.js';
import { logCaughtError, redactLogText, safeLogId } from '../lib/errorLog.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import {
  normalizeWebhookHostname,
  resolveVerifiedWebhookDestination,
  webhookUrlSyntaxRefusal,
  type WebhookHostResolver,
} from '../lib/webhookDestination.js';
import type { AuthContext } from '../types/express.js';

export const PUSH_SUBSCRIPTIONS_COLLECTION = 'pushSubscriptions';
export const PUSH_STATE_COLLECTION = 'pushState';

export const DECLARATIVE_WEB_PUSH_MARKER = 8030 as const;
export const MAX_WEB_PUSH_PAYLOAD_BYTES = 3993;
export const PUSH_TTL_SECONDS = 86400;
export const PUSH_TIMEOUT_MS = 5000;
export const VAPID_JWT_LIFETIME_SECONDS = 12 * 60 * 60;
export const VAPID_JWT_REFRESH_MARGIN_SECONDS = 60 * 60;

export type PushUrgency = 'very-low' | 'low' | 'normal' | 'high';

export interface DeclarativePushPayload {
  web_push: typeof DECLARATIVE_WEB_PUSH_MARKER;
  notification: {
    title: string;
    body?: string;
    navigate: string;
    tag?: string;
    lang?: string;
  };
  app_badge?: number;
}

export interface PushPlan {
  recipientUserIds: string[];
  title: string;
  body: string;
  navigate: string;
  tag: string;
  topic: string;
  urgency: PushUrgency;
}

export interface PushSendOptions {
  TTL: number;
  urgency: PushUrgency;
  topic: string;
  contentEncoding: 'aes128gcm';
  headers: Record<string, string>;
  agent?: https.Agent;
  timeout?: number;
}

export interface PushSendResult {
  statusCode?: number;
  headers?: Record<string, string | string[] | undefined>;
  body?: string;
}

/**
 * Encodes an arbitrary notification collapse tag into a deterministic 24-char
 * URL-safe base64 token (18 bytes) accepted by APNs as an RFC 8030 Topic header.
 * Apple rejects Topic values with `length % 4 === 1` (`BadWebPushTopic`).
 */
export function formatPushTopic(tag: string): string {
  return crypto
    .createHash('sha256')
    .update(tag, 'utf8')
    .digest()
    .subarray(0, 18)
    .toString('base64url');
}

export type PushSendFn = (
  subscription: {
    endpoint: string;
    keys: {
      p256dh: string;
      auth: string;
    };
  },
  payload: string,
  options: PushSendOptions,
) => Promise<PushSendResult>;

export interface WebPushServiceDeps {
  db?: Firestore;
  config?: AppConfig;
  now?: () => Date;
  sendPushFn?: PushSendFn;
  resolveHost?: WebhookHostResolver;
  logger?: Pick<Console, 'warn' | 'error'>;
}

export interface SendPushToUserResult {
  attempted: number;
  sent: number;
  failed: number;
  removed: number;
  unreadCount: number;
}

export interface DispatchEventPushResult {
  skipped: boolean;
  recipients: number;
  attempted: number;
  sent: number;
  failed: number;
  removed: number;
}

interface CachedVapidHeader {
  authorization: string;
  expiresAtSec: number;
}

const vapidHeaderCache = new Map<string, CachedVapidHeader>();

export function clearVapidHeaderCache(): void {
  vapidHeaderCache.clear();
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
  const endpointRefusal = webhookUrlSyntaxRefusal(input.endpoint, { allowLoopbackHttp: false });
  if (endpointRefusal !== null) {
    throw new AppError(400, 'VALIDATION_ERROR', endpointRefusal);
  }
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

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

interface PushEventTemplate {
  title: string;
  tagPrefix: string;
  urgency: PushUrgency;
  mode: 'assignees' | 'mentions';
}

const PUSH_EVENT_TEMPLATES: Partial<Record<Event['type'], PushEventTemplate>> = {
  'card.due_soon': {
    title: 'Due soon',
    tagPrefix: 'due-',
    urgency: 'normal',
    mode: 'assignees',
  },
  'card.overdue': {
    title: 'Overdue',
    tagPrefix: 'overdue-',
    urgency: 'high',
    mode: 'assignees',
  },
  'card.unsnoozed': {
    title: 'Back on your list',
    tagPrefix: 'unsnooze-',
    urgency: 'normal',
    mode: 'assignees',
  },
  'card.follow_up_due': {
    title: 'Follow-up due',
    tagPrefix: 'followup-',
    urgency: 'normal',
    mode: 'assignees',
  },
  'card.check_back_due': {
    title: 'Check-back due',
    tagPrefix: 'checkback-',
    urgency: 'normal',
    mode: 'assignees',
  },
  'card.commented': {
    title: 'Mentioned you',
    tagPrefix: 'mention-',
    urgency: 'normal',
    mode: 'mentions',
  },
};

export function buildPushPlanForEvent(event: Event, publicAppOrigin: string): PushPlan | null {
  if (event.actor.actorType === 'agent') {
    return null;
  }

  const template = PUSH_EVENT_TEMPLATES[event.type];
  if (!template) {
    return null;
  }

  const visibleSet = new Set(event.visibleToUserIds);
  let rawRecipients: string[];
  if (template.mode === 'assignees') {
    rawRecipients = readStringArray(event.payload.assignedUserIds).filter((id) =>
      visibleSet.has(id),
    );
  } else {
    rawRecipients = readStringArray(event.payload.mentions).filter(
      (id) => visibleSet.has(id) && id !== event.actor.actorId,
    );
  }

  const recipientUserIds = uniqueStrings(rawRecipients);
  if (recipientUserIds.length === 0) {
    return null;
  }

  const normalizedOrigin = publicAppOrigin.replace(/\/+$/, '');
  const cardId =
    typeof event.cardId === 'string' && event.cardId.trim().length > 0 ? event.cardId.trim() : null;
  const navigate = cardId
    ? `${normalizedOrigin}/cards/${encodeURIComponent(cardId)}`
    : `${normalizedOrigin}/`;

  const shortHash = crypto
    .createHash('sha256')
    .update(cardId ?? event.id, 'utf8')
    .digest('hex')
    .slice(0, 16);
  const tag = `${template.tagPrefix}${shortHash}`;
  const topic = formatPushTopic(tag);
  const body = typeof event.payload.title === 'string' ? event.payload.title.trim() : '';

  return {
    recipientUserIds,
    title: template.title,
    body,
    navigate,
    tag,
    topic,
    urgency: template.urgency,
  };
}

function fitBodyToPayloadLimit(
  body: string,
  makePayload: (candidateBody?: string) => DeclarativePushPayload,
): DeclarativePushPayload {
  const full = makePayload(body);
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= MAX_WEB_PUSH_PAYLOAD_BYTES) {
    return full;
  }

  const chars = Array.from(body);
  let low = 0;
  let high = chars.length;
  let best = '';
  let found = false;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = mid === chars.length ? body : `${chars.slice(0, mid).join('')}…`;
    const size = Buffer.byteLength(JSON.stringify(makePayload(candidate)), 'utf8');
    if (size <= MAX_WEB_PUSH_PAYLOAD_BYTES) {
      best = candidate;
      found = true;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (found) {
    return makePayload(best);
  }

  return makePayload(undefined);
}

export function buildServerDeclarativePushPayload(input: {
  title: string;
  body?: string;
  navigate: string;
  tag: string;
  appBadge: number;
}): DeclarativePushPayload {
  const title = input.title.trim();
  const body = input.body?.trim() ?? '';

  const makePayload = (candidateBody?: string): DeclarativePushPayload => ({
    web_push: DECLARATIVE_WEB_PUSH_MARKER,
    notification: {
      title,
      ...(candidateBody !== undefined && candidateBody.length > 0 ? { body: candidateBody } : {}),
      navigate: input.navigate,
      tag: input.tag,
      lang: 'en',
    },
    app_badge: input.appBadge,
  });

  if (body.length === 0) {
    return makePayload(undefined);
  }

  return fitBodyToPayloadLimit(body, makePayload);
}

export function getCachedVapidAuthorizationHeader(params: {
  endpoint: string;
  subject: string;
  publicKey: string;
  privateKey: string;
  now?: () => Date;
}): string {
  const origin = new URL(params.endpoint).origin;
  const nowSec = Math.floor((params.now ?? (() => new Date()))().getTime() / 1000);
  const cacheKey = `${origin}|${params.subject}|${params.publicKey}`;
  const cached = vapidHeaderCache.get(cacheKey);
  if (cached && cached.expiresAtSec - nowSec > VAPID_JWT_REFRESH_MARGIN_SECONDS) {
    return cached.authorization;
  }

  const expiresAtSec = nowSec + VAPID_JWT_LIFETIME_SECONDS;
  const headers = getVapidHeaders(
    origin,
    params.subject,
    params.publicKey,
    params.privateKey,
    'aes128gcm',
    expiresAtSec,
  );
  vapidHeaderCache.set(cacheKey, {
    authorization: headers.Authorization,
    expiresAtSec,
  });
  return headers.Authorization;
}

interface PushSendTarget {
  title: string;
  body: string;
  navigate: string;
  tag: string;
  topic: string;
  urgency: PushUrgency;
}

const SAFE_PUSH_ERROR_CODE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_PUSH_ERROR_REASON_LENGTH = 160;

function sanitizePushErrorText(value: string): string {
  let cleaned = '';
  for (const char of redactLogText(value)) {
    const code = char.charCodeAt(0);
    if (code === 10 || code === 13 || code === 9) {
      cleaned += ' ';
    } else if (code > 31 && code !== 127) {
      cleaned += char;
    }
  }
  const normalized = cleaned.replace(/ {2,}/g, ' ').trim();
  if (normalized.length <= MAX_PUSH_ERROR_REASON_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_PUSH_ERROR_REASON_LENGTH)}…`;
}

function extractSafePushBodyReason(body: string): string | null {
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (SAFE_PUSH_ERROR_CODE_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('{') && trimmed.length <= 2048) {
    try {
      const parsed = JSON.parse(trimmed) as { reason?: unknown; error?: unknown };
      const candidate =
        typeof parsed.reason === 'string'
          ? parsed.reason.trim()
          : typeof parsed.error === 'string'
            ? parsed.error.trim()
            : '';
      if (SAFE_PUSH_ERROR_CODE_PATTERN.test(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore malformed JSON; never log raw upstream response bodies verbatim.
    }
  }
  return null;
}

export function readPushErrorDetails(error: unknown): {
  statusCode: number | null;
  apnsId: string | null;
  reason: string;
} {
  if (typeof error !== 'object' || error === null) {
    const reason = sanitizePushErrorText(String(error));
    return {
      statusCode: null,
      apnsId: null,
      reason: reason.length > 0 ? reason : 'Unknown push delivery error',
    };
  }
  const errObj = error as {
    statusCode?: unknown;
    headers?: Record<string, unknown>;
    body?: unknown;
    message?: unknown;
  };
  const statusCode = typeof errObj.statusCode === 'number' ? errObj.statusCode : null;
  const rawApnsId = errObj.headers?.['apns-id'];
  const apnsId = typeof rawApnsId === 'string' ? (safeLogId(rawApnsId) ?? null) : null;
  const bodyReason =
    typeof errObj.body === 'string' ? extractSafePushBodyReason(errObj.body) : null;
  const messageReason =
    typeof errObj.message === 'string' ? sanitizePushErrorText(errObj.message) : '';
  const reason =
    bodyReason ??
    (messageReason.length > 0
      ? messageReason
      : statusCode !== null
        ? `HTTP ${statusCode}`
        : 'Unknown push delivery error');
  return { statusCode, apnsId, reason };
}

export function createPinnedPushAgent(
  expectedHost: string,
  addresses: readonly string[],
): https.Agent {
  const normalizedExpectedHost = normalizeWebhookHostname(expectedHost);
  const entries = addresses
    .map((address) => ({ address, family: isIP(address) }))
    .filter(
      (entry): entry is { address: string; family: 4 | 6 } =>
        entry.family === 4 || entry.family === 6,
    );

  return new https.Agent({
    keepAlive: false,
    lookup(hostname, options, callback) {
      const normalized = normalizeWebhookHostname(hostname);
      if (normalized !== normalizedExpectedHost) {
        const err = Object.assign(
          new Error(`Unexpected hostname "${hostname}" during pinned push delivery`),
          { code: 'ENOTFOUND' },
        );
        callback(err, '', 4);
        return;
      }

      const rawFamily =
        typeof options === 'number'
          ? options
          : typeof options === 'object' && options !== null
            ? options.family
            : undefined;
      const requestedFamily =
        rawFamily === 4 || rawFamily === 'IPv4'
          ? 4
          : rawFamily === 6 || rawFamily === 'IPv6'
            ? 6
            : undefined;
      const filtered =
        requestedFamily === 4 || requestedFamily === 6
          ? entries.filter((entry) => entry.family === requestedFamily)
          : entries;

      if (filtered.length === 0) {
        const err = Object.assign(new Error(`No pinned IP address available for "${hostname}"`), {
          code: 'ENOTFOUND',
        });
        callback(err, '', 4);
        return;
      }

      if (typeof options === 'object' && options !== null && options.all === true) {
        callback(null, filtered);
        return;
      }

      const first = filtered[0]!;
      callback(null, first.address, first.family);
    },
  });
}

async function deliverToSubscriptions(params: {
  db: Firestore;
  config: AppConfig;
  userId: string;
  target: PushSendTarget;
  subscriptionDocs: QueryDocumentSnapshot[];
  now: () => Date;
  sendPushFn: PushSendFn;
  resolveHost?: WebhookHostResolver;
  logger: Pick<Console, 'warn' | 'error'>;
}): Promise<SendPushToUserResult> {
  if (params.subscriptionDocs.length === 0) {
    return { attempted: 0, sent: 0, failed: 0, removed: 0, unreadCount: 0 };
  }

  const nowIso = params.now().toISOString();
  const stateRef = params.db.collection(PUSH_STATE_COLLECTION).doc(params.userId);
  const unreadCount = await params.db.runTransaction(async (tx) => {
    const snap = await tx.get(stateRef);
    const existing = snap.exists ? (snap.data() ?? {}) : null;
    const prevCount =
      existing !== null &&
      typeof existing.unreadCount === 'number' &&
      Number.isInteger(existing.unreadCount) &&
      existing.unreadCount >= 0
        ? existing.unreadCount
        : 0;
    const nextCount = prevCount + 1;
    tx.set(
      stateRef,
      PushStateSchema.parse({
        unreadCount: nextCount,
        updatedAt: nowIso,
      }),
    );
    return nextCount;
  });

  const payloadJson = JSON.stringify(
    buildServerDeclarativePushPayload({
      title: params.target.title,
      body: params.target.body,
      navigate: params.target.navigate,
      tag: params.target.tag,
      appBadge: unreadCount,
    }),
  );

  let sent = 0;
  let failed = 0;
  let removed = 0;

  await Promise.all(
    params.subscriptionDocs.map(async (docSnap) => {
      const parsedSub = PushSubscriptionRecordSchema.safeParse({
        ...docSnap.data(),
        id: docSnap.id,
      });
      if (!parsedSub.success) {
        params.logger.warn(`Invalid push subscription doc "${docSnap.id}", deleting`);
        await docSnap.ref.delete();
        removed += 1;
        return;
      }

      const sub: PushSubscriptionRecord = parsedSub.data;
      const syntaxRefusal = webhookUrlSyntaxRefusal(sub.endpoint, {
        allowLoopbackHttp: false,
      });
      if (syntaxRefusal !== null) {
        params.logger.warn(
          `Refusing invalid push subscription doc "${safeLogId(docSnap.id) ?? 'unknown'}", deleting: ${syntaxRefusal}`,
        );
        await docSnap.ref.delete();
        removed += 1;
        return;
      }

      const destination = await resolveVerifiedWebhookDestination(sub.endpoint, {
        allowLoopbackHttp: false,
        resolveHost: params.resolveHost,
      });
      if (!destination.ok) {
        if (destination.refusal.includes('resolved to non-public address')) {
          params.logger.warn(
            `Push delivery refused for doc "${safeLogId(docSnap.id) ?? 'unknown'}", deleting: ${destination.refusal}`,
          );
          await docSnap.ref.delete();
          removed += 1;
        } else {
          params.logger.warn(
            `Push delivery refused for doc "${safeLogId(docSnap.id) ?? 'unknown'}": ${destination.refusal}`,
          );
          failed += 1;
        }
        return;
      }

      const expectedHost = normalizeWebhookHostname(new URL(sub.endpoint).hostname);
      const pinnedAgent = createPinnedPushAgent(expectedHost, destination.addresses);
      try {
        const authorization = getCachedVapidAuthorizationHeader({
          endpoint: sub.endpoint,
          subject: params.config.vapidSubject!,
          publicKey: params.config.vapidPublicKey!,
          privateKey: params.config.vapidPrivateKey!,
          now: params.now,
        });

        await params.sendPushFn(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payloadJson,
          {
            TTL: PUSH_TTL_SECONDS,
            urgency: params.target.urgency,
            topic: params.target.topic,
            contentEncoding: 'aes128gcm',
            headers: {
              Authorization: authorization,
            },
            agent: pinnedAgent,
            timeout: PUSH_TIMEOUT_MS,
          },
        );
        sent += 1;
      } catch (error) {
        const details = readPushErrorDetails(error);
        if (details.statusCode === 404 || details.statusCode === 410) {
          await docSnap.ref.delete();
          removed += 1;
          return;
        }

        failed += 1;
        if (
          details.statusCode === 429 ||
          details.statusCode === 500 ||
          details.statusCode === 503
        ) {
          params.logger.warn(
            `Push delivery transient failure (status=${details.statusCode}, apns-id=${details.apnsId ?? 'none'}, reason=${details.reason})`,
          );
          return;
        }

        params.logger.error(
          `Push delivery rejected (status=${details.statusCode ?? 'unknown'}, apns-id=${details.apnsId ?? 'none'}, reason=${details.reason})`,
        );
      } finally {
        pinnedAgent.destroy();
      }
    }),
  );

  return {
    attempted: params.subscriptionDocs.length,
    sent,
    failed,
    removed,
    unreadCount,
  };
}

export async function dispatchEventPush(
  event: Event,
  deps: WebPushServiceDeps = {},
): Promise<DispatchEventPushResult> {
  const config = deps.config ?? getConfig();
  const logger = deps.logger ?? console;
  if (!isPushConfigured(config)) {
    return { skipped: true, recipients: 0, attempted: 0, sent: 0, failed: 0, removed: 0 };
  }

  const plan = buildPushPlanForEvent(event, config.publicAppOrigin!);
  if (!plan) {
    return { skipped: false, recipients: 0, attempted: 0, sent: 0, failed: 0, removed: 0 };
  }

  const db = deps.db ?? getDb();
  const now = deps.now ?? (() => new Date());
  const sendPushFn: PushSendFn =
    deps.sendPushFn ??
    ((subscription, payload, options) => sendNotification(subscription, payload, options));

  let attempted = 0;
  let sent = 0;
  let failed = 0;
  let removed = 0;

  for (const recipientId of plan.recipientUserIds) {
    try {
      const subsSnap = await db
        .collection(PUSH_SUBSCRIPTIONS_COLLECTION)
        .where('ownerUserId', '==', recipientId)
        .get();
      if (subsSnap.empty) {
        continue;
      }

      const result = await deliverToSubscriptions({
        db,
        config,
        userId: recipientId,
        target: {
          title: plan.title,
          body: plan.body,
          navigate: plan.navigate,
          tag: plan.tag,
          topic: plan.topic,
          urgency: plan.urgency,
        },
        subscriptionDocs: subsSnap.docs,
        now,
        sendPushFn,
        resolveHost: deps.resolveHost,
        logger,
      });

      attempted += result.attempted;
      sent += result.sent;
      failed += result.failed;
      removed += result.removed;
    } catch (error) {
      const recipient = safeLogId(recipientId) ?? 'unknown';
      logCaughtError(`Failed sending push to recipient ${recipient}`, error);
    }
  }

  return {
    skipped: false,
    recipients: plan.recipientUserIds.length,
    attempted,
    sent,
    failed,
    removed,
  };
}

export async function sendTestPush(
  auth: Pick<AuthContext, 'userId'>,
  deps: WebPushServiceDeps = {},
): Promise<Omit<SendPushToUserResult, 'attempted'>> {
  const config = deps.config ?? getConfig();
  if (!isPushConfigured(config)) {
    throw new AppError(503, 'PUSH_NOT_CONFIGURED', 'Web push is not configured on this server');
  }

  const db = deps.db ?? getDb();
  const subsSnap = await db
    .collection(PUSH_SUBSCRIPTIONS_COLLECTION)
    .where('ownerUserId', '==', auth.userId)
    .get();

  if (subsSnap.empty) {
    throw new AppError(
      400,
      'NO_PUSH_SUBSCRIPTION',
      'No active push subscription found for this account',
    );
  }

  const now = deps.now ?? (() => new Date());
  const logger = deps.logger ?? console;
  const sendPushFn: PushSendFn =
    deps.sendPushFn ??
    ((subscription, payload, options) => sendNotification(subscription, payload, options));
  const origin = config.publicAppOrigin!.replace(/\/+$/, '');

  const result = await deliverToSubscriptions({
    db,
    config,
    userId: auth.userId,
    target: {
      title: 'Notifications are on',
      body: 'Home Screen alerts are ready',
      navigate: `${origin}/`,
      tag: 'push-test',
      topic: formatPushTopic('push-test'),
      urgency: 'normal',
    },
    subscriptionDocs: subsSnap.docs,
    now,
    sendPushFn,
    resolveHost: deps.resolveHost,
    logger,
  });

  return {
    sent: result.sent,
    failed: result.failed,
    removed: result.removed,
    unreadCount: result.unreadCount,
  };
}
