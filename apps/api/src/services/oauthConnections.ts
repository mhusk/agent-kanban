import type { Firestore } from 'firebase-admin/firestore';
import { AgentConnectionSchema, type AgentConnection, type User } from '@agent-kanban/shared';
import type { AppConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { deriveOauthHarnessPlatformName, oauthConnectionDocId } from '../lib/workosConnect.js';
import {
  findUserAuthorizedApplicationByClientId,
  type WorkosAuthorizedApplication,
} from './workosConnectClient.js';

export const MAX_REVOKED_SIDS = 50;
export const LAST_USED_THROTTLE_MS = 15 * 60 * 1000;

export function stripInternalAgentConnectionFields(
  rawData: Record<string, unknown>,
): Record<string, unknown> {
  const {
    hashedKey: _hashedKey,
    oauthSessionId: _oauthSessionId,
    revokedSids: _revokedSids,
    revokedAt: _revokedAt,
    platformUserEdited: _platformUserEdited,
    clientInfoName: _clientInfoName,
    workosAppName: _workosAppName,
    ...rest
  } = rawData;
  return rest;
}

function parsePublicConnection(id: string, rawData: Record<string, unknown>): AgentConnection {
  const parsed = AgentConnectionSchema.safeParse({
    ...stripInternalAgentConnectionFields(rawData),
    id,
  });
  if (!parsed.success) {
    throw new AppError(
      500,
      'INVALID_CONNECTION_RECORD',
      `Stored agent connection "${id}" failed schema validation`,
    );
  }
  return parsed.data;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

function readNullableString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseRevokedAtMs(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function shouldUpdateLastUsed(
  existingIso: string | null,
  nowMs: number,
  throttleMs: number = LAST_USED_THROTTLE_MS,
): boolean {
  if (existingIso === null) {
    return true;
  }
  const existingMs = Date.parse(existingIso);
  if (!Number.isFinite(existingMs)) {
    return true;
  }
  return nowMs - existingMs >= throttleMs;
}

export interface ResolveOrCreateOAuthConnectionInput {
  db: Firestore;
  user: User;
  clientId: string;
  sessionId: string | null;
  issuedAtMs?: number | null;
  clientInfoName?: string | null;
  config: Pick<AppConfig, 'workosApiKey'>;
  now?: () => Date;
  findWorkosAppFn?: (
    workosUserId: string,
    oauthClientId: string,
    apiKey: string,
  ) => Promise<WorkosAuthorizedApplication | null>;
}

interface PlanExistingOAuthInput {
  clientId: string;
  sessionId: string | null;
  issuedAtMs: number | null;
  incomingClientInfo: string | null;
  nowIso: string;
  nowMs: number;
}

function planExistingOAuthConnectionUpdate(
  data: Record<string, unknown>,
  input: PlanExistingOAuthInput,
): Record<string, unknown> {
  const { clientId, sessionId, issuedAtMs, incomingClientInfo, nowIso, nowMs } = input;
  const revokedSids = readStringArray(data.revokedSids);
  const currentSessionId = readNullableString(data.oauthSessionId);
  const revokedAtMs = parseRevokedAtMs(data.revokedAt);
  const isRevoked = data.revoked === true;
  const platformUserEdited = data.platformUserEdited === true;
  const storedClientInfoName = readNullableString(data.clientInfoName);
  const storedWorkosAppName = readNullableString(data.workosAppName);
  const storedLastUsedAt = readNullableString(data.lastUsedAt);
  const currentPlatform =
    typeof data.platform === 'string' && data.platform.trim().length > 0
      ? data.platform.trim()
      : deriveOauthHarnessPlatformName({ clientId });

  if (sessionId !== null && revokedSids.includes(sessionId)) {
    throw new AppError(401, 'CONNECTION_REVOKED', 'OAuth connection has been disconnected');
  }

  if (revokedAtMs !== null && (issuedAtMs === null || issuedAtMs <= revokedAtMs)) {
    throw new AppError(401, 'CONNECTION_REVOKED', 'OAuth connection has been disconnected');
  }

  const updates: Record<string, unknown> = {};

  if (isRevoked) {
    const isIssuedAfterRevocation =
      issuedAtMs !== null && (revokedAtMs === null || issuedAtMs > revokedAtMs);
    const isFreshConsent =
      sessionId !== null &&
      sessionId !== currentSessionId &&
      !revokedSids.includes(sessionId) &&
      isIssuedAfterRevocation;
    if (!isFreshConsent) {
      throw new AppError(401, 'CONNECTION_REVOKED', 'OAuth connection has been disconnected');
    }
    updates.revoked = false;
    updates.revokedUpstream = false;
    updates.oauthSessionId = sessionId;
  } else if (sessionId !== null && sessionId !== currentSessionId) {
    updates.oauthSessionId = sessionId;
  }

  if (incomingClientInfo !== null && incomingClientInfo !== storedClientInfoName) {
    updates.clientInfoName = incomingClientInfo;
    if (!platformUserEdited && storedWorkosAppName === null) {
      const upgradedPlatform = deriveOauthHarnessPlatformName({
        workosAppName: null,
        clientInfoName: incomingClientInfo,
        clientId,
      });
      if (upgradedPlatform !== currentPlatform) {
        updates.platform = upgradedPlatform;
      }
    }
  }

  const hasOtherUpdates = Object.keys(updates).length > 0;
  if (hasOtherUpdates || shouldUpdateLastUsed(storedLastUsedAt, nowMs)) {
    updates.lastUsedAt = nowIso;
  }

  return updates;
}

/**
 * Atomically resolves or creates a user's personal `authType: 'oauth'` agent
 * connection for a WorkOS Connect client ID.
 * - Rejects revoked consent `sid` values immediately with `401 CONNECTION_REVOKED`.
 * - Short-circuits steady-state reads when no metadata or `lastUsedAt` update is due.
 * - Auto-reactivates a disconnected row when a fresh consent `sid` arrives,
 *   preserving user-edited `platform`, `defaultAgentName`, and `handle`.
 * - Never calls external HTTP inside the Firestore transaction.
 */
export async function resolveOrCreateOAuthConnection(
  input: ResolveOrCreateOAuthConnectionInput,
): Promise<AgentConnection> {
  const { db, user, clientId, sessionId, config } = input;
  const issuedAtMs =
    typeof input.issuedAtMs === 'number' && Number.isFinite(input.issuedAtMs)
      ? input.issuedAtMs
      : null;
  const incomingClientInfo = readNullableString(input.clientInfoName);
  const nowDate = (input.now ?? (() => new Date()))();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const docId = oauthConnectionDocId(user.id, clientId);
  const connRef = db.collection('agentConnections').doc(docId);
  const planInput: PlanExistingOAuthInput = {
    clientId,
    sessionId,
    issuedAtMs,
    incomingClientInfo,
    nowIso,
    nowMs,
  };

  // Best-effort lookup before entering the Firestore transaction so steady-state
  // throttled reads avoid a second read/transaction and no HTTP runs in a transaction.
  const preCheck = await connRef.get();
  if (preCheck.exists) {
    const preData = preCheck.data() ?? {};
    const preUpdates = planExistingOAuthConnectionUpdate(preData, planInput);
    if (Object.keys(preUpdates).length === 0) {
      return parsePublicConnection(preCheck.id, preData);
    }
  }

  let workosApp: WorkosAuthorizedApplication | null = null;
  if (!preCheck.exists && config.workosApiKey && user.workosUserId) {
    const findFn = input.findWorkosAppFn ?? findUserAuthorizedApplicationByClientId;
    workosApp = await findFn(user.workosUserId, clientId, config.workosApiKey);
  }

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);

    if (!snap.exists) {
      const workosAppName = readNullableString(workosApp?.name);
      const platform = deriveOauthHarnessPlatformName({
        workosAppName,
        clientInfoName: incomingClientInfo,
        clientId,
      });

      const connection = AgentConnectionSchema.parse({
        id: docId,
        ownerUserId: user.id,
        platform,
        defaultAgentName: null,
        handle: null,
        authType: 'oauth',
        keyPrefix: null,
        oauthClientId: clientId,
        oauthApplicationId: workosApp?.applicationId ?? null,
        lastUsedAt: nowIso,
        revokedUpstream: false,
        revoked: false,
        rotatedAt: null,
        createdAt: nowIso,
      });

      tx.set(connRef, {
        ...connection,
        oauthSessionId: sessionId,
        revokedSids: [],
        revokedAt: null,
        platformUserEdited: false,
        clientInfoName: incomingClientInfo,
        workosAppName,
      });

      return connection;
    }

    const data = snap.data() ?? {};
    const updates = planExistingOAuthConnectionUpdate(data, planInput);
    if (Object.keys(updates).length === 0) {
      return parsePublicConnection(snap.id, data);
    }

    tx.update(connRef, updates);
    return parsePublicConnection(snap.id, { ...data, ...updates });
  });
}
