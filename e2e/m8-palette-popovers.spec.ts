import { expect, test, type Page } from '@playwright/test';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5050';
const TITLE = 'M82 Triage';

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

async function getDevToken(handle: 'alex'): Promise<string> {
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

async function createCardViaApi(token: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/api/cards`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      title: TITLE,
      priorityScore: 80,
      priorityReason: 'Seeded for quick-edit popovers',
      assignedUserIds: [],
      awareUserIds: ['user-alex', 'user-sam'],
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to create card: HTTP ${res.status} ${await res.text()}`);
  }
}

function cardLink(page: Page) {
  return page.getByRole('link', { name: TITLE });
}

test.describe('M8.2 quick-edit popovers and command palette', () => {
  test.beforeAll(async () => {
    await clearFirestore();
    await seedUsersViaFirestoreRest();
    await createCardViaApi(await getDevToken('alex'));
  });

  test('triages a card from the keyboard and opens shortcut help', async ({ page }) => {
    test.setTimeout(90_000);
    const consoleErrors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') {
        consoleErrors.push(message.text());
      }
    });
    page.on('pageerror', (error) => {
      consoleErrors.push(error.message);
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => {
      localStorage.setItem('agent-kanban:desktop-view', 'list');
    });
    await page.goto('/');
    await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(cardLink(page)).toBeVisible();
    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();

    await page.keyboard.press('j');
    await expect(page.locator('[data-list-cursor="true"]')).toContainText(TITLE);

    await page.keyboard.press('l');
    const tags = page.getByRole('dialog', { name: 'Tags' });
    await expect(tags).toBeVisible();
    await tags.getByRole('combobox', { name: 'Tags' }).pressSequentially('errand');
    await page.keyboard.press('Enter');
    await expect(tags).toHaveCount(0);
    await expect(cardLink(page)).toContainText('#errand');

    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('d');
    const due = page.getByRole('dialog', { name: 'Due date' });
    await expect(due.getByRole('button', { name: 'Today', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(due).toHaveCount(0);
    await expect(cardLink(page)).toContainText('Today');

    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('m');
    const members = page.getByRole('dialog', { name: 'Members' });
    await expect(
      members.getByRole('button', { name: 'Assigned', exact: true }).first(),
    ).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(members).toHaveCount(0);
    await expect(cardLink(page).getByLabel('Assigned to Alex Rivera')).toBeVisible();

    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('h');
    const snooze = page.getByRole('dialog', { name: 'Snooze' });
    await expect(snooze.getByRole('button', { name: 'Tomorrow AM' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(snooze).toHaveCount(0);
    await expect(cardLink(page)).toHaveCount(0);

    await page.keyboard.press('Control+K');
    const palette = page.getByRole('combobox', { name: 'Command palette' });
    await expect(palette).toBeFocused();
    await palette.fill('Schedule');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1, name: 'Schedule' })).toBeVisible();
    await expect(cardLink(page)).toBeVisible();

    await page.getByRole('heading', { level: 1, name: 'Schedule' }).click();
    await page.keyboard.press('j');
    await expect(page.locator('[data-list-cursor="true"]')).toContainText(TITLE);
    await page.keyboard.press('h');
    const wake = page.getByRole('dialog', { name: 'Snooze' });
    await expect(wake.getByRole('button', { name: 'Tomorrow AM' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(wake.getByRole('button', { name: 'Wake now' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(wake).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Wake now' })).toHaveCount(0);

    await page.keyboard.press('g');
    await page.keyboard.press('t');
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(cardLink(page)).toBeVisible();
    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('j');
    await page.keyboard.press('c');
    const archived = page.getByRole('status').filter({ hasText: `Archived "${TITLE}"` });
    await expect(archived).toBeVisible();
    await expect(cardLink(page)).toHaveCount(0);
    await archived.getByRole('button', { name: 'Undo' }).focus();
    await page.keyboard.press('Enter');
    await expect(cardLink(page)).toBeVisible();

    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('?');
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(help.getByRole('heading', { name: 'Navigation' })).toBeVisible();
    await expect(help.getByRole('heading', { name: 'Selection' })).toBeVisible();
    await expect(help.getByRole('heading', { name: 'Card actions' })).toBeVisible();
    expect(consoleErrors).toEqual([]);
  });
});
