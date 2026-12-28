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
const CHECK_BACK_UTC = '2026-12-09T19:30:00.000Z';
const FOLLOW_UP = '2026-12-10T09:15:00-05:00';
const FOLLOW_UP_UTC = '2026-12-10T14:15:00.000Z';
const DEFER_UNTIL = '2026-12-08T08:00:00-05:00';
const DEFER_UNTIL_UTC = '2026-12-08T13:00:00.000Z';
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

describe('create_card and update_card consolidated schedule fields (Emulator)', () => {
  let db: Firestore;

  beforeAll(() => {
    db = getTestFirestore();
  });

  it('stores relative dueInDays/nextActionInDays, dual-syncs a single legacy field, and rejects conflicts', async () => {
    const now = new Date('2026-12-01T15:00:00.000Z');
    const created = await createCardHandler(
      auth,
      {
        title: 'Vendor quote with relative dates',
        status: 'blocked',
        dueInDays: 10,
        nextActionInDays: 3,
        waitingOn: { person: 'External vendor', reason: 'Parts quote' },
      },
      { db, householdTimezone: TZ, now: () => now },
    );

    expect(created.body.warnings).toBeUndefined();
    expect(created.body.card).toMatchObject({
      due: '2026-12-11',
      dueHasTime: false,
      nextActionAt: '2026-12-04T14:00:00.000Z',
      nextActionReason: 'waiting_on_person',
      checkBackAt: '2026-12-04T14:00:00.000Z',
      deferUntil: null,
      followUpAt: null,
      actionableFrom: null,
      waitingOn: {
        person: 'External vendor',
        reason: 'Parts quote',
        since: now.toISOString(),
      },
      attention: {
        state: 'waiting',
        resurfaces: '2026-12-04T14:00:00.000Z',
        overdue: false,
        dueSoon: false,
      },
    });

    // Switching reason to follow_up clears checkBackAt and populates ONLY followUpAt.
    const switched = await updateCardHandler(
      auth,
      created.body.id,
      {
        nextActionAt: FOLLOW_UP,
        nextActionReason: 'follow_up',
      },
      { db, householdTimezone: TZ, now: () => new Date('2026-12-02T15:00:00.000Z') },
    );
    expect(switched.card).toMatchObject({
      nextActionAt: FOLLOW_UP_UTC,
      nextActionReason: 'follow_up',
      followUpAt: FOLLOW_UP_UTC,
      checkBackAt: null,
      deferUntil: null,
      actionableFrom: null,
    });

    // Switching to deferred clears followUpAt and populates ONLY deferUntil.
    const deferred = await updateCardHandler(
      auth,
      created.body.id,
      {
        nextActionAt: DEFER_UNTIL,
        nextActionReason: 'deferred',
      },
      { db, householdTimezone: TZ, now: () => now },
    );
    expect(deferred.card).toMatchObject({
      nextActionAt: DEFER_UNTIL_UTC,
      nextActionReason: 'deferred',
      deferUntil: DEFER_UNTIL_UTC,
      followUpAt: null,
      checkBackAt: null,
      actionableFrom: null,
    });

    // Conflicting multiple legacy resurface fields or canonical+relative inputs reject with 400.
    await expect(
      createCardHandler(
        auth,
        {
          title: 'Conflicting legacy dates',
          status: 'blocked',
          checkBackAt: CHECK_BACK,
          followUpAt: FOLLOW_UP,
          deferUntil: DEFER_UNTIL,
        },
        { db, householdTimezone: TZ, now: () => now },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      updateCardHandler(
        auth,
        created.body.id,
        { nextActionAt: CHECK_BACK, nextActionInDays: 2 },
        { db, householdTimezone: TZ, now: () => now },
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('keeps waitingOn since across same-person edits and emits non-blocking warning without nextActionAt', async () => {
    const t1 = new Date('2026-12-01T15:00:00.000Z');
    const created = await createCardHandler(
      auth,
      {
        title: 'Clinic callback without check-back yet',
        status: 'todo',
        waitingOn: { person: 'Clinic', reason: 'Intake form' },
      },
      { db, householdTimezone: TZ, now: () => t1 },
    );

    expect(created.body.card.waitingOn).toEqual({
      person: 'Clinic',
      reason: 'Intake form',
      since: t1.toISOString(),
    });
    expect(created.body.warnings).toEqual([
      expect.objectContaining({
        code: 'WAITING_ON_MISSING_NEXT_ACTION',
        field: 'nextActionAt',
      }),
    ]);

    const t2 = new Date('2026-12-03T15:00:00.000Z');
    const updatedSame = await updateCardHandler(
      auth,
      created.body.id,
      { waitingOn: { person: 'clinic', reason: 'Lab results' } },
      { db, householdTimezone: TZ, now: () => t2 },
    );
    expect(updatedSame.card.waitingOn).toEqual({
      person: 'clinic',
      reason: 'Lab results',
      since: t1.toISOString(),
    });
    expect(updatedSame.warnings).toHaveLength(1);

    const cleared = await updateCardHandler(
      auth,
      created.body.id,
      { waitingOn: null },
      { db, householdTimezone: TZ, now: () => t2 },
    );
    expect(cleared.card.waitingOn).toBeNull();
    expect(cleared.warnings).toBeUndefined();
  });

  it('keeps a date-only due when checkBackAt alias has a time and preserves dueHasTime semantics', async () => {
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
    expect(created.body.card.checkBackAt).toBe(CHECK_BACK_UTC);
    expect(created.body.card.nextActionAt).toBe(CHECK_BACK_UTC);
    expect(created.body.card.nextActionReason).toBe('waiting_on_person');

    const timedDue = await createCardHandler(
      auth,
      {
        title: 'Due without dueHasTime',
        due: DUE,
        nextActionAt: CHECK_BACK,
        nextActionReason: 'waiting_on_person',
      },
      { db, householdTimezone: TZ },
    );
    expect(timedDue.body.card.due).toBe(DUE);
    expect(timedDue.body.card.dueHasTime).toBe(false);
    expect(timedDue.body.card.nextActionAt).toBe(CHECK_BACK_UTC);
  });

  it('keeps not_yet_actionable on the board, derives legacy docs, and projects attention on compact reads', async () => {
    const now = new Date('2026-12-01T15:00:00.000Z');
    const morning = '2026-12-15T14:00:00.000Z';
    const created = await createCardHandler(
      auth,
      {
        title: 'Do any time before the deadline',
        due: '2026-12-20',
        dueHasTime: false,
        actionableFrom: '2026-12-15',
      },
      { db, householdTimezone: TZ, now: () => now },
    );
    const cardId = created.body.id;
    expect(created.body.card).toMatchObject({
      due: '2026-12-20',
      dueHasTime: false,
      nextActionAt: morning,
      nextActionReason: 'not_yet_actionable',
      actionableFrom: morning,
      deferUntil: null,
      followUpAt: null,
      checkBackAt: null,
      attention: {
        state: 'not_yet_actionable',
        resurfaces: morning,
      },
    });

    const fetched = await getCardByIdHandler(auth, cardId, {
      db,
      householdTimezone: TZ,
      now: () => now,
    });
    expect(fetched.card.nextActionAt).toBe(morning);
    expect(fetched.card.attention.state).toBe('not_yet_actionable');

    const listed = await listCardsHandler(auth, {}, { db, defaultView: 'compact', now: () => now });
    const compactRow = listed.cards.find((card) => card.id === cardId);
    expect(compactRow).toMatchObject({
      nextActionAt: morning,
      nextActionReason: 'not_yet_actionable',
      due: '2026-12-20',
      attention: { state: 'not_yet_actionable', resurfaces: morning },
    });

    const snapshot = await workspaceSnapshotHandler(auth, {
      db,
      householdTimezone: TZ,
      now: () => now,
      query: { view: 'compact' },
    });
    expect(snapshot.cards.some((card) => card.id === cardId)).toBe(true);
    expect(snapshot.deferredCards.some((card) => card.id === cardId)).toBe(false);

    const doing = await changeCardStatusHandler(
      auth,
      cardId,
      { status: 'doing' },
      { db, householdTimezone: TZ, now: () => now },
    );
    expect(doing.card.status).toBe('doing');
    expect(doing.card.nextActionAt).toBe(morning);
    expect(doing.card.nextActionReason).toBe('not_yet_actionable');

    const cleared = await updateCardHandler(
      auth,
      cardId,
      { nextActionAt: null },
      { db, householdTimezone: TZ, now: () => now },
    );
    expect(cleared.card.nextActionAt).toBeNull();
    expect(cleared.card.nextActionReason).toBeNull();
    expect(cleared.card.actionableFrom).toBeNull();
    expect(cleared.card.due).toBe('2026-12-20');

    // Legacy Firestore doc without nextActionAt derives canonically on read.
    const legacyId = 'card-legacy-no-next-action';
    await db
      .collection('cards')
      .doc(legacyId)
      .set({
        title: 'Legacy card with string waitingOn and checkBackAt',
        description: '',
        status: 'blocked',
        tags: [],
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        visibleToUserIds: ['user-alex'],
        priorityScore: null,
        priorityReason: null,
        due: '2026-12-20',
        dueHasTime: false,
        waitingOn: 'External vendor — Quote',
        checkBackAt: '2026-11-30T14:00:00.000Z',
        recurrence: null,
        links: [],
        checklists: [],
        archived: false,
        enteredStatusAt: '2026-11-25T12:00:00.000Z',
        lastTouchedAt: '2026-11-25T12:00:00.000Z',
        createdBy: 'user-alex',
        createdAt: '2026-11-25T12:00:00.000Z',
        updatedAt: '2026-11-25T12:00:00.000Z',
        searchTokens: ['legacy'],
      });
    const legacy = await getCardByIdHandler(auth, legacyId, {
      db,
      householdTimezone: TZ,
      now: () => now,
    });
    expect(legacy.card.nextActionAt).toBe('2026-11-30T14:00:00.000Z');
    expect(legacy.card.nextActionReason).toBe('waiting_on_person');
    expect(legacy.card.waitingOn).toEqual({
      person: 'External vendor',
      reason: 'Quote',
      since: null,
    });
    expect(legacy.card.attention.state).toBe('resurfaced');
  });
});
