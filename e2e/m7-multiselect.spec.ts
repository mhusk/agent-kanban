import { expect, test, type Page } from '@playwright/test';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5050';

const ALPHA = 'M7 Alpha';
const BRAVO = 'M7 Bravo';
const CHARLIE = 'M7 Charlie';
const DELTA = 'M7 Delta';
const ECHO = 'M7 Echo';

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
  await page.addInitScript(() => {
    localStorage.setItem('agent-kanban:desktop-view', 'list');
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
}

test.describe('M7.2 multi-select and bulk action bar', () => {
  test.beforeAll(async () => {
    await clearFirestore();
    await seedUsersViaFirestoreRest();
    const alexToken = await getDevToken('alex');
    const cards = [
      { title: ALPHA, priorityScore: 90 },
      { title: BRAVO, priorityScore: 80 },
      { title: CHARLIE, priorityScore: 70 },
      { title: DELTA, priorityScore: 40 },
      { title: ECHO, priorityScore: 30 },
    ];
    for (const card of cards) {
      await createCardViaApi(alexToken, {
        title: card.title,
        priorityScore: card.priorityScore,
        priorityReason: 'Seeded for bulk selection',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      });
    }
  });

  test('shift-click selects a range, then bulk tag, status, and archive', async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInAsAlex(page);
    expect(await hasHorizontalOverflow(page)).toBe(false);

    const alpha = page.getByRole('link', { name: ALPHA });
    const alphaRow = page.getByRole('listitem').filter({ hasText: ALPHA });
    const alphaBox = alphaRow.getByRole('checkbox', { name: `Select ${ALPHA}` });
    await alphaRow.hover();
    await alphaBox.click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(page.getByText('1 selected')).toBeVisible();
    await expect(alphaBox).toBeChecked();
    await page.getByRole('link', { name: CHARLIE }).click({ modifiers: ['Shift'] });
    await expect(page.getByText('3 selected')).toBeVisible();
    await expect(alphaBox).toBeChecked();
    await expect(
      page.getByRole('listitem').filter({ hasText: BRAVO }).getByRole('checkbox'),
    ).toBeChecked();
    await expect(
      page.getByRole('listitem').filter({ hasText: CHARLIE }).getByRole('checkbox'),
    ).toBeChecked();
    await expect(
      page.getByRole('listitem').filter({ hasText: DELTA }).getByRole('checkbox'),
    ).not.toBeChecked();
    await expect(page.getByRole('link', { name: DELTA })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    await page.getByRole('button', { name: 'Tags', exact: true }).click();
    const tagInput = page.getByRole('combobox', { name: 'Tags' });
    await tagInput.fill('bulkrun');
    await tagInput.press('Enter');
    await expect(page.getByRole('button', { name: 'Remove tag bulkrun' })).toBeVisible();
    await page.getByRole('button', { name: 'Add tags', exact: true }).click();
    await expect(alpha).toContainText('#bulkrun');
    await expect(page.getByRole('link', { name: BRAVO })).toContainText('#bulkrun');
    await expect(page.getByRole('link', { name: CHARLIE })).toContainText('#bulkrun');
    await expect(page.getByRole('link', { name: DELTA })).not.toContainText('#bulkrun');

    await page.getByRole('button', { name: 'Status', exact: true }).click();
    await page.getByRole('button', { name: 'Doing', exact: true }).click();
    await expect(page.getByRole('link', { name: ALPHA })).toHaveCount(0);
    await expect(page.getByRole('link', { name: DELTA })).toBeVisible();

    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Active' })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Active' })).toBeVisible();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('link', { name: ALPHA }).click();
    await page.getByRole('link', { name: BRAVO }).click();
    await page.getByRole('link', { name: CHARLIE }).click();
    await expect(page.getByText('3 selected')).toBeVisible();
    await page.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(page.getByRole('link', { name: ALPHA })).toHaveCount(0);
    await expect(page.getByRole('link', { name: BRAVO })).toHaveCount(0);
    await expect(page.getByRole('link', { name: CHARLIE })).toHaveCount(0);

    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Done' })
      .click();
    await page.getByLabel('Include archived').check();
    await expect(page.getByRole('link', { name: ALPHA })).toBeVisible();
    await expect(page.getByRole('link', { name: ALPHA })).toContainText('Archived');
    expect(await hasHorizontalOverflow(page)).toBe(false);
  });

  test('mobile select mode bulk-completes cards at 390x844 without overflow', async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await signInAsAlex(page);
    expect(await hasHorizontalOverflow(page)).toBe(false);

    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('link', { name: DELTA }).click();
    await page.getByRole('link', { name: ECHO }).click();
    await expect(page.getByText('2 selected')).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    await page.getByRole('button', { name: 'Complete', exact: true }).click();
    await expect(page.getByRole('link', { name: DELTA })).toHaveCount(0);
    await expect(page.getByRole('link', { name: ECHO })).toHaveCount(0);

    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Done' })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Done' })).toBeVisible();
    await expect(page.getByRole('link', { name: DELTA })).toBeVisible();
    await expect(page.getByRole('link', { name: ECHO })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);
  });
});
