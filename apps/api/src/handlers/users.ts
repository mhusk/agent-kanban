import type { Firestore } from 'firebase-admin/firestore';
import { UserSchema, type User } from '@agent-kanban/shared';
import { AppError } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';

export function parseStoredUser(id: string, rawData: Record<string, unknown>): User {
  const parsed = UserSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(500, 'INVALID_USER_RECORD', `Invalid user document "${id}"`);
  }
  return parsed.data;
}

export async function listUsersHandler(deps: { db?: Firestore } = {}): Promise<{ users: User[] }> {
  const db = deps.db ?? getDb();
  const snap = await db.collection('users').get();
  const users = snap.docs
    .map((doc) => parseStoredUser(doc.id, doc.data()))
    .sort((a, b) => {
      const byCreated = a.createdAt.localeCompare(b.createdAt);
      return byCreated !== 0 ? byCreated : a.displayName.localeCompare(b.displayName);
    });

  return { users };
}

/**
 * Resolves raw user IDs or handles (with optional leading `@`, case-insensitive) into a
 * map of `rawIdentifier -> canonicalUserId` with a single `users` read.
 */
export async function resolveUserIdentifierMap(
  rawIdentifiers: readonly string[],
  db: Firestore,
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (rawIdentifiers.length === 0) {
    return resolved;
  }

  const { users } = await listUsersHandler({ db });
  const byId = new Map<string, string>();
  const byHandle = new Map<string, string>();
  for (const user of users) {
    byId.set(user.id, user.id);
    byHandle.set(user.handle.toLowerCase(), user.id);
  }

  for (const raw of rawIdentifiers) {
    const trimmed = raw.trim();
    const idMatch = byId.get(trimmed);
    const handleMatch = byHandle.get(trimmed.replace(/^@/, '').toLowerCase());
    const userId = idMatch ?? handleMatch;
    if (!userId) {
      throw new AppError(400, 'UNKNOWN_USER', `Unknown user id or handle "${raw}"`, {
        identifier: raw,
      });
    }
    resolved.set(raw, userId);
  }

  return resolved;
}

/**
 * Resolves user IDs or handles (with optional leading `@`, case-insensitive) into
 * canonical household user IDs, rejecting unrecognized identifiers with 400 `UNKNOWN_USER`.
 */
export async function resolveUserIdentifiers(
  rawIdentifiers: readonly string[],
  db: Firestore,
): Promise<string[]> {
  if (rawIdentifiers.length === 0) {
    return [];
  }

  const byRaw = await resolveUserIdentifierMap(rawIdentifiers, db);
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of rawIdentifiers) {
    const userId = byRaw.get(raw);
    if (userId && !seen.has(userId)) {
      seen.add(userId);
      resolved.push(userId);
    }
  }

  return resolved;
}
