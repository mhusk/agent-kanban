import { expect, test, type Locator, type Page } from '@playwright/test';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5050';

const HOUSEHOLD = {
  assignedUserIds: ['user-alex'],
  awareUserIds: ['user-sam'],
};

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

async function fetchCardViaApi(
  token: string,
  cardId: string,
): Promise<{ status: string; deferUntil: string | null }> {
  const res = await fetch(`${BASE_URL}/api/cards/${cardId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Failed to read card: HTTP ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { card: { status: string; deferUntil: string | null } };
  return data.card;
}

async function prepareDesktopBoard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.removeItem('agent-kanban:desktop-view');
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
}

function trackConsoleErrors(page: Page): string[] {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(error.message);
  });
  return consoleErrors;
}

function column(page: Page, name: string): Locator {
  return page.getByRole('region', { name });
}

function cardLink(page: Page, title: string): Locator {
  return page.getByRole('link', { name: title });
}

async function dragLinkToColumn(page: Page, title: string, columnName: string): Promise<void> {
  const source = cardLink(page, title);
  const target = column(page, columnName);
  await expect(source).toBeVisible();
  await expect(target).toBeVisible();
  const start = await source.boundingBox();
  const end = await target.boundingBox();
  if (!start || !end) {
    throw new Error(`Missing drag boxes for ${title} -> ${columnName}`);
  }
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2 + 28, start.y + 8, { steps: 4 });
  await page.mouse.move(end.x + Math.min(end.width / 2, 140), end.y + 72, { steps: 12 });
  await page.mouse.up();
}

async function revealColumn(page: Page, columnId: string): Promise<void> {
  const column = page.locator(`[data-kanban-column="${columnId}"]`);
  const offsetLeft = await column.evaluate((element) => element.offsetLeft);
  await page.locator('[data-kanban-scroll]').evaluate((node, left) => {
    node.scrollLeft = left;
  }, offsetLeft);
}

test.describe('M9.2 kanban drag and keyboard', () => {
  test.beforeEach(async () => {
    await clearFirestore();
    await seedUsersViaFirestoreRest();
  });

  test('drags across columns, including recurring Done and Snoozed', async ({ page }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    const token = await getDevToken('alex');
    const recurId = await createCardViaApi(token, {
      title: 'Delta Recur',
      status: 'todo',
      recurrence: { type: 'interval_after_completion', every: 30, unit: 'days' },
      ...HOUSEHOLD,
    });
    await createCardViaApi(token, { title: 'Alpha Todo', status: 'todo', ...HOUSEHOLD });
    await createCardViaApi(token, {
      title: 'Snoozed Later',
      status: 'todo',
      deferUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      ...HOUSEHOLD,
    });
    await createCardViaApi(token, { title: 'Doing Anchor', status: 'doing', ...HOUSEHOLD });

    await prepareDesktopBoard(page);

    await dragLinkToColumn(page, 'Alpha Todo', 'Doing');
    await expect(column(page, 'Doing').getByRole('link', { name: 'Alpha Todo' })).toBeVisible();

    await dragLinkToColumn(page, 'Alpha Todo', 'Done');
    await expect(
      page.getByRole('status').filter({ hasText: 'Completed "Alpha Todo"' }),
    ).toBeVisible();
    await expect(column(page, 'Done').getByRole('link', { name: 'Alpha Todo' })).toBeVisible();

    await dragLinkToColumn(page, 'Delta Recur', 'Done');
    await expect(
      page.getByRole('status').filter({ hasText: 'Reset "Delta Recur" for the next occurrence.' }),
    ).toBeVisible();
    await expect(column(page, 'Done').getByRole('link', { name: 'Delta Recur' })).toHaveCount(0);
    const recur = await fetchCardViaApi(token, recurId);
    expect(recur.status).not.toBe('done');
    expect(recur.deferUntil).not.toBeNull();

    await page.getByRole('button', { name: 'Show Snoozed' }).click();
    await revealColumn(page, 'doing');
    await expect(
      column(page, 'Snoozed').getByRole('link', { name: 'Snoozed Later' }),
    ).toBeVisible();
    await dragLinkToColumn(page, 'Doing Anchor', 'Snoozed');
    const snooze = page.getByRole('dialog', { name: 'Snooze' });
    await expect(snooze).toBeVisible();
    await snooze.getByRole('button', { name: 'Close' }).click();
    await expect(snooze).toHaveCount(0);
    await expect(column(page, 'Doing').getByRole('link', { name: 'Doing Anchor' })).toBeVisible();

    await dragLinkToColumn(page, 'Snoozed Later', 'Doing');
    await expect(column(page, 'Doing').getByRole('link', { name: 'Snoozed Later' })).toBeVisible();
    await expect(column(page, 'Snoozed').getByRole('link', { name: 'Snoozed Later' })).toHaveCount(
      0,
    );
    expect(consoleErrors).toEqual([]);
  });

  test('drags a multi-selection in one bulk update', async ({ page }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    const token = await getDevToken('alex');
    await createCardViaApi(token, { title: 'Multi One', status: 'todo', ...HOUSEHOLD });
    await createCardViaApi(token, { title: 'Multi Two', status: 'todo', ...HOUSEHOLD });

    const bulkBodies: { updates?: unknown[] }[] = [];
    await page.route('**/api/cards/bulk', async (route) => {
      if (route.request().method() === 'PATCH') {
        bulkBodies.push(route.request().postDataJSON() as { updates?: unknown[] });
      }
      await route.continue();
    });

    await prepareDesktopBoard(page);
    await page.getByRole('heading', { level: 1, name: 'Board' }).click();
    await cardLink(page, 'Multi One').hover();
    await page.keyboard.press('Shift+X');
    await cardLink(page, 'Multi Two').hover();
    await page.keyboard.press('Shift+X');

    const source = cardLink(page, 'Multi One');
    const start = await source.boundingBox();
    const end = await column(page, 'Blocked').boundingBox();
    if (!start || !end) {
      throw new Error('Missing multi-drag boxes');
    }
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width / 2 + 36, start.y + 10, { steps: 4 });
    await expect(page.getByText('Moving 2 cards')).toBeVisible();
    await page.mouse.move(end.x + 80, end.y + 80, { steps: 12 });
    await page.mouse.up();

    await expect(column(page, 'Blocked').getByRole('link', { name: 'Multi One' })).toBeVisible();
    await expect(column(page, 'Blocked').getByRole('link', { name: 'Multi Two' })).toBeVisible();
    expect(bulkBodies).toHaveLength(1);
    expect(bulkBodies[0]?.updates).toHaveLength(2);
    expect(consoleErrors).toEqual([]);
  });

  test('moves focus in two dimensions and keeps card hotkeys', async ({ page }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    const token = await getDevToken('alex');
    await createCardViaApi(token, { title: 'Key Todo', status: 'todo', ...HOUSEHOLD });
    await createCardViaApi(token, { title: 'Lower Doing', status: 'doing', ...HOUSEHOLD });
    await createCardViaApi(token, { title: 'Upper Doing', status: 'doing', ...HOUSEHOLD });

    await prepareDesktopBoard(page);
    await page.getByRole('heading', { level: 1, name: 'Board' }).click();
    await cardLink(page, 'Key Todo').hover();
    await page.keyboard.press('ArrowRight');
    const cursor = page.locator('[data-list-cursor="true"]');
    await expect(column(page, 'Doing').locator('[data-list-cursor="true"]')).toBeVisible();

    const firstTitle = await cursor.locator('h3').innerText();
    await page.keyboard.press('j');
    await expect(column(page, 'Doing').locator('[data-list-cursor="true"]')).toBeVisible();
    const movedTitle = await cursor.locator('h3').innerText();
    expect(movedTitle).not.toBe(firstTitle);

    await page.keyboard.press(']');
    await expect(column(page, 'Blocked').getByRole('link', { name: movedTitle })).toBeVisible();
    await expect(column(page, 'Doing').getByRole('link', { name: movedTitle })).toHaveCount(0);

    await page.keyboard.press('l');
    const tags = page.getByRole('dialog', { name: 'Tags' });
    await expect(tags).toBeVisible();
    await tags.getByRole('button', { name: 'Close' }).click();
    await expect(tags).toHaveCount(0);

    await page.keyboard.press('c');
    const archived = page.getByRole('status').filter({ hasText: `Archived "${movedTitle}"` });
    await expect(archived).toBeVisible();
    await expect(cardLink(page, movedTitle)).toHaveCount(0);
    await archived.getByRole('button', { name: 'Undo' }).click();
    await expect(column(page, 'Blocked').getByRole('link', { name: movedTitle })).toBeVisible();
    expect(consoleErrors).toEqual([]);
  });
});
