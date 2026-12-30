import { applicationDefault } from 'firebase-admin/app';
import type { DocumentReference, Firestore, Query } from 'firebase-admin/firestore';
import { CardSchema, type Card } from '@agent-kanban/shared';
import { getConfig } from '../config.js';
import { mapWithConcurrency, SCHEDULED_JOB_CONCURRENCY } from '../lib/concurrency.js';
import { AppError } from '../lib/errors.js';
import { getDb, getFirebaseApp } from '../lib/firebase.js';
import { selectQueryFields } from '../lib/visibility.js';
import { buildActivityEntry, writeActivityInTransaction } from '../services/activity.js';

const MS_PER_DAY = 86_400_000;
const RETENTION_DAYS = 30;
const DELETE_BATCH_LIMIT = 400;

export const DAILY_ARCHIVE_QUERY_LIMIT = 500;
export const DAILY_PRUNE_QUERY_LIMIT = 2000;
export const DONE_ARCHIVE_SELECT_FIELDS = ['recurrence'] as const;
export const WEBHOOK_DELIVERY_PRUNE_SELECT_FIELDS = ['status'] as const;

function applyQueryLimit(query: Query, maxDocs: number): Query {
  if (typeof (query as Partial<Query>).limit === 'function') {
    return query.limit(maxDocs);
  }
  return query;
}

const SYSTEM_AUTH = {
  actorType: 'system' as const,
  userId: 'system',
};

export interface DailyMaintenanceDeps {
  db?: Firestore;
  autoArchiveDays?: number;
  backupBucket?: string | null;
  exportBackupFn?: (outputUriPrefix: string) => Promise<void>;
}

export interface DailyMaintenanceResult {
  archivedCount: number;
  prunedEventsCount: number;
  prunedDeliveriesCount: number;
  prunedIdempotencyKeysCount: number;
  backupOutputUri: string | null;
}

function parseStoredCard(id: string, rawData: Record<string, unknown>): Card {
  const parsed = CardSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(
      500,
      'INVALID_CARD_RECORD',
      `Stored card "${id}" failed schema validation during daily maintenance`,
    );
  }
  return parsed.data;
}

function normalizeBucketUri(rawBucket: string): string {
  const trimmed = rawBucket.trim().replace(/\/+$/, '');
  return trimmed.startsWith('gs://') ? trimmed : `gs://${trimmed}`;
}

async function batchDeleteRefs(db: Firestore, refs: readonly DocumentReference[]): Promise<number> {
  if (refs.length === 0) {
    return 0;
  }
  const chunks: Array<readonly DocumentReference[]> = [];
  for (let i = 0; i < refs.length; i += DELETE_BATCH_LIMIT) {
    chunks.push(refs.slice(i, i + DELETE_BATCH_LIMIT));
  }
  await mapWithConcurrency(chunks, SCHEDULED_JOB_CONCURRENCY, async (chunk) => {
    const batch = db.batch();
    for (const ref of chunk) {
      batch.delete(ref);
    }
    await batch.commit();
  });
  return refs.length;
}

async function defaultExportFirestoreBackup(outputUriPrefix: string): Promise<void> {
  const app = getFirebaseApp();
  const projectId =
    (typeof app.options.projectId === 'string' && app.options.projectId) ||
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT;

  if (!projectId) {
    throw new Error('Cannot determine GCP projectId for Firestore managed backup export');
  }

  const credential = applicationDefault();
  const token = await credential.getAccessToken();
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default):exportDocuments`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ outputUriPrefix }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`Firestore exportDocuments failed (HTTP ${response.status}): ${bodyText}`);
  }
}

/**
 * Performs daily housekeeping:
 * 1. Auto-archives non-recurring `done` cards older than `AUTO_ARCHIVE_DAYS` (default 30).
 * 2. Prunes `events` and completed `webhookDeliveries` older than 30 days, plus expired `idempotencyKeys`.
 * 3. Triggers Firestore managed export to `gs://<BACKUP_BUCKET>/firestore/<YYYY-MM-DD>` if configured.
 */
export async function runDailyMaintenance(
  now: Date = new Date(),
  deps: DailyMaintenanceDeps = {},
): Promise<DailyMaintenanceResult> {
  const db = deps.db ?? getDb();
  const config = getConfig();
  const autoArchiveDays = deps.autoArchiveDays ?? config.autoArchiveDays;
  const backupBucket = deps.backupBucket !== undefined ? deps.backupBucket : config.backupBucket;

  const nowIso = now.toISOString();
  const archiveCutoffIso = new Date(now.getTime() - autoArchiveDays * MS_PER_DAY).toISOString();
  const retentionCutoffIso = new Date(now.getTime() - RETENTION_DAYS * MS_PER_DAY).toISOString();

  // 1. Auto-archive stale non-recurring done cards
  const doneSnap = await applyQueryLimit(
    selectQueryFields(
      db
        .collection('cards')
        .where('status', '==', 'done')
        .where('archived', '==', false)
        .where('enteredStatusAt', '<', archiveCutoffIso),
      DONE_ARCHIVE_SELECT_FIELDS,
    ),
    DAILY_ARCHIVE_QUERY_LIMIT,
  ).get();

  const eligibleDoneDocs = doneSnap.docs.filter((doc) => (doc.data().recurrence ?? null) === null);
  const archiveResults = await mapWithConcurrency(
    eligibleDoneDocs,
    SCHEDULED_JOB_CONCURRENCY,
    async (doc) => {
      const cardRef = db.collection('cards').doc(doc.id);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(cardRef);
        if (!snap.exists) {
          return false;
        }
        const latest = parseStoredCard(snap.id, snap.data() ?? {});
        if (
          latest.archived ||
          latest.status !== 'done' ||
          latest.recurrence !== null ||
          latest.enteredStatusAt >= archiveCutoffIso
        ) {
          return false;
        }

        const activity = buildActivityEntry({
          cardId: latest.id,
          visibleToUserIds: latest.visibleToUserIds,
          auth: SYSTEM_AUTH,
          action: 'card.auto_archived',
          diff: {
            archived: { from: false, to: true },
          },
          note: `Auto-archived after ${autoArchiveDays} days in Done`,
          createdAt: nowIso,
        });

        tx.update(cardRef, {
          archived: true,
          updatedAt: nowIso,
        });
        writeActivityInTransaction(tx, db, activity);
        return true;
      });
    },
  );
  const archivedCount = archiveResults.filter(Boolean).length;

  // 2. Prune events > 30 days old, completed webhookDeliveries > 30 days old, and expired idempotencyKeys
  const eventsQuery = applyQueryLimit(
    selectQueryFields(db.collection('events').where('createdAt', '<', retentionCutoffIso), []),
    DAILY_PRUNE_QUERY_LIMIT,
  );
  const deliveriesQuery = applyQueryLimit(
    selectQueryFields(
      db.collection('webhookDeliveries').where('updatedAt', '<', retentionCutoffIso),
      WEBHOOK_DELIVERY_PRUNE_SELECT_FIELDS,
    ),
    DAILY_PRUNE_QUERY_LIMIT,
  );
  const idempotencyQuery = applyQueryLimit(
    selectQueryFields(db.collection('idempotencyKeys').where('expiresAt', '<', nowIso), []),
    DAILY_PRUNE_QUERY_LIMIT,
  );

  const [oldEventsSnap, oldDeliveriesSnap, expiredIdempotencySnap] = await Promise.all([
    eventsQuery.get(),
    deliveriesQuery.get(),
    idempotencyQuery.get(),
  ]);

  const eventRefs = oldEventsSnap.docs.map((doc) => doc.ref);
  const completedDeliveryRefs = oldDeliveriesSnap.docs
    .filter((doc) => {
      const status = doc.data().status;
      return status === 'succeeded' || status === 'failed';
    })
    .map((doc) => doc.ref);
  const idempotencyRefs = expiredIdempotencySnap.docs.map((doc) => doc.ref);

  await batchDeleteRefs(db, [...eventRefs, ...completedDeliveryRefs, ...idempotencyRefs]);
  const prunedEventsCount = eventRefs.length;
  const prunedDeliveriesCount = completedDeliveryRefs.length;
  const prunedIdempotencyKeysCount = idempotencyRefs.length;

  // 3. Managed Firestore export when BACKUP_BUCKET is configured
  let backupOutputUri: string | null = null;
  if (backupBucket !== null && backupBucket.trim().length > 0) {
    const dateStamp = nowIso.slice(0, 10);
    backupOutputUri = `${normalizeBucketUri(backupBucket)}/firestore/${dateStamp}`;
    const exportFn = deps.exportBackupFn ?? defaultExportFirestoreBackup;
    await exportFn(backupOutputUri);
  }

  return {
    archivedCount,
    prunedEventsCount,
    prunedDeliveriesCount,
    prunedIdempotencyKeysCount,
    backupOutputUri,
  };
}
