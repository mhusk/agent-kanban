import { expect, test, type Page } from '@playwright/test';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5050';

const ALPHA = 'M8 Alpha';
const BRAVO = 'M8 Bravo';
const CHARLIE = 'M8 Charlie';
const DELTA = 'M8 Delta';

async function hasHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const win = globalThis as unknown as {
      innerWidth: number;
      document: { documentElement: { scrollWidth: number } };
    };
    return win.document.documentElement.scrollWidth > win.innerWidth;
  });
}

async function clearFirestore(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }
}

async function seedUsersViaFirestoreRest(): Promise<void> {
  const { getApp, getApps, initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { SEED_USERS } = await import('../scripts/seed-emulator.js');

  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app);
  for (const user of SEED_USERS) {
    await db.collection('users').doc(user.id).set(user);
  }
}

async function getDevToken(handle: 'alex' | 'sam'): Promise<string> {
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

async function createCardViaApi(token: string, body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/cards`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Failed to create card: HTTP ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { card: { id: string } };
  return data.card.id;
}

async function signInAsAlex(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
}

function row(page: Page, title: string) {
  return page.getByRole('listitem').filter({ hasText: title });
}

test.describe('M8.1 keyboard shortcuts', () => {
  test.beforeAll(async () => {
    await clearFirestore();
    await seedUsersViaFirestoreRest();
    const alexToken = await getDevToken('alex');
    const cards = [
      {
        title: ALPHA,
        priorityScore: 90,
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      },
      {
        title: BRAVO,
        priorityScore: 80,
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      },
      {
        title: CHARLIE,
        priorityScore: 70,
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      },
      {
        title: DELTA,
        priorityScore: 60,
        assignedUserIds: [],
        awareUserIds: ['user-alex', 'user-sam'],
      },
    ];
    for (const card of cards) {
      await createCardViaApi(alexToken, {
        title: card.title,
        priorityScore: card.priorityScore,
        priorityReason: 'Seeded for keyboard shortcuts',
        assignedUserIds: card.assignedUserIds,
        awareUserIds: card.awareUserIds,
      });
    }
  });

  test('navigates, selects, and runs instant actions without firing inside fields', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInAsAlex(page);
    expect(await hasHorizontalOverflow(page)).toBe(false);
    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    const debug = await page.evaluate(() => {
      const active = document.activeElement;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
      return {
        active: active ? `${active.tagName}:${active.getAttribute('aria-label') ?? active.textContent?.slice(0, 40)}` : 'none',
        shortcut: (window as Window & { __shortcut?: string }).__shortcut ?? 'missing',
      };
    });
    console.log('SHORTCUT DEBUG', JSON.stringify(debug));

    await page.keyboard.press('j');
    await expect(row(page, ALPHA)).toHaveAttribute('data-list-cursor', 'true');
    await page.keyboard.press('j');
    await expect(row(page, BRAVO)).toHaveAttribute('data-list-cursor', 'true');
    await page.keyboard.press('k');
    await expect(row(page, ALPHA)).toHaveAttribute('data-list-cursor', 'true');

    await page.keyboard.press('x');
    await expect(page.getByText('1 selected')).toBeVisible();
    await expect(row(page, ALPHA).getByRole('checkbox')).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.getByText('1 selected')).toHaveCount(0);

    await page.keyboard.press('p');
    await expect(page.getByRole('link', { name: ALPHA })).toContainText('Pinned');

    await page.keyboard.press('j');
    await page.keyboard.press('c');
    await expect(page.getByRole('link', { name: BRAVO })).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByRole('link', { name: BRAVO })).toBeVisible();

    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect(row(page, DELTA)).toHaveAttribute('data-list-cursor', 'true');
    await page.keyboard.press('Space');
    await expect(row(page, DELTA).getByLabel('Assigned to Alex Rivera')).toBeVisible();

    const search = page.getByRole('searchbox', { name: 'Search cards' });
    await page.keyboard.press('/');
    await expect(search).toBeFocused();
    await page.keyboard.press('c');
    await page.keyboard.press('g');
    await page.keyboard.press('r');
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(search).toHaveValue('cgr');
    await search.fill('');
    await expect(page.getByRole('link', { name: BRAVO })).toBeVisible();

    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('g');
    await page.keyboard.press('r');
    await expect(page.getByRole('heading', { level: 1, name: 'Schedule' })).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('t');
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();

    await page.keyboard.press('n');
    await expect(page.getByRole('heading', { name: 'New card' })).toBeVisible();
    await page.getByLabel('Title').fill('M8 Shortcut');
    await page.keyboard.press('Control+Enter');
    await expect(page.getByRole('heading', { name: 'New card' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'M8 Shortcut' })).toBeVisible();

    await page.keyboard.press('j');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: ALPHA })).toBeVisible();

    const title = page.getByLabel('Title');
    await title.click();
    await page.keyboard.press('n');
    await expect(page.getByRole('heading', { name: 'New card' })).toHaveCount(0);
    await expect(title).toHaveValue(`${ALPHA}n`);

    const comment = page.getByRole('textbox', { name: 'Add a comment' });
    await comment.click();
    await page.keyboard.press('c');
    await page.keyboard.press('p');
    await expect(comment).toHaveValue('cp');
    await expect(page.getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Unpin', exact: true })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);
  });
});
