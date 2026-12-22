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

  if (options.resumeId !== undefined) {
    const cursorSnap = await collection.doc(options.resumeId).get();
    if (!cursorSnap.exists) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    const visible = cursorSnap.data()?.visibleToUserIds;
    if (!Array.isArray(visible) || !visible.includes(options.ownerUserId)) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    query = query.startAfter(cursorSnap);
  }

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
