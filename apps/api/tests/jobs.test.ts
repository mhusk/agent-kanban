import http from 'node:http';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Card, Event } from '@agent-kanban/shared';
import { backfillNotificationFlags } from '../../../scripts/backfill-notification-flags.js';
import { seedEmulator } from '../../../scripts/seed-emulator.js';
import { runDailyMaintenance } from '../src/jobs/dailyMaintenance.js';
import { runDueScanner } from '../src/jobs/dueScanner.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}/api`;

function getTestFirestore(): Firestore {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  return getFirestore(app);
}

async function clearFirestoreEmulator(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }
}

async function getAuthToken(handle: 'alex' | 'sam'): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/dev/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  if (!res.ok) {
    throw new Error(`Failed to get dev token for ${handle}: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { token: string };
  return data.token;
}

async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    token: string;
    body?: unknown;
  },
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${options.token}`,
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

describe('Scheduled jobs: due_soon/overdue scanner & daily maintenance (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;

  beforeAll(async () => {
    db = getTestFirestore();
    await clearFirestoreEmulator();
    await seedEmulator(db);
    // Keep seeded users while clearing sample cards so scanner counts are deterministic.
    const existingCards = await db.collection('cards').get();
    await Promise.all(existingCards.docs.map((doc) => doc.ref.delete()));
    alexToken = await getAuthToken('alex');
  });

  it('emits card.due_soon and card.overdue once without duplicates, resets flags on due edit and recurring complete, and respects timezone', async () => {
    // Freeze reference time at 2026-07-10T18:00:00.000Z (14:00 EDT in America/New_York)
    const scanNow = new Date('2026-07-10T18:00:00.000Z');

    // Card 1: date-only due 2026-07-12 (within 2 calendar days -> due_soon)
    const dueSoonRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Due soon test card',
        due: '2026-07-12T00:00:00.000Z',
        dueHasTime: false,
      },
    });
    expect(dueSoonRes.status).toBe(201);
    const dueSoonCardId = dueSoonRes.data.card.id;

    // Card 2: timed due already past -> overdue
    const overdueRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Overdue test card',
        due: '2026-07-10T17:00:00.000Z',
        dueHasTime: true,
      },
    });
    expect(overdueRes.status).toBe(201);
    const overdueCardId = overdueRes.data.card.id;

    // Card 3: recurring card (every 2 days)
    const recurringRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Recurring scanner card',
        due: '2026-07-11T00:00:00.000Z',
        dueHasTime: false,
        recurrence: {
          type: 'interval_after_completion',
          every: 2,
          unit: 'days',
          timezone: 'America/New_York',
          autoDefer: false,
        },
      },
    });
    expect(recurringRes.status).toBe(201);
    const recurringCardId = recurringRes.data.card.id;

    // Card 4: already done -> never notifies
    const doneRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Completed due card',
        status: 'done',
        due: '2026-07-09T00:00:00.000Z',
        dueHasTime: false,
      },
    });
    expect(doneRes.status).toBe(201);
    const doneCardId = doneRes.data.card.id;

    // Card 5: far-future dated card -> skipped by the lookahead query bound
    const farFutureRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Far future dated card',
        due: '2026-07-30',
        dueHasTime: false,
      },
    });
    expect(farFutureRes.status).toBe(201);

    // Run 1 -> emits due_soon for Card 1 & 3, overdue for Card 2, zero for Card 4, skips Card 5
    const pass1 = await runDueScanner(scanNow, 'America/New_York', { db });
    expect(pass1.scanned).toBe(3);
    expect(pass1.dueSoonEmitted).toBe(2);
    expect(pass1.overdueEmitted).toBe(1);

    // Run 2 -> zero duplicates
    const pass2 = await runDueScanner(scanNow, 'America/New_York', { db });
    expect(pass2.dueSoonEmitted).toBe(0);
    expect(pass2.overdueEmitted).toBe(0);

    // Editing `due` on Card 1 clears dedup flags so scanner notifies again when due
    const patchDue = await apiRequest<{ card: Card }>(`/api/cards/${dueSoonCardId}`, {
      method: 'PATCH',
      token: alexToken,
      body: { due: '2026-07-11T00:00:00.000Z' },
    });
    expect(patchDue.status).toBe(200);
    expect(patchDue.data.card.dueSoonNotifiedAt).toBeNull();
    expect(patchDue.data.card.overdueNotifiedAt).toBeNull();

    const pass3 = await runDueScanner(scanNow, 'America/New_York', { db });
    expect(pass3.dueSoonEmitted).toBe(1);
    expect(pass3.overdueEmitted).toBe(0);

    // Completing recurring Card 3 resets dedup flags and advances due -> notifies on next cycle
    const completedRecurring = await apiRequest<{ card: Card; recurringReset: boolean }>(
      `/api/cards/${recurringCardId}/complete`,
      {
        method: 'POST',
        token: alexToken,
        body: {},
      },
    );
    expect(completedRecurring.status).toBe(200);
    expect(completedRecurring.data.recurringReset).toBe(true);
    expect(completedRecurring.data.card.dueSoonNotifiedAt).toBeNull();
    expect(completedRecurring.data.card.due).not.toBeNull();

    const nextCycleScanNow = new Date(
      Date.parse(completedRecurring.data.card.due!) - 12 * 3600_000,
    );
    await runDueScanner(nextCycleScanNow, 'America/New_York', { db });
    const pass4Repeat = await runDueScanner(nextCycleScanNow, 'America/New_York', { db });
    expect(pass4Repeat.dueSoonEmitted).toBe(0);

    // Verify stored events match expectations
    const eventsSnap = await db.collection('events').get();
    const events = eventsSnap.docs.map((d) => d.data() as Event);

    const recurringDueSoon = events.filter(
      (e) => e.cardId === recurringCardId && e.type === 'card.due_soon',
    );
    expect(recurringDueSoon).toHaveLength(2);

    const card1DueSoon = events.filter(
      (e) => e.cardId === dueSoonCardId && e.type === 'card.due_soon',
    );
    expect(card1DueSoon).toHaveLength(2);
    expect(card1DueSoon[0]!.actor.actorType).toBe('system');

    const card2Overdue = events.filter(
      (e) => e.cardId === overdueCardId && e.type === 'card.overdue',
    );
    expect(card2Overdue).toHaveLength(1);

    const doneDueEvents = events.filter(
      (e) => e.cardId === doneCardId && (e.type === 'card.due_soon' || e.type === 'card.overdue'),
    );
    expect(doneDueEvents).toHaveLength(0);
  });

  it('wakes elapsed snoozes once, skips due_soon while deferred, and still emits overdue', async () => {
    const scanNow = new Date('2026-11-20T15:00:00.000Z');

    const elapsed = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Snooze elapsed fern watering',
        due: '2027-01-15T00:00:00.000Z',
        dueHasTime: false,
        deferUntil: '2026-11-01T00:00:00.000Z',
      },
    });
    expect(elapsed.status).toBe(201);

    const stillSnoozed = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Snoozed until next month',
        due: '2026-11-21T00:00:00.000Z',
        dueHasTime: false,
        deferUntil: '2026-12-15T12:00:00.000Z',
      },
    });
    expect(stillSnoozed.status).toBe(201);

    const deferredOverdue = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Deferred but already overdue',
        due: '2026-11-01T12:00:00.000Z',
        dueHasTime: true,
        deferUntil: '2026-12-15T12:00:00.000Z',
      },
    });
    expect(deferredOverdue.status).toBe(201);

    const first = await runDueScanner(scanNow, 'America/New_York', { db });
    expect(first.unsnoozedEmitted).toBe(1);

    const woken = await db.collection('cards').doc(elapsed.data.card.id).get();
    expect(woken.data()?.deferUntil).toBeNull();
    expect(woken.data()?.nextActionAt).toBeNull();
    expect(woken.data()?.nextActionReason).toBeNull();
    expect(woken.data()?.enteredStatusAt).toBe(scanNow.toISOString());
    expect(woken.data()?.updatedAt).toBe(scanNow.toISOString());

    const still = await db.collection('cards').doc(stillSnoozed.data.card.id).get();
    expect(still.data()?.deferUntil).toBe('2026-12-15T12:00:00.000Z');

    const second = await runDueScanner(scanNow, 'America/New_York', { db });
    expect(second.unsnoozedEmitted).toBe(0);

    const eventsSnap = await db.collection('events').where('type', '==', 'card.unsnoozed').get();
    const unsnoozed = eventsSnap.docs.map((doc) => doc.data() as Event);
    const elapsedWakes = unsnoozed.filter((event) => event.cardId === elapsed.data.card.id);
    expect(elapsedWakes).toHaveLength(1);
    expect(elapsedWakes[0]!.actor.actorType).toBe('system');
    expect(elapsedWakes[0]!.payload.previousDeferUntil).toBe('2026-11-01T00:00:00.000Z');

    const snoozedDueSoon = (
      await db.collection('events').where('cardId', '==', stillSnoozed.data.card.id).get()
    ).docs
      .map((doc) => doc.data() as Event)
      .filter((event) => event.type === 'card.due_soon');
    expect(snoozedDueSoon).toHaveLength(0);

    const overdueEvents = (
      await db.collection('events').where('cardId', '==', deferredOverdue.data.card.id).get()
    ).docs
      .map((doc) => doc.data() as Event)
      .filter((event) => event.type === 'card.overdue');
    expect(overdueEvents).toHaveLength(1);
  });

  it('auto-archives 31-day-old non-recurring done cards, prunes 31-day-old events & completed deliveries, and triggers backup when configured', async () => {
    const maintenanceNow = new Date('2026-08-20T08:00:00.000Z');
    const thirtyOneDaysAgo = new Date(maintenanceNow.getTime() - 31 * 86_400_000).toISOString();
    const twentyNineDaysAgo = new Date(maintenanceNow.getTime() - 29 * 86_400_000).toISOString();
    const oneDayAgo = new Date(maintenanceNow.getTime() - 86_400_000).toISOString();

    const createCard = async (body: Record<string, unknown>) => {
      const res = await apiRequest<{ card: Card }>('/api/cards', {
        method: 'POST',
        token: alexToken,
        body,
      });
      expect(res.status).toBe(201);
      return res.data.card;
    };

    const staleDoneCard = await createCard({
      title: 'Old completed chore',
      status: 'done',
    });
    const recentDoneCard = await createCard({
      title: 'Fresh completed chore',
      status: 'done',
    });
    const staleRecurringDoneCard = await createCard({
      title: 'Old recurring card marked done',
      status: 'done',
      recurrence: {
        type: 'interval_after_completion',
        every: 7,
        unit: 'days',
        timezone: 'UTC',
      },
    });

    // Backdate enteredStatusAt directly in Firestore for test setup
    await db
      .collection('cards')
      .doc(staleDoneCard.id)
      .update({ enteredStatusAt: thirtyOneDaysAgo });
    await db
      .collection('cards')
      .doc(recentDoneCard.id)
      .update({ enteredStatusAt: twentyNineDaysAgo });
    await db
      .collection('cards')
      .doc(staleRecurringDoneCard.id)
      .update({ enteredStatusAt: thirtyOneDaysAgo });

    // Seed old/recent events and completed/pending webhookDeliveries
    const oldEventId = 'evt-old-prune-1';
    const recentEventId = 'evt-recent-keep-1';
    await db
      .collection('events')
      .doc(oldEventId)
      .set({
        id: oldEventId,
        type: 'card.created',
        cardId: staleDoneCard.id,
        visibleToUserIds: ['user-alex'],
        actor: { actorType: 'human', actorId: 'user-alex', agentName: null, platform: null },
        note: null,
        payload: {},
        createdAt: thirtyOneDaysAgo,
        deliveries: {},
      });
    await db
      .collection('events')
      .doc(recentEventId)
      .set({
        id: recentEventId,
        type: 'card.created',
        cardId: recentDoneCard.id,
        visibleToUserIds: ['user-alex'],
        actor: { actorType: 'human', actorId: 'user-alex', agentName: null, platform: null },
        note: null,
        payload: {},
        createdAt: oneDayAgo,
        deliveries: {},
      });

    await db.collection('webhookDeliveries').doc('del-old-succeeded').set({
      id: 'del-old-succeeded',
      eventId: oldEventId,
      subscriptionId: 'sub-1',
      ownerUserId: 'user-alex',
      status: 'succeeded',
      attemptCount: 1,
      lastAttemptAt: thirtyOneDaysAgo,
      nextAttemptAt: null,
      lastError: null,
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
    });
    await db.collection('webhookDeliveries').doc('del-old-pending').set({
      id: 'del-old-pending',
      eventId: oldEventId,
      subscriptionId: 'sub-2',
      ownerUserId: 'user-alex',
      status: 'pending',
      attemptCount: 2,
      lastAttemptAt: thirtyOneDaysAgo,
      nextAttemptAt: oneDayAgo,
      lastError: 'HTTP 500',
      createdAt: thirtyOneDaysAgo,
      updatedAt: thirtyOneDaysAgo,
    });

    const oneDayAhead = new Date(maintenanceNow.getTime() + 86_400_000).toISOString();
    await db.collection('idempotencyKeys').doc('idem-expired-1').set({
      scope: 'POST /api/cards',
      ownerUserId: 'user-alex',
      key: 'expired-key',
      status: 201,
      body: {},
      createdAt: thirtyOneDaysAgo,
      expiresAt: oneDayAgo,
    });
    await db.collection('idempotencyKeys').doc('idem-fresh-1').set({
      scope: 'POST /api/cards',
      ownerUserId: 'user-alex',
      key: 'fresh-key',
      status: 201,
      body: {},
      createdAt: maintenanceNow.toISOString(),
      expiresAt: oneDayAhead,
    });

    const exportedPrefixes: string[] = [];
    const summary = await runDailyMaintenance(maintenanceNow, {
      db,
      autoArchiveDays: 30,
      backupBucket: 'gs://example-agent-kanban-backups',
      exportBackupFn: async (prefix) => {
        exportedPrefixes.push(prefix);
      },
    });

    expect(summary.archivedCount).toBe(1);
    expect(summary.prunedEventsCount).toBeGreaterThanOrEqual(1);
    expect(summary.prunedDeliveriesCount).toBe(1);
    expect(summary.prunedIdempotencyKeysCount).toBe(1);
    expect(summary.backupOutputUri).toBe('gs://example-agent-kanban-backups/firestore/2026-08-20');
    expect(exportedPrefixes).toEqual(['gs://example-agent-kanban-backups/firestore/2026-08-20']);

    // Verify card archive outcomes
    const [staleAfter, recentAfter, recurringAfter] = await Promise.all([
      db.collection('cards').doc(staleDoneCard.id).get(),
      db.collection('cards').doc(recentDoneCard.id).get(),
      db.collection('cards').doc(staleRecurringDoneCard.id).get(),
    ]);
    expect(staleAfter.data()?.archived).toBe(true);
    expect(recentAfter.data()?.archived).toBe(false);
    expect(recurringAfter.data()?.archived).toBe(false);

    // Verify card.auto_archived activity logged
    const archiveAct = await db
      .collection('activity')
      .where('cardId', '==', staleDoneCard.id)
      .where('action', '==', 'card.auto_archived')
      .get();
    expect(archiveAct.size).toBe(1);
    expect(archiveAct.docs[0]!.data().actorType).toBe('system');

    // Verify pruning outcomes
    expect((await db.collection('events').doc(oldEventId).get()).exists).toBe(false);
    expect((await db.collection('events').doc(recentEventId).get()).exists).toBe(true);
    expect((await db.collection('webhookDeliveries').doc('del-old-succeeded').get()).exists).toBe(
      false,
    );
    expect((await db.collection('webhookDeliveries').doc('del-old-pending').get()).exists).toBe(
      true,
    );
    expect((await db.collection('idempotencyKeys').doc('idem-expired-1').get()).exists).toBe(false);
    expect((await db.collection('idempotencyKeys').doc('idem-fresh-1').get()).exists).toBe(true);

    // Running without backupBucket skips backup cleanly
    const noBackupSummary = await runDailyMaintenance(maintenanceNow, {
      db,
      autoArchiveDays: 30,
      backupBucket: null,
    });
    expect(noBackupSummary.archivedCount).toBe(0);
    expect(noBackupSummary.backupOutputUri).toBeNull();
  });

  it('emits one card.check_back_due webhook when checkBackAt arrives without changing card status', async () => {
    const received: Array<{ type: string; cardId: string; payload: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          type: string;
          cardId: string;
          payload: Record<string, unknown>;
        };
        received.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local check-back webhook server');
    }

    try {
      const subRes = await apiRequest('/api/subscriptions', {
        method: 'POST',
        token: alexToken,
        body: {
          webhookUrl: `http://127.0.0.1:${addr.port}/check-back`,
          authType: 'bearer',
          secret: 'check-back-secret-test-value-1234',
          filters: { eventTypes: ['card.check_back_due'] },
        },
      });
      expect(subRes.status).toBe(201);

      const blockedRes = await apiRequest<{ card: Card }>('/api/cards', {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Order replacement fridge seal',
          status: 'blocked',
          waitingOn: 'Appliance parts vendor',
          checkBackAt: '2026-11-19T14:00:00.000Z',
        },
      });
      expect(blockedRes.status).toBe(201);
      const blockedId = blockedRes.data.card.id;

      const scanNow = new Date('2026-11-20T15:00:00.000Z');
      const firstRun = await runDueScanner(scanNow, 'America/Detroit', { db });
      expect(firstRun.checkBackDueEmitted).toBe(1);

      const secondRun = await runDueScanner(scanNow, 'America/Detroit', { db });
      expect(secondRun.checkBackDueEmitted).toBe(0);

      const deadline = Date.now() + 5000;
      while (received.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await new Promise((r) => setTimeout(r, 250));
      expect(received).toHaveLength(1);
      expect(received[0]!.type).toBe('card.check_back_due');
      expect(received[0]!.cardId).toBe(blockedId);
      expect(received[0]!.payload.waitingOn).toMatchObject({
        person: 'Appliance parts vendor',
        reason: null,
      });
      expect(received[0]!.payload.checkBackAt).toBe('2026-11-19T14:00:00.000Z');
      expect(received[0]!.payload.nextActionAt).toBe('2026-11-19T14:00:00.000Z');
      expect(received[0]!.payload.nextActionReason).toBe('waiting_on_person');
      expect(received[0]!.payload.timezone).toBe('America/Detroit');

      const afterCard = await apiRequest<{ card: Card }>(`/api/cards/${blockedId}`, {
        token: alexToken,
      });
      expect(afterCard.data.card.status).toBe('blocked');
      expect(afterCard.data.card.waitingOn).toMatchObject({
        person: 'Appliance parts vendor',
        reason: null,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('releases an elapsed blocked follow-up to todo once and leaves a card moved to doing alone', async () => {
    const scanNow = new Date('2026-11-20T15:00:00.000Z');
    const passed = '2026-11-20T14:00:00.000Z';

    const elapsed = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Library print follow-up elapsed',
        status: 'blocked',
        followUpAt: passed,
        priorityScore: 42,
        priorityReason: 'Still waiting on the print desk',
        pinned: true,
        due: '2026-12-01T00:00:00.000Z',
        dueHasTime: false,
      },
    });
    expect(elapsed.status).toBe(201);

    const future = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Follow-up still ahead',
        status: 'blocked',
        followUpAt: '2026-11-21T15:00:00.000Z',
        priorityScore: 11,
      },
    });
    expect(future.status).toBe(201);

    const moved = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Follow-up moved to doing',
        status: 'blocked',
        followUpAt: passed,
        priorityScore: 17,
        priorityReason: 'Moved before the scan',
      },
    });
    expect(moved.status).toBe(201);
    const doing = await apiRequest<{ card: Card }>(`/api/cards/${moved.data.card.id}/status`, {
      method: 'POST',
      token: alexToken,
      body: { status: 'doing' },
    });
    expect(doing.status).toBe(200);
    expect(doing.data.card.followUpAt).toBeNull();
    expect(doing.data.card.nextActionAt).toBeNull();

    const first = await runDueScanner(scanNow, 'America/New_York', { db });
    expect(first.followUpsReleased).toBe(1);

    const released = await db.collection('cards').doc(elapsed.data.card.id).get();
    expect(released.data()?.status).toBe('todo');
    expect(released.data()?.followUpAt).toBeNull();
    expect(released.data()?.nextActionAt).toBeNull();
    expect(released.data()?.nextActionReason).toBeNull();
    expect(released.data()?.priorityScore).toBe(42);
    expect(released.data()?.priorityReason).toBe('Still waiting on the print desk');
    expect(released.data()?.pinned).toBe(true);
    expect(released.data()?.due).toBe('2026-12-01T00:00:00.000Z');
    expect(released.data()?.enteredStatusAt).toBe(scanNow.toISOString());
    expect(released.data()?.lastTouchedAt).toBe(scanNow.toISOString());
    expect(released.data()?.updatedAt).toBe(scanNow.toISOString());

    const releasedEvents = (
      await db.collection('events').where('cardId', '==', elapsed.data.card.id).get()
    ).docs
      .map((doc) => doc.data() as Event)
      .filter(
        (event) => event.type === 'card.follow_up_due' || event.type === 'card.status_changed',
      );
    expect(releasedEvents).toHaveLength(1);
    expect(releasedEvents[0]!.type).toBe('card.follow_up_due');
    expect(releasedEvents[0]!.actor.actorType).toBe('system');
    expect(releasedEvents[0]!.payload.previousFollowUpAt).toBe(passed);
    expect(releasedEvents[0]!.payload.previousNextActionAt).toBe(passed);
    expect(releasedEvents[0]!.payload.fromStatus).toBe('blocked');
    expect(releasedEvents[0]!.payload.toStatus).toBe('todo');

    const activity = await db
      .collection('activity')
      .where('cardId', '==', elapsed.data.card.id)
      .where('action', '==', 'card.status_changed')
      .get();
    const systemRows = activity.docs
      .map((doc) => doc.data())
      .filter((row) => row.actorType === 'system');
    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]!.diff.status).toEqual({ from: 'blocked', to: 'todo' });
    expect(systemRows[0]!.diff.followUpAt).toEqual({ from: passed, to: null });

    const stillAhead = await db.collection('cards').doc(future.data.card.id).get();
    expect(stillAhead.data()?.status).toBe('blocked');
    expect(stillAhead.data()?.followUpAt).toBe('2026-11-21T15:00:00.000Z');
    expect(stillAhead.data()?.priorityScore).toBe(11);

    const second = await runDueScanner(scanNow, 'America/New_York', { db });
    expect(second.followUpsReleased).toBe(0);
    const followUpEvents = (
      await db
        .collection('events')
        .where('cardId', '==', elapsed.data.card.id)
        .where('type', '==', 'card.follow_up_due')
        .get()
    ).size;
    expect(followUpEvents).toBe(1);

    const doingAfter = await db.collection('cards').doc(moved.data.card.id).get();
    expect(doingAfter.data()?.status).toBe('doing');
    expect(doingAfter.data()?.followUpAt).toBeNull();
    expect(doingAfter.data()?.priorityScore).toBe(17);
    const doingFollowUps = (
      await db
        .collection('events')
        .where('cardId', '==', moved.data.card.id)
        .where('type', '==', 'card.follow_up_due')
        .get()
    ).size;
    expect(doingFollowUps).toBe(0);
  });

  it('returns zero query reads and zero transactions for done and already-notified cards while preserving due_soon to overdue and reschedules', async () => {
    const existingCards = await db.collection('cards').get();
    await Promise.all(existingCards.docs.map((doc) => doc.ref.delete()));

    const counts = { dueDocs: 0, checkBackDocs: 0, transactions: 0 };
    const resetCounts = () => {
      counts.dueDocs = 0;
      counts.checkBackDocs = 0;
      counts.transactions = 0;
    };

    const wrapQuery = <T extends object>(query: T, fields: Set<string>): T =>
      new Proxy(query, {
        get(target, prop, receiver) {
          if (prop === 'where') {
            return (field: string, op: string, value: unknown) => {
              const nextFields = new Set(fields);
              nextFields.add(field);
              const nextQuery = (
                target as unknown as { where: (f: string, o: string, v: unknown) => object }
              ).where(field, op, value);
              return wrapQuery(nextQuery, nextFields);
            };
          }
          if (prop === 'select' || prop === 'limit') {
            return (...args: unknown[]) => {
              const fn = Reflect.get(target, prop, receiver) as (...a: unknown[]) => object;
              const nextQuery = fn.apply(target, args);
              return wrapQuery(nextQuery, new Set(fields));
            };
          }
          if (prop === 'get') {
            return async () => {
              const snap = await (
                target as unknown as { get: () => Promise<{ size: number }> }
              ).get();
              if (fields.has('due')) {
                counts.dueDocs += snap.size;
              }
              if (fields.has('checkBackAt')) {
                counts.checkBackDocs += snap.size;
              }
              return snap;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

    const instrumentedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'collection') {
          return (path: string) => {
            const col = target.collection(path);
            return path === 'cards' ? wrapQuery(col, new Set()) : col;
          };
        }
        if (prop === 'runTransaction') {
          return (...args: Parameters<Firestore['runTransaction']>) => {
            counts.transactions += 1;
            return target.runTransaction(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Firestore;

    // Unarchived done card with past due and legacy past checkBackAt -> zero reads & zero transactions
    const doneRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Done dated card',
        status: 'done',
        due: '2026-10-01T12:00:00.000Z',
        dueHasTime: true,
      },
    });
    expect(doneRes.status).toBe(201);
    await db.collection('cards').doc(doneRes.data.card.id).update({
      checkBackAt: '2026-10-01T12:00:00.000Z',
      checkBackNotifiedAt: null,
    });

    const t1 = new Date('2026-10-10T18:00:00.000Z');
    resetCounts();
    const doneOnlyPass = await runDueScanner(t1, 'America/New_York', { db: instrumentedDb });
    expect(doneOnlyPass.scanned).toBe(0);
    expect(doneOnlyPass.checkBackDueEmitted).toBe(0);
    expect(counts).toEqual({ dueDocs: 0, checkBackDocs: 0, transactions: 0 });

    // Open due-soon card + open blocked check-back card
    const dueCardRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Due soon then overdue card',
        due: '2026-10-12T12:00:00.000Z',
        dueHasTime: true,
      },
    });
    expect(dueCardRes.status).toBe(201);
    const dueCardId = dueCardRes.data.card.id;

    const checkBackCardRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Check back card',
        status: 'blocked',
        waitingOn: 'Vendor',
        checkBackAt: '2026-10-10T10:00:00.000Z',
      },
    });
    expect(checkBackCardRes.status).toBe(201);
    const checkBackCardId = checkBackCardRes.data.card.id;

    // Pass 1: emits due_soon (keeping overdueNotifiedAt null) and check_back_due
    resetCounts();
    const pass1 = await runDueScanner(t1, 'America/New_York', { db: instrumentedDb });
    expect(pass1.dueSoonEmitted).toBe(1);
    expect(pass1.overdueEmitted).toBe(0);
    expect(pass1.checkBackDueEmitted).toBe(1);
    expect(counts).toEqual({ dueDocs: 1, checkBackDocs: 1, transactions: 2 });

    // Pass 2 (15 min later): check_back_due card returns 0 docs & 0 transactions
    const t2 = new Date('2026-10-10T18:15:00.000Z');
    resetCounts();
    const pass2 = await runDueScanner(t2, 'America/New_York', { db: instrumentedDb });
    expect(pass2.dueSoonEmitted).toBe(0);
    expect(pass2.overdueEmitted).toBe(0);
    expect(pass2.checkBackDueEmitted).toBe(0);
    expect(counts).toEqual({ dueDocs: 1, checkBackDocs: 0, transactions: 0 });

    // Pass 3 (after due time passes): due_soon card still emits overdue
    const t3 = new Date('2026-10-12T13:00:00.000Z');
    resetCounts();
    const pass3 = await runDueScanner(t3, 'America/New_York', { db: instrumentedDb });
    expect(pass3.overdueEmitted).toBe(1);
    expect(pass3.checkBackDueEmitted).toBe(0);
    expect(counts).toEqual({ dueDocs: 1, checkBackDocs: 0, transactions: 1 });

    // Pass 4 (15 min later): both cards are notified -> 0 query reads & 0 transactions
    const t4 = new Date('2026-10-12T13:15:00.000Z');
    resetCounts();
    const pass4 = await runDueScanner(t4, 'America/New_York', { db: instrumentedDb });
    expect(pass4.scanned).toBe(0);
    expect(pass4.overdueEmitted).toBe(0);
    expect(pass4.checkBackDueEmitted).toBe(0);
    expect(counts).toEqual({ dueDocs: 0, checkBackDocs: 0, transactions: 0 });

    // Rescheduling due and checkBackAt resets notification flags to null -> eligible again
    const rescheduleDue = await apiRequest<{ card: Card }>(`/api/cards/${dueCardId}`, {
      method: 'PATCH',
      token: alexToken,
      body: { due: '2026-10-12T13:30:00.000Z', dueHasTime: true },
    });
    expect(rescheduleDue.status).toBe(200);
    expect(rescheduleDue.data.card.overdueNotifiedAt).toBeNull();

    const rescheduleCheckBack = await apiRequest<{ card: Card }>(`/api/cards/${checkBackCardId}`, {
      method: 'PATCH',
      token: alexToken,
      body: { checkBackAt: '2026-10-12T13:30:00.000Z' },
    });
    expect(rescheduleCheckBack.status).toBe(200);
    expect(rescheduleCheckBack.data.card.checkBackNotifiedAt).toBeNull();

    const t5 = new Date('2026-10-12T14:00:00.000Z');
    resetCounts();
    const pass5 = await runDueScanner(t5, 'America/New_York', { db: instrumentedDb });
    expect(pass5.overdueEmitted).toBe(1);
    expect(pass5.checkBackDueEmitted).toBe(1);
    expect(counts).toEqual({ dueDocs: 1, checkBackDocs: 1, transactions: 2 });
  });

  it('backfills legacy cards missing overdueNotifiedAt and checkBackNotifiedAt idempotently so filtered queries include them', async () => {
    const existingCards = await db.collection('cards').get();
    await Promise.all(existingCards.docs.map((doc) => doc.ref.delete()));

    const legacyRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Legacy card missing notification flags',
        status: 'blocked',
        waitingOn: 'Legacy vendor',
        due: '2026-10-05T12:00:00.000Z',
        dueHasTime: true,
        checkBackAt: '2026-10-05T12:00:00.000Z',
      },
    });
    expect(legacyRes.status).toBe(201);
    const legacyId = legacyRes.data.card.id;

    // Simulate legacy document where fields were never written
    await db.collection('cards').doc(legacyId).update({
      overdueNotifiedAt: FieldValue.delete(),
      checkBackNotifiedAt: FieldValue.delete(),
    });

    const logs: string[] = [];
    const dryRun = await backfillNotificationFlags(db, {
      apply: false,
      log: (line) => logs.push(line),
    });
    expect(dryRun).toEqual({ scanned: 1, matched: 1, updated: 0 });

    const applied = await backfillNotificationFlags(db, {
      apply: true,
      log: (line) => logs.push(line),
    });
    expect(applied).toEqual({ scanned: 1, matched: 1, updated: 1 });

    // Second run is a no-op
    const idempotent = await backfillNotificationFlags(db, {
      apply: true,
      log: (line) => logs.push(line),
    });
    expect(idempotent).toEqual({ scanned: 1, matched: 0, updated: 0 });

    const scanResult = await runDueScanner(
      new Date('2026-10-06T12:00:00.000Z'),
      'America/New_York',
      { db },
    );
    expect(scanResult.overdueEmitted).toBe(1);
    expect(scanResult.checkBackDueEmitted).toBe(1);
  });
});
