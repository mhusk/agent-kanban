import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  changeCardStatusHandler,
  createCardHandler,
  getCardByIdHandler,
  listCardsHandler,
  updateCardHandler,
} from '../src/handlers/cards.js';
import { workspaceSnapshotHandler } from '../src/handlers/priorities.js';
import type { AuthContext } from '../src/types/express.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const DUE = '2026-12-11T17:00:00-05:00';
const CHECK_BACK = '2026-12-09T14:30:00-05:00';
const FOLLOW_UP = '2026-12-10T09:15:00-05:00';
const DEFER_UNTIL = '2026-12-08T08:00:00-05:00';
const TZ = 'America/New_York';

const auth: AuthContext = {
  userId: 'user-alex',
  ownerUserId: 'user-alex',
  role: 'member',
  actorType: 'human',
  displayName: 'Alex Rivera',
  handle: 'alex',
  email: 'alex@example.test',
  workosUserId: null,
};

function getTestFirestore(): Firestore {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  return getFirestore(app);
}

describe('create_card and update_card schedule fields (Emulator)', () => {
  let db: Firestore;

  beforeAll(() => {
    db = getTestFirestore();
  });

  it('stores a timed due beside a different check-back, follow-up, and defer', async () => {
    const created = await createCardHandler(
      auth,
      {
        title: 'Offset due with check-back',
        status: 'blocked',
        due: DUE,
        dueHasTime: true,
        checkBackAt: CHECK_BACK,
        followUpAt: FOLLOW_UP,
        deferUntil: DEFER_UNTIL,
      },
      { db, householdTimezone: TZ },
    );

    expect(created.body.card).toMatchObject({
      due: DUE,
      dueHasTime: true,
      checkBackAt: CHECK_BACK,
      followUpAt: FOLLOW_UP,
      deferUntil: DEFER_UNTIL,
    });

    const updated = await updateCardHandler(
      auth,
      created.body.id,
      {
        due: DUE,
        dueHasTime: true,
        checkBackAt: CHECK_BACK,
        followUpAt: FOLLOW_UP,
        deferUntil: DEFER_UNTIL,
      },
      { db, householdTimezone: TZ },
    );

    expect(updated.card).toMatchObject({
      due: DUE,
      dueHasTime: true,
      checkBackAt: CHECK_BACK,
      followUpAt: FOLLOW_UP,
      deferUntil: DEFER_UNTIL,
    });
  });

  it('keeps a date-only due when checkBackAt has a time', async () => {
    const created = await createCardHandler(
      auth,
      {
        title: 'Date-only due with timed check-back',
        due: '2026-12-11',
        dueHasTime: false,
        checkBackAt: CHECK_BACK,
      },
      { db, householdTimezone: TZ },
    );

    expect(created.body.card.due).toBe('2026-12-11');
    expect(created.body.card.dueHasTime).toBe(false);
    expect(created.body.card.checkBackAt).toBe(CHECK_BACK);
  });

  it('does not replace a datetime due when dueHasTime is omitted', async () => {
    const created = await createCardHandler(
      auth,
      {
        title: 'Due without dueHasTime',
        due: DUE,
        checkBackAt: CHECK_BACK,
        deferUntil: DEFER_UNTIL,
      },
      { db, householdTimezone: TZ },
    );

    const card = created.body.card;
    expect(card.due).toBe(DUE);
    expect(card.dueHasTime).toBe(false);
    expect(card.checkBackAt).toBe(CHECK_BACK);
    expect(card.deferUntil).toBe(DEFER_UNTIL);

    const updated = await updateCardHandler(
      auth,
      card.id,
      { due: DUE, checkBackAt: CHECK_BACK },
      { db, householdTimezone: TZ },
    );
    expect(updated.card.due).toBe(DUE);
    expect(updated.card.dueHasTime).toBe(false);
    expect(updated.card.checkBackAt).toBe(CHECK_BACK);
    expect(updated.card.deferUntil).toBe(DEFER_UNTIL);
  });

  it('keeps a future actionableFrom on the board and out of the snooze list', async () => {
    const now = new Date('2026-12-01T15:00:00.000Z');
    const morning = '2026-12-15T14:00:00.000Z';
    const created = await createCardHandler(
      auth,
      {
        title: 'Do any time before the deadline',
        due: '2026-12-20',
        dueHasTime: false,
        checkBackAt: CHECK_BACK,
        deferUntil: null,
        actionableFrom: '2026-12-15',
      },
      { db, householdTimezone: TZ, now: () => now },
    );
    const cardId = created.body.id;
    expect(created.body.card).toMatchObject({
      due: '2026-12-20',
      dueHasTime: false,
      checkBackAt: CHECK_BACK,
      deferUntil: null,
      followUpAt: null,
      actionableFrom: morning,
    });

    const fetched = await getCardByIdHandler(auth, cardId, { db });
    expect(fetched.card.actionableFrom).toBe(morning);

    const listed = await listCardsHandler(auth, {}, { db, defaultView: 'compact', now: () => now });
    const compactRow = listed.cards.find((card) => card.id === cardId);
    expect(compactRow).toMatchObject({ actionableFrom: morning, due: '2026-12-20' });

    const snapshot = await workspaceSnapshotHandler(auth, {
      db,
      householdTimezone: TZ,
      now: () => now,
      query: { view: 'compact' },
    });
    expect(snapshot.cards.some((card) => card.id === cardId)).toBe(true);
    expect(snapshot.deferredCards.some((card) => card.id === cardId)).toBe(false);
    expect(snapshot.cards.find((card) => card.id === cardId)).toMatchObject({
      actionableFrom: morning,
    });

    const doing = await changeCardStatusHandler(auth, cardId, { status: 'doing' }, { db });
    expect(doing.card.status).toBe('doing');
    expect(doing.card.actionableFrom).toBe(morning);
    expect(doing.card.deferUntil).toBeNull();

    const cleared = await updateCardHandler(
      auth,
      cardId,
      { actionableFrom: null },
      { db, householdTimezone: TZ },
    );
    expect(cleared.card.actionableFrom).toBeNull();
    expect(cleared.card.due).toBe('2026-12-20');
    expect(cleared.card.checkBackAt).toBe(CHECK_BACK);

    const timed = await updateCardHandler(
      auth,
      cardId,
      { actionableFrom: '2026-12-18T16:00:00.000Z' },
      { db, householdTimezone: TZ },
    );
    expect(timed.card.actionableFrom).toBe('2026-12-18T16:00:00.000Z');
    expect(timed.card.due).toBe('2026-12-20');
    expect(timed.card.dueHasTime).toBe(false);

    const snoozed = await createCardHandler(
      auth,
      {
        title: 'Snoozed until later',
        due: '2026-12-20',
        deferUntil: '2026-12-20T15:00:00.000Z',
        actionableFrom: '2026-12-18T16:00:00.000Z',
      },
      { db, householdTimezone: TZ, now: () => now },
    );
    const afterSnooze = await workspaceSnapshotHandler(auth, {
      db,
      householdTimezone: TZ,
      now: () => now,
      query: { view: 'compact' },
    });
    expect(snoozed.body.card.deferUntil).toBe('2026-12-20T15:00:00.000Z');
    expect(afterSnooze.cards.some((card) => card.id === snoozed.body.id)).toBe(false);
    expect(afterSnooze.deferredCards.find((card) => card.id === snoozed.body.id)).toMatchObject({
      actionableFrom: '2026-12-18T16:00:00.000Z',
    });

    const legacyId = 'card-legacy-no-actionable-from';
    await db
      .collection('cards')
      .doc(legacyId)
      .set({
        title: 'Legacy card without actionableFrom',
        description: '',
        status: 'todo',
        tags: [],
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        visibleToUserIds: ['user-alex'],
        priorityScore: null,
        priorityReason: null,
        due: '2026-12-20',
        dueHasTime: false,
        recurrence: null,
        links: [],
        checklists: [],
        archived: false,
        enteredStatusAt: '2026-12-01T12:00:00.000Z',
        lastTouchedAt: '2026-12-01T12:00:00.000Z',
        createdBy: 'user-alex',
        createdAt: '2026-12-01T12:00:00.000Z',
        updatedAt: '2026-12-01T12:00:00.000Z',
        searchTokens: ['legacy'],
      });
    const legacy = await getCardByIdHandler(auth, legacyId, { db });
    expect(legacy.card.actionableFrom).toBeNull();
    const legacySnapshot = await workspaceSnapshotHandler(auth, {
      db,
      householdTimezone: TZ,
      now: () => now,
      query: { view: 'compact' },
    });
    expect(legacySnapshot.cards.find((card) => card.id === legacyId)).toMatchObject({
      actionableFrom: null,
    });
  });
});
