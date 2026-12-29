import type { CardStatus } from '@agent-kanban/shared';
import type { CollectionReference, Query, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { AppError } from './errors.js';
import { selectQueryFields, visibleCollectionQuery } from './visibility.js';

/** Hard cap on collection documents read by one search, export, or list request. */
export const MAX_DOCS_SCANNED_PER_REQUEST = 200;

export interface UpdatedAtScan {
  docs: QueryDocumentSnapshot[];
  exhausted: boolean;
  resumeAfterId: string | null;
}

export type BoundedScanResult = UpdatedAtScan;

async function applyResumeCursor(
  collection: CollectionReference,
  query: Query,
  ownerUserId: string,
  resumeId: string | undefined,
): Promise<Query> {
  if (resumeId === undefined) {
    return query;
  }
  const cursorSnap = await collection.doc(resumeId).get();
  if (!cursorSnap.exists) {
    throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
  const visible = cursorSnap.data()?.visibleToUserIds;
  if (!Array.isArray(visible) || !visible.includes(ownerUserId)) {
    throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
  return query.startAfter(cursorSnap);
}

/**
 * Reads at most `maxDocs` visible documents, newest `updatedAt` first.
 * One extra document is read only to tell whether another page exists.
 * `archived: 'all'` needs the `visibleToUserIds` + `updatedAt` composite index.
 * An archived true/false filter uses the existing archived + `updatedAt` index.
 */
export async function scanByUpdatedAt(
  collection: CollectionReference,
  options: {
    ownerUserId: string;
    archived: 'true' | 'false' | 'all';
    maxDocs?: number;
    resumeId?: string;
    selectFields?: readonly string[];
  },
): Promise<UpdatedAtScan> {
  const maxDocs = options.maxDocs ?? MAX_DOCS_SCANNED_PER_REQUEST;
  if (!Number.isInteger(maxDocs) || maxDocs < 1) {
    throw new AppError(500, 'INTERNAL_ERROR', 'Invalid document scan cap');
  }

  let query: Query = visibleCollectionQuery(collection, options.ownerUserId);
  if (options.archived !== 'all') {
    query = query.where('archived', '==', options.archived === 'true');
  }
  query = query.orderBy('updatedAt', 'desc');
  query = await applyResumeCursor(collection, query, options.ownerUserId, options.resumeId);

  if (options.selectFields !== undefined) {
    query = selectQueryFields(query, options.selectFields);
  }

  const snap = await query.limit(maxDocs + 1).get();
  const exhausted = snap.docs.length <= maxDocs;
  const docs = exhausted ? snap.docs : snap.docs.slice(0, maxDocs);
  const last = docs[docs.length - 1];
  return {
    docs,
    exhausted,
    resumeAfterId: exhausted || last === undefined ? null : last.id,
  };
}

/**
 * Reads at most `maxDocs` visible cards ordered by the declared composite index
 * `(visibleToUserIds CONTAINS, archived ASC, status ASC, priorityScore DESC, due ASC, createdAt ASC)`.
 * One extra document is read only to tell whether another scan window exists.
 */
export async function scanByPriority(
  collection: CollectionReference,
  options: {
    ownerUserId: string;
    archived: boolean;
    statuses: readonly CardStatus[];
    maxDocs?: number;
    resumeId?: string;
    selectFields?: readonly string[];
  },
): Promise<BoundedScanResult> {
  const maxDocs = options.maxDocs ?? MAX_DOCS_SCANNED_PER_REQUEST;
  if (!Number.isInteger(maxDocs) || maxDocs < 1) {
    throw new AppError(500, 'INTERNAL_ERROR', 'Invalid document scan cap');
  }
  if (options.statuses.length === 0) {
    return { docs: [], exhausted: true, resumeAfterId: null };
  }

  let query: Query = visibleCollectionQuery(collection, options.ownerUserId).where(
    'archived',
    '==',
    options.archived,
  );
  if (options.statuses.length === 1) {
    query = query.where('status', '==', options.statuses[0]);
  } else {
    query = query.where('status', 'in', [...options.statuses]);
  }
  query = query.orderBy('priorityScore', 'desc').orderBy('due', 'asc').orderBy('createdAt', 'asc');
  query = await applyResumeCursor(collection, query, options.ownerUserId, options.resumeId);

  if (options.selectFields !== undefined) {
    query = selectQueryFields(query, options.selectFields);
  }

  const snap = await query.limit(maxDocs + 1).get();
  const exhausted = snap.docs.length <= maxDocs;
  const docs = exhausted ? snap.docs : snap.docs.slice(0, maxDocs);
  const last = docs[docs.length - 1];
  return {
    docs,
    exhausted,
    resumeAfterId: exhausted || last === undefined ? null : last.id,
  };
}
