import crypto from 'node:crypto';
import type { DocumentData, Firestore } from 'firebase-admin/firestore';
import {
  AgentConnectionSchema,
  CreateAgentConnectionSchema,
  EntityIdSchema,
  UpdateAgentConnectionSchema,
  type AgentConnection,
} from '@agent-kanban/shared';
import { generateApiKey } from '../lib/apiKeys.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import type { AuthContext } from '../types/express.js';
import type { HandlerDeps } from './cards.js';

import type { AppConfig } from '../config.js';
import { getConfig } from '../config.js';
import { evictAgentConnectionCache } from '../middleware/auth.js';
import {
  MAX_REVOKED_SIDS,
  stripInternalAgentConnectionFields,
} from '../services/oauthConnections.js';
import {
  findUserAuthorizedApplicationByClientId,
  revokeUserAuthorizedApplication,
  type WorkosAuthorizedApplication,
} from '../services/workosConnectClient.js';

function connectionOwnsHandle(data: DocumentData, handle: string): boolean {
  return data.revoked !== true && typeof data.handle === 'string' && data.handle === handle;
}

/** Household user handles share one `@` namespace with non-revoked agent connections. */
export async function assertUserHandleNotUsedByAgent(db: Firestore, handle: string): Promise<void> {
  const snap = await db.collection('agentConnections').where('handle', '==', handle).get();
  if (snap.docs.some((doc) => connectionOwnsHandle(doc.data(), handle))) {
    throw new AppError(
      409,
      'USER_HANDLE_EXISTS',
      `Handle "@${handle}" is already used by an agent connection`,
    );
  }
}

async function assertAgentHandleAvailable(
  db: Firestore,
  ownerUserId: string,
  handle: string,
  exceptConnectionId?: string,
): Promise<void> {
  const [ownerSnap, userSnap] = await Promise.all([
    db.collection('agentConnections').where('ownerUserId', '==', ownerUserId).get(),
    db.collection('users').where('handle', '==', handle).limit(1).get(),
  ]);

  if (!userSnap.empty) {
    throw new AppError(
      409,
      'HANDLE_IN_USE',
      `Handle "@${handle}" is already used by a household member`,
    );
  }

  for (const doc of ownerSnap.docs) {
    if (exceptConnectionId !== undefined && doc.id === exceptConnectionId) {
      continue;
    }
    if (connectionOwnsHandle(doc.data(), handle)) {
      throw new AppError(
        409,
        'HANDLE_IN_USE',
        `Handle "@${handle}" is already used by one of your agent connections`,
      );
    }
  }
}

export function toPublicAgentConnection(
  id: string,
  rawData: Record<string, unknown>,
): AgentConnection {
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

export async function listAgentConnectionsHandler(
  auth: AuthContext,
  deps: HandlerDeps = {},
): Promise<{ connections: AgentConnection[] }> {
  const db = deps.db ?? getDb();
  const snap = await db
    .collection('agentConnections')
    .where('ownerUserId', '==', auth.userId)
    .get();

  const connections = snap.docs
    .map((doc) => toPublicAgentConnection(doc.id, doc.data()))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { connections };
}

export async function createAgentConnectionHandler(
  auth: AuthContext,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ connection: AgentConnection; apiKey: string }> {
  const input = parseWithSchema(
    CreateAgentConnectionSchema,
    rawInput,
    'Invalid agent connection payload',
  );
  const db = deps.db ?? getDb();
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();

  const connectionId = `conn-${crypto.randomUUID()}`;
  const { fullKey, keyPrefix, hashedKey } = generateApiKey();

  const handle = input.handle ?? null;
  if (handle !== null) {
    await assertAgentHandleAvailable(db, auth.userId, handle);
  }

  const connection = AgentConnectionSchema.parse({
    id: connectionId,
    ownerUserId: auth.userId,
    platform: input.platform,
    defaultAgentName: input.defaultAgentName ?? null,
    handle,
    authType: 'api_key',
    keyPrefix,
    oauthClientId: null,
    oauthApplicationId: null,
    lastUsedAt: null,
    revokedUpstream: false,
    revoked: false,
    rotatedAt: null,
    createdAt: nowIso,
  });

  await db
    .collection('agentConnections')
    .doc(connectionId)
    .set({
      ...connection,
      hashedKey,
    });

  return {
    connection,
    apiKey: fullKey,
  };
}

export async function updateAgentConnectionHandler(
  auth: AuthContext,
  rawConnectionId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ connection: AgentConnection }> {
  const connectionId = parseWithSchema(EntityIdSchema, rawConnectionId, 'Invalid connection ID');
  const input = parseWithSchema(
    UpdateAgentConnectionSchema,
    rawInput,
    'Invalid agent connection update payload',
  );
  const db = deps.db ?? getDb();
  const connRef = db.collection('agentConnections').doc(connectionId);

  const { connection, hashedKey } = await db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);
    const data = snap.exists ? (snap.data() ?? {}) : null;
    if (!data || data.ownerUserId !== auth.userId) {
      throw new AppError(404, 'CONNECTION_NOT_FOUND', 'Agent connection not found');
    }

    const existing = toPublicAgentConnection(snap.id, data);
    if (existing.revoked) {
      throw new AppError(400, 'CONNECTION_REVOKED', 'Cannot update a revoked agent connection');
    }

    if (input.handle !== undefined && input.handle !== null && input.handle !== existing.handle) {
      const ownerSnap = await tx.get(
        db.collection('agentConnections').where('ownerUserId', '==', auth.userId),
      );
      const userSnap = await tx.get(
        db.collection('users').where('handle', '==', input.handle).limit(1),
      );
      if (!userSnap.empty) {
        throw new AppError(
          409,
          'HANDLE_IN_USE',
          `Handle "@${input.handle}" is already used by a household member`,
        );
      }
      for (const doc of ownerSnap.docs) {
        if (doc.id === connectionId) {
          continue;
        }
        if (connectionOwnsHandle(doc.data(), input.handle)) {
          throw new AppError(
            409,
            'HANDLE_IN_USE',
            `Handle "@${input.handle}" is already used by one of your agent connections`,
          );
        }
      }
    }

    const updates: Record<string, unknown> = {};
    if (input.platform !== undefined) {
      updates.platform = input.platform;
      if (existing.authType === 'oauth') {
        updates.platformUserEdited = true;
      }
    }
    if (input.defaultAgentName !== undefined) {
      updates.defaultAgentName = input.defaultAgentName;
    }
    if (input.handle !== undefined) {
      updates.handle = input.handle;
    }

    const updated = AgentConnectionSchema.parse({
      ...existing,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
      ...(input.defaultAgentName !== undefined ? { defaultAgentName: input.defaultAgentName } : {}),
      ...(input.handle !== undefined ? { handle: input.handle } : {}),
    });

    tx.update(connRef, updates);

    return {
      connection: updated,
      hashedKey: typeof data.hashedKey === 'string' ? data.hashedKey : null,
    };
  });

  evictAgentConnectionCache({
    connectionId: connection.id,
    hashedKey,
    ownerUserId: connection.ownerUserId,
    oauthClientId: connection.oauthClientId,
  });

  return { connection };
}

export async function rotateAgentConnectionHandler(
  auth: AuthContext,
  rawConnectionId: unknown,
  deps: HandlerDeps = {},
): Promise<{ connection: AgentConnection; apiKey: string }> {
  const connectionId = parseWithSchema(EntityIdSchema, rawConnectionId, 'Invalid connection ID');
  const db = deps.db ?? getDb();
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const connRef = db.collection('agentConnections').doc(connectionId);

  const { connection, apiKey, oldHashedKey } = await db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);
    const data = snap.exists ? (snap.data() ?? {}) : null;
    if (!data || data.ownerUserId !== auth.userId) {
      throw new AppError(404, 'CONNECTION_NOT_FOUND', 'Agent connection not found');
    }

    const existing = toPublicAgentConnection(snap.id, data);
    if (existing.authType !== 'api_key') {
      throw new AppError(400, 'NOT_API_KEY_CONNECTION', 'Only API key connections can be rotated');
    }
    if (existing.revoked) {
      throw new AppError(400, 'CONNECTION_REVOKED', 'Cannot rotate a revoked agent connection');
    }

    const { fullKey, keyPrefix, hashedKey } = generateApiKey();
    const updated = AgentConnectionSchema.parse({
      ...existing,
      keyPrefix,
      rotatedAt: nowIso,
    });

    tx.update(connRef, {
      keyPrefix,
      hashedKey,
      rotatedAt: nowIso,
    });

    return {
      connection: updated,
      apiKey: fullKey,
      oldHashedKey: typeof data.hashedKey === 'string' ? data.hashedKey : null,
    };
  });

  evictAgentConnectionCache({
    connectionId: connection.id,
    hashedKey: oldHashedKey,
  });

  return {
    connection,
    apiKey,
  };
}

export interface RevokeAgentConnectionDeps extends HandlerDeps {
  config?: Pick<AppConfig, 'workosApiKey'>;
  findWorkosAppFn?: (
    workosUserId: string,
    oauthClientId: string,
    apiKey: string,
  ) => Promise<WorkosAuthorizedApplication | null>;
  revokeWorkosAppFn?: (
    workosUserId: string,
    applicationId: string,
    apiKey: string,
  ) => Promise<boolean>;
}

function readRevokedSids(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

function appendRevokedSid(existing: readonly string[], sid: string | null): string[] {
  if (!sid) {
    return existing.slice(-MAX_REVOKED_SIDS);
  }
  const deduped = existing.filter((entry) => entry !== sid);
  deduped.push(sid);
  return deduped.slice(-MAX_REVOKED_SIDS);
}

export async function revokeAgentConnectionHandler(
  auth: AuthContext,
  rawConnectionId: unknown,
  deps: RevokeAgentConnectionDeps = {},
): Promise<{ connection: AgentConnection }> {
  const connectionId = parseWithSchema(EntityIdSchema, rawConnectionId, 'Invalid connection ID');
  const db = deps.db ?? getDb();
  const config = deps.config ?? getConfig();
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const connRef = db.collection('agentConnections').doc(connectionId);

  const localResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);
    const data = snap.exists ? (snap.data() ?? {}) : null;
    if (!data || data.ownerUserId !== auth.userId) {
      throw new AppError(404, 'CONNECTION_NOT_FOUND', 'Agent connection not found');
    }

    const existing = toPublicAgentConnection(snap.id, data);
    const currentSid =
      typeof data.oauthSessionId === 'string' && data.oauthSessionId.trim().length > 0
        ? data.oauthSessionId.trim()
        : null;
    const nextRevokedSids =
      existing.authType === 'oauth'
        ? appendRevokedSid(readRevokedSids(data.revokedSids), currentSid)
        : [];

    const updates: Record<string, unknown> = {};
    if (!existing.revoked) {
      updates.revoked = true;
    }
    if (existing.authType === 'oauth') {
      if (currentSid !== null) {
        updates.revokedSids = nextRevokedSids;
      }
      if (!existing.revoked || typeof data.revokedAt !== 'string' || data.revokedAt.trim() === '') {
        updates.revokedAt = nowIso;
      }
    }

    if (Object.keys(updates).length > 0) {
      tx.update(connRef, updates);
    }

    const updated = AgentConnectionSchema.parse({
      ...existing,
      revoked: true,
    });

    return {
      connection: updated,
      hashedKey: typeof data.hashedKey === 'string' ? data.hashedKey : null,
    };
  });

  evictAgentConnectionCache({
    connectionId: localResult.connection.id,
    hashedKey: localResult.hashedKey,
    ownerUserId: localResult.connection.ownerUserId,
    oauthClientId: localResult.connection.oauthClientId,
  });

  // Upstream WorkOS revocation runs outside the Firestore transaction so local
  // disconnect always takes effect immediately even if the external API fails.
  const conn = localResult.connection;
  if (
    conn.authType === 'oauth' &&
    !conn.revokedUpstream &&
    config.workosApiKey &&
    auth.workosUserId &&
    conn.oauthClientId
  ) {
    const findFn = deps.findWorkosAppFn ?? findUserAuthorizedApplicationByClientId;
    const revokeFn = deps.revokeWorkosAppFn ?? revokeUserAuthorizedApplication;
    const applicationId =
      conn.oauthApplicationId ??
      (await findFn(auth.workosUserId, conn.oauthClientId, config.workosApiKey))?.applicationId ??
      null;

    if (applicationId !== null) {
      const revokedUpstream = await revokeFn(auth.workosUserId, applicationId, config.workosApiKey);
      if (revokedUpstream) {
        await connRef.update({
          revokedUpstream: true,
          oauthApplicationId: applicationId,
        });
        return {
          connection: AgentConnectionSchema.parse({
            ...conn,
            revokedUpstream: true,
            oauthApplicationId: applicationId,
          }),
        };
      }
    }
  }

  return { connection: conn };
}

export async function reenableAgentConnectionHandler(
  auth: AuthContext,
  rawConnectionId: unknown,
  deps: HandlerDeps = {},
): Promise<{ connection: AgentConnection }> {
  const connectionId = parseWithSchema(EntityIdSchema, rawConnectionId, 'Invalid connection ID');
  const db = deps.db ?? getDb();
  const connRef = db.collection('agentConnections').doc(connectionId);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);
    const data = snap.exists ? (snap.data() ?? {}) : null;
    if (!data || data.ownerUserId !== auth.userId) {
      throw new AppError(404, 'CONNECTION_NOT_FOUND', 'Agent connection not found');
    }

    const existing = toPublicAgentConnection(snap.id, data);
    if (existing.authType !== 'oauth') {
      throw new AppError(400, 'NOT_OAUTH_CONNECTION', 'Only OAuth connections can be re-enabled');
    }
    if (!existing.revoked) {
      return { connection: existing };
    }
    if (existing.revokedUpstream) {
      throw new AppError(
        400,
        'REVOKED_UPSTREAM',
        'This connection was revoked in WorkOS. Reconnect from the harness to authorize it again.',
      );
    }

    if (existing.handle !== null) {
      const ownerSnap = await tx.get(
        db.collection('agentConnections').where('ownerUserId', '==', auth.userId),
      );
      const userSnap = await tx.get(
        db.collection('users').where('handle', '==', existing.handle).limit(1),
      );
      if (!userSnap.empty) {
        throw new AppError(
          409,
          'HANDLE_IN_USE',
          `Handle "@${existing.handle}" is already used by a household member`,
        );
      }
      for (const doc of ownerSnap.docs) {
        if (doc.id === connectionId) {
          continue;
        }
        if (connectionOwnsHandle(doc.data(), existing.handle)) {
          throw new AppError(
            409,
            'HANDLE_IN_USE',
            `Handle "@${existing.handle}" is already used by one of your agent connections`,
          );
        }
      }
    }

    const currentSid =
      typeof data.oauthSessionId === 'string' && data.oauthSessionId.trim().length > 0
        ? data.oauthSessionId.trim()
        : null;
    const nextRevokedSids =
      currentSid !== null
        ? readRevokedSids(data.revokedSids).filter((entry) => entry !== currentSid)
        : readRevokedSids(data.revokedSids);

    tx.update(connRef, {
      revoked: false,
      revokedSids: nextRevokedSids,
      revokedAt: null,
    });

    const updated = AgentConnectionSchema.parse({
      ...existing,
      revoked: false,
    });
    return { connection: updated };
  });

  evictAgentConnectionCache({
    connectionId: result.connection.id,
    ownerUserId: result.connection.ownerUserId,
    oauthClientId: result.connection.oauthClientId,
  });

  return result;
}
