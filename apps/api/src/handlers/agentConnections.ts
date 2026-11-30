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
  const { hashedKey: _ignored, ...rest } = rawData;
  const parsed = AgentConnectionSchema.safeParse({
    ...rest,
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

  return db.runTransaction(async (tx) => {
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

    const updates: Partial<Pick<AgentConnection, 'platform' | 'defaultAgentName' | 'handle'>> = {};
    if (input.platform !== undefined) {
      updates.platform = input.platform;
    }
    if (input.defaultAgentName !== undefined) {
      updates.defaultAgentName = input.defaultAgentName;
    }
    if (input.handle !== undefined) {
      updates.handle = input.handle;
    }

    const updated = AgentConnectionSchema.parse({
      ...existing,
      ...updates,
    });

    tx.update(connRef, updates);

    return { connection: updated };
  });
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

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);
    const data = snap.exists ? (snap.data() ?? {}) : null;
    if (!data || data.ownerUserId !== auth.userId) {
      throw new AppError(404, 'CONNECTION_NOT_FOUND', 'Agent connection not found');
    }

    const existing = toPublicAgentConnection(snap.id, data);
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
    };
  });
}

export async function revokeAgentConnectionHandler(
  auth: AuthContext,
  rawConnectionId: unknown,
  deps: HandlerDeps = {},
): Promise<{ connection: AgentConnection }> {
  const connectionId = parseWithSchema(EntityIdSchema, rawConnectionId, 'Invalid connection ID');
  const db = deps.db ?? getDb();
  const connRef = db.collection('agentConnections').doc(connectionId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(connRef);
    const data = snap.exists ? (snap.data() ?? {}) : null;
    if (!data || data.ownerUserId !== auth.userId) {
      throw new AppError(404, 'CONNECTION_NOT_FOUND', 'Agent connection not found');
    }

    const existing = toPublicAgentConnection(snap.id, data);
    const updated = AgentConnectionSchema.parse({
      ...existing,
      revoked: true,
    });

    if (!existing.revoked) {
      tx.update(connRef, { revoked: true });
    }

    return { connection: updated };
  });
}
