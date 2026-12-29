import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import {
  CommentSchema,
  CreateCommentInputSchema,
  EntityIdSchema,
  extractMentionHandles,
  type Card,
  type Comment,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../config.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import { loadVisibleCard, loadVisibleCardInTransaction } from '../lib/visibility.js';
import { buildActivityEntry, writeActivityInTransaction } from '../services/activity.js';
import { writeEventInTransaction } from '../services/events.js';
import {
  runIdempotentTransaction,
  type IdempotentTransactionResult,
} from '../services/idempotency.js';
import { visibleEntityIds } from '../services/noteLinks.js';
import type { AuthContext } from '../types/express.js';
import {
  nextMonotonicIso,
  toPublicCard,
  type HandlerDeps,
  type IdempotentHandlerDeps,
} from './cards.js';

const FIRESTORE_IN_CHUNK_SIZE = 30;

function parseStoredComment(id: string, rawData: Record<string, unknown>): Comment {
  const parsed = CommentSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(
      500,
      'INVALID_COMMENT_RECORD',
      `Stored comment "${id}" failed schema validation`,
    );
  }
  return parsed.data;
}

async function resolveMentionUserIds(
  db: Firestore,
  handles: readonly string[],
): Promise<{ mentions: string[]; remainingHandles: string[] }> {
  if (handles.length === 0) {
    return { mentions: [], remainingHandles: [] };
  }

  const handleToUserId = new Map<string, string>();
  for (let i = 0; i < handles.length; i += FIRESTORE_IN_CHUNK_SIZE) {
    const chunk = handles.slice(i, i + FIRESTORE_IN_CHUNK_SIZE);
    const snap = await db.collection('users').where('handle', 'in', chunk).get();
    for (const doc of snap.docs) {
      const data = doc.data();
      if (typeof data.handle === 'string') {
        handleToUserId.set(data.handle.toLowerCase(), doc.id);
      }
    }
  }

  const mentions: string[] = [];
  const remainingHandles: string[] = [];
  const seen = new Set<string>();
  for (const handle of handles) {
    const userId = handleToUserId.get(handle.toLowerCase());
    if (userId === undefined) {
      remainingHandles.push(handle);
      continue;
    }
    if (!seen.has(userId)) {
      seen.add(userId);
      mentions.push(userId);
    }
  }
  return { mentions, remainingHandles };
}

async function resolveMentionAgentConnectionIds(
  db: Firestore,
  ownerUserId: string,
  handles: readonly string[],
): Promise<string[]> {
  if (handles.length === 0) {
    return [];
  }

  const snap = await db
    .collection('agentConnections')
    .where('ownerUserId', '==', ownerUserId)
    .get();
  const handleToConnectionId = new Map<string, string>();
  for (const doc of snap.docs) {
    const data = doc.data();
    if (data.revoked === true || typeof data.handle !== 'string' || data.handle.length === 0) {
      continue;
    }
    handleToConnectionId.set(data.handle.toLowerCase(), doc.id);
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const handle of handles) {
    const connectionId = handleToConnectionId.get(handle.toLowerCase());
    if (connectionId !== undefined && !seen.has(connectionId)) {
      seen.add(connectionId);
      resolved.push(connectionId);
    }
  }
  return resolved;
}

export async function listCardCommentsHandler(
  auth: AuthContext,
  rawCardId: unknown,
  deps: HandlerDeps = {},
): Promise<{ comments: Comment[] }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const db = deps.db ?? getDb();

  const { cardRef, snap: cardSnap } = await loadVisibleCard(db, auth.ownerUserId, cardId);

  const snap = await cardRef.collection('comments').orderBy('createdAt', 'asc').get();
  const comments = snap.docs.map((doc) => parseStoredComment(doc.id, doc.data()));

  if (cardSnap.data()?.commentCount !== comments.length) {
    await cardRef.update({ commentCount: comments.length });
  }

  return { comments };
}

export async function createCardCommentHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ comment: Comment; card: PublicCard }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    CreateCommentInputSchema,
    rawInput,
    'Invalid comment creation payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const timeZone = deps.householdTimezone ?? getConfig().householdTimezone;
  const initialNow = getNow();

  const handles = extractMentionHandles(input.text);
  const { mentions, remainingHandles } = await resolveMentionUserIds(db, handles);
  const mentionedAgentConnectionIds = await resolveMentionAgentConnectionIds(
    db,
    auth.ownerUserId,
    remainingHandles,
  );

  return runIdempotentTransaction(db, {
    scope: 'cards.comments.create',
    resourceKey: cardId,
    ownerUserId: auth.ownerUserId,
    idempotencyKey: deps.idempotencyKey,
    now: initialNow,
    execute: async (tx) => {
      const {
        cardRef,
        card: existing,
        snap: cardSnap,
      } = await loadVisibleCardInTransaction(tx, db, auth.ownerUserId, cardId);
      const rawCard = cardSnap.data() ?? {};

      let nextCommentCount: number;
      if (typeof rawCard.commentCount === 'number') {
        nextCommentCount = rawCard.commentCount + 1;
      } else {
        const existingCommentsSnap = await tx.get(cardRef.collection('comments'));
        nextCommentCount = existingCommentsSnap.size + 1;
      }

      const visibleNoteIds = await visibleEntityIds(
        db,
        auth.ownerUserId,
        'notes',
        existing.linkedNoteIds,
      );

      const txNow = getNow();
      const nowIso = nextMonotonicIso(existing.lastTouchedAt, txNow);
      const comment = CommentSchema.parse({
        id: `cmt-${crypto.randomUUID()}`,
        cardId: existing.id,
        actorType: auth.actorType,
        actorId: auth.userId,
        agentName: auth.agentName ?? null,
        platform: auth.platform ?? null,
        text: input.text,
        mentions,
        mentionedAgentConnectionIds,
        createdAt: nowIso,
      });

      const updatedCard: Card = {
        ...existing,
        commentCount: nextCommentCount,
        lastTouchedAt: nowIso,
      };

      const activity = buildActivityEntry({
        cardId: existing.id,
        visibleToUserIds: existing.visibleToUserIds,
        auth,
        action: 'card.commented',
        diff: {
          comment: {
            from: null,
            to: {
              id: comment.id,
              text: comment.text,
              mentions: comment.mentions,
              mentionedAgentConnectionIds: comment.mentionedAgentConnectionIds,
            },
          },
        },
        note: input.note ?? null,
        createdAt: nowIso,
      });

      tx.set(cardRef.collection('comments').doc(comment.id), comment);
      tx.update(cardRef, { lastTouchedAt: nowIso, commentCount: nextCommentCount });
      writeActivityInTransaction(tx, db, activity);
      writeEventInTransaction(tx, db, {
        type: 'card.commented',
        card: updatedCard,
        auth,
        payload: {
          commentId: comment.id,
          text: comment.text,
          mentions: comment.mentions,
          mentionedAgentConnectionIds: comment.mentionedAgentConnectionIds,
        },
        note: input.note ?? null,
        timezone: timeZone,
        createdAt: nowIso,
      });

      return {
        status: 201,
        body: {
          comment,
          card: toPublicCard(updatedCard, visibleNoteIds, { now: txNow, timeZone }),
        },
      };
    },
  });
}
