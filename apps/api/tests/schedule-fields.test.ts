import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import { createCardHandler, updateCardHandler } from '../src/handlers/cards.js';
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
});
